#!/usr/bin/env node
/**
 * 课室占用采集器（v8.11.1）
 * ==================================================================
 * 用途：跑在**校园网内**的机器上，按需抓取学院教务系统的课室占用看板。
 *
 * 为什么要这样：
 *   教务系统（202.116.92.49）属于中国教育和科研网（CERNET），**境外访问不到**：
 *     - 校园网内的电脑   → ✅ 能抓到
 *     - Render（境外）   → ❌ UNREACHABLE，25 秒超时
 *   而两端也不能自己直连：
 *     - 网页端 fetch 被 CORS 拦；iframe 是混合内容，会被浏览器拦截
 *     - 小程序 wx.request 只能用已备案 https 域名；web-view 业务域名要 ICP 备案
 *   所以：校园网内抓 → 给两端用，绕开这两个死结。
 *
 * ★ 两种工作模式（可同时开）
 * ------------------------------------------------------------------
 *   ① 【被调用现抓】—— 推荐，符合「有人看时才现抓」
 *      本进程起一个 HTTP 服务（默认 8787），线上服务器（Render）收到查询请求时
 *      反过来调本机的 /fetch?starttime=xxx，本机**当场**去教务系统抓一次再返回。
 *      好处：数据永远是最新的，且不需要任何定时任务、不需要常驻轮询。
 *      部署：把本机端口用 Cloudflare Tunnel 之类暴露给 Render 即可（server-to-server，
 *            不需要 ICP 备案，因为不是给微信小程序用的）。
 *
 *   ② 【主动推送】—— 备用
 *      每 N 分钟抓一次，POST 到 Render 的 /api/ks/push。Render 存起来供两端读。
 *      适合「采集器所在机器不方便被 Render 回调」的情况（比如只在内网）。
 *
 * 用法：
 *   node tools/ks-collector/collector.js                  # 起服务（被调用现抓）
 *   node tools/ks-collector/collector.js --push            # 同时开启主动推送
 *   node tools/ks-collector/collector.js --push --interval=10
 *   node tools/ks-collector/collector.js --once           # 只抓一次（测试用）
 *
 * 环境变量：
 *   KS_TARGET      线上服务器地址（默认 https://shift-scheduler-93l6.onrender.com）
 *   KS_PUSH_TOKEN  推送密钥（若服务端配了 KS_PUSH_TOKEN，两边必须一致）
 *   KS_BOARD_BASE  教务系统地址（默认 http://202.116.92.49）
 *   KS_LISTEN_PORT 本机服务端口（默认 8787）
 *   KS_LISTEN_HOST 监听地址（默认 127.0.0.1；需要被外部访问时改成 0.0.0.0）
 *   KS_COLLECTOR_TTL_MS 本机短缓存窗口（默认 120000 毫秒；同一周在此窗口内复用结果）
 *
 * Windows 计划任务：
 *   见同目录 collector-task.bat
 */

const http = require('http')
const https = require('https')

// ========== 配置 ==========
const TARGET = (process.env.KS_TARGET || 'https://shift-scheduler-93l6.onrender.com').replace(/\/+$/, '')
const PUSH_TOKEN = process.env.KS_PUSH_TOKEN || ''
const BOARD_BASE = process.env.KS_BOARD_BASE || 'http://202.116.92.49'
const BOARD_PATH = '/servlet/showpage'
const LISTEN_PORT = Number(process.env.KS_LISTEN_PORT || 8787)
const LISTEN_HOST = process.env.KS_LISTEN_HOST || '127.0.0.1'
// 本机服务的鉴权 token（Render 回调时要带上）
const COLLECTOR_TOKEN = process.env.KS_COLLECTOR_TOKEN || process.env.KS_PUSH_TOKEN || ''

const ONCE = process.argv.includes('--once')
const PUSH_MODE = process.argv.includes('--push')
const INTERVAL_ARG = process.argv.find(a => a.startsWith('--interval='))
const INTERVAL_MIN = INTERVAL_ARG ? Number(INTERVAL_ARG.split('=')[1]) : 10
const TIMEOUT_MS = Number(process.env.KS_TIMEOUT_MS || 40000)
// 本机短缓存：同一周的看板在这个时间窗内直接复用，避免多人同时看时反复压教务系统。
// 窗口很小（默认 2 分钟），体感上仍然是「现抓」。
const TTL_MS = Number(process.env.KS_COLLECTOR_TTL_MS || 120000)
const fetchCache = new Map()   // starttime -> { ts, payload }

// 要采集哪几周：本周 + 后面几周
const WEEKS_AHEAD = Number(process.env.KS_WEEKS_AHEAD || 2)

const UA = 'shift-scheduler-ks-collector/1.0'

function pad2(n) { return (n < 10 ? '0' : '') + n }
function toDateStr(d) {
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
}
function weekStartOf(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  if (isNaN(d.getTime())) return null
  const back = (d.getUTCDay() + 6) % 7
  d.setUTCDate(d.getUTCDate() - back)
  return toDateStr(d)
}

// ========== HTTP ==========
function httpGet(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const client = u.protocol === 'https:' ? https : http
    const started = Date.now()
    const req = client.get(url, {
      timeout: TIMEOUT_MS,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }
    }, r => {
      const chunks = []
      let size = 0
      r.on('data', c => {
        size += c.length
        if (size > 12 * 1024 * 1024) {
          req.destroy()
          reject(new Error('响应过大'))
          return
        }
        chunks.push(c)
      })
      r.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (r.statusCode !== 200) {
          reject(new Error('HTTP ' + r.statusCode))
          return
        }
        resolve({ body, ms: Date.now() - started })
      })
    })
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')) })
    req.on('error', reject)
  })
}

function httpPostJson(url, obj, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const client = u.protocol === 'https:' ? https : http
    const data = JSON.stringify(obj)
    const started = Date.now()
    const req = client.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }, headers || {})
    }, r => {
      let d = ''
      r.on('data', c => (d += c))
      r.on('end', () => {
        let j = null
        try { j = JSON.parse(d) } catch (e) {}
        resolve({ status: r.statusCode, json: j, raw: d, ms: Date.now() - started })
      })
    })
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')) })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

// ========== 解析（与服务器端保持一致的逻辑） ==========
function stripTags(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseHeaderDates(html) {
  const navBlock = html.indexOf('<div id="nav">')
  const contentStart = html.indexOf('<div id="table_content"')
  const head = html.slice(navBlock >= 0 ? navBlock : 0, contentStart > 0 ? contentStart : html.length)
  const days = []
  const re = /星期([一二三四五六日])（(\d{4}-\d{2}-\d{2})）/g
  let m
  while ((m = re.exec(head)) !== null) days.push({ week: '周' + m[1], date: m[2] })
  return days
}

function parseCellDetail(inner) {
  const items = []
  const re = /<p class='w_tqxx'><font[^>]*>([^<]*)<\/font><\/br>([^<]*)/g
  let m
  while ((m = re.exec(inner)) !== null) {
    const text = stripTags(m[2])
    if (text) items.push({ type: stripTags(m[1]), text: text })
  }
  return items
}

function parseTagList(tagHtml) {
  const list = []
  String(tagHtml || '').replace(/<br\s*\/?>/gi, '\n').split(/[\r\n]+/).forEach(p => {
    const t = stripTags(p)
    if (t && list.indexOf(t) === -1) list.push(t)
  })
  return list
}

function parseBoard(html) {
  const days = parseHeaderDates(html)
  const start = html.indexOf('<div id="table_content"')
  if (start === -1) throw new Error('未找到课室表格（可能返回的是登录页）')
  const body = html.slice(start)

  const buildings = []
  let current = null
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g
  let rm
  while ((rm = rowRe.exec(body)) !== null) {
    const rowHtml = rm[1]
    const bMatch = rowHtml.match(/<td[^>]*rowspan="(\d+)"[^>]*>([^<]*)<\/td>/)
    if (bMatch) {
      const name = stripTags(bMatch[2])
      if (name && name !== '教学楼') {
        current = { name: name, rooms: [] }
        buildings.push(current)
      }
    }
    if (!current) continue

    const roomMatch = rowHtml.match(/<div class="shows">([\s\S]*?)<\/div>/)
    if (!roomMatch) continue
    const roomName = stripTags(roomMatch[1])
    if (!roomName) continue
    const descMatch = rowHtml.match(/<div style="display:none;" class="shoind">([\s\S]*?)<\/div>/)

    let seats = null
    const afterRoom = rowHtml.slice(roomMatch.index + roomMatch[0].length)
    const seatMatch = afterRoom.match(/<td[^>]*>(\d+)<\/td>/)
    if (seatMatch) seats = Number(seatMatch[1])

    const cells = []
    const cellRe = /<td[^>]*style="position: relative;[^"]*"[^>]*>([\s\S]*?)<\/td>/g
    let cm
    while ((cm = cellRe.exec(rowHtml)) !== null) {
      const inner = cm[1]
      // 关键：必须有 jxxm_div —— 课室名那一格也是 position:relative，
      //      只按 style 匹配会把它当成第一个时段格，导致整体错位一格
      if (inner.indexOf('class="jxxm_div"') === -1) continue
      const tagMatch = inner.match(/<div class="jxxm_div">([\s\S]*?)<\/div>/)
      cells.push({
        types: tagMatch ? parseTagList(tagMatch[1]) : [],
        items: parseCellDetail(inner)
      })
    }

    const expect = days.length * 3
    const slots = []
    const n = Math.min(cells.length, expect)
    for (let i = 0; i < n; i++) {
      const d = Math.floor(i / 3)
      const p = ['上午', '下午', '晚上'][i % 3]
      slots.push({
        date: days[d] ? days[d].date : '',
        week: days[d] ? days[d].week : '',
        period: p,
        types: cells[i].types,
        tag: cells[i].types.join('/'),
        items: cells[i].items,
        busy: cells[i].types.length > 0 || cells[i].items.length > 0
      })
    }

    current.rooms.push({
      name: roomName,
      desc: descMatch ? stripTags(descMatch[1]) : '',
      seats: seats,
      slots: slots
    })
  }
  return { days, buildings }
}

// ========== 「被调用现抓」：本机 HTTP 服务 ==========
// 线上服务器（Render）收到课室查询时，会反过来调这里的 /fetch?starttime=xxx，
// 本机当场去教务系统抓一次再返回 —— 数据永远是最新的，且不需要定时轮询。
//
// 安全：只接受带正确 token 的请求（或只监听 127.0.0.1 由隧道转发）。

function serveLocal() {
  const server = http.createServer(async function (req, res) {
    const u = new URL(req.url, 'http://localhost')
    const path = u.pathname

    // 健康检查
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'ks-collector', board: BOARD_BASE, at: new Date().toISOString() }))
      return
    }

    // 现抓：/fetch?starttime=2026-12-09
    if (path === '/fetch') {
      const starttime = String(u.searchParams.get('starttime') || '').trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(starttime)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, msg: 'starttime 格式不对' }))
        return
      }
      const token = String(req.headers['x-ks-token'] || u.searchParams.get('token') || '')
      if (COLLECTOR_TOKEN && token !== COLLECTOR_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, msg: 'token 不正确' }))
        return
      }
      // 短 TTL 命中：直接复用（同一时间窗内多人查看不再压教务系统）
      const cached = fetchCache.get(starttime)
      if (cached && (Date.now() - cached.ts) < TTL_MS) {
        const payload = Object.assign({}, cached.payload, { cached: true, cacheAgeSec: Math.round((Date.now() - cached.ts) / 1000) })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
        return
      }
      try {
        const url = BOARD_BASE + BOARD_PATH +
          '?eventID=61001&all_mba_res=ks.kb.list&nocklogin=1&starttime=' + encodeURIComponent(starttime)
        const r = await httpGet(url)
        const parsed = parseBoard(r.body)
        let roomCount = 0
        parsed.buildings.forEach(b => { roomCount += (b.rooms || []).length })
        const payload = {
          ok: true,
          weekStart: starttime,
          days: parsed.days,
          buildings: parsed.buildings,
          roomCount: roomCount,
          fetchedMs: r.ms,
          fetchedAt: Date.now()
        }
        fetchCache.set(starttime, { ts: Date.now(), payload: payload })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(Object.assign({}, payload, { cached: false })))
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, msg: '抓取失败：' + e.message }))
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, msg: 'not found' }))
  })

  server.listen(LISTEN_PORT, LISTEN_HOST, function () {
    console.log('')
    console.log('  ┌─────────────────────────────────────────────┐')
    console.log('  │  课室占用采集器已启动                          │')
    console.log('  ├─────────────────────────────────────────────┤')
    console.log('  │  监听地址   : ' + LISTEN_HOST + ':' + LISTEN_PORT + '                    │')
    console.log('  │  现抓接口   : /fetch?starttime=YYYY-MM-DD     │')
    console.log('  │  健康检查   : /health                        │')
    console.log('  │  教务系统   : ' + BOARD_BASE + '               │')
    console.log('  │  主动推送   : ' + (PUSH_MODE ? '开启（每 ' + INTERVAL_MIN + ' 分钟）' : '关闭') + '              │')
    console.log('  └─────────────────────────────────────────────┘')
    console.log('')
    console.log('  下一步：把这个地址暴露给线上服务器（在 Render 加环境变量）')
    console.log('    KS_FETCH_BASE = <你的公网地址>')
    console.log('    KS_FETCH_TOKEN = <和本机 KS_COLLECTOR_TOKEN 一致>')
    console.log('')
    console.log('  Ctrl+C 退出')
  })

  return server
}

// ========== 主流程 ==========
function targetWeeks() {
  const out = []
  let ws = weekStartOf(toDateStr(new Date()))
  for (let i = 0; i <= WEEKS_AHEAD; i++) {
    out.push(ws)
    const d = new Date(ws + 'T00:00:00Z')
    d.setUTCDate(d.getUTCDate() + 7)
    ws = toDateStr(d)
  }
  return out
}

async function collectOnce() {
  const weeks = targetWeeks()
  console.log('[' + new Date().toISOString() + '] 开始采集，目标周：' + weeks.join(', '))

  let ok = 0
  let fail = 0
  for (const ws of weeks) {
    try {
      const url = BOARD_BASE + BOARD_PATH +
        '?eventID=61001&all_mba_res=ks.kb.list&nocklogin=1&starttime=' + encodeURIComponent(ws)
      const r = await httpGet(url)
      const parsed = parseBoard(r.body)
      if (!parsed.days.length || !parsed.buildings.length) {
        console.log('  [' + ws + '] 页面里没有课室数据，跳过')
        fail++
        continue
      }
      let roomCount = 0
      parsed.buildings.forEach(b => { roomCount += (b.rooms || []).length })

      // 推原始 HTML —— 解析逻辑只在服务器端维护一份，避免两边不一致
      const headers = {}
      if (PUSH_TOKEN) headers['X-KS-Push-Token'] = PUSH_TOKEN
      const p = await httpPostJson(TARGET + '/api/ks/push', {
        weekStart: ws,
        html: r.body
      }, headers)
      if (p.status === 200 && p.json && p.json.ok) {
        console.log('  [' + ws + '] ✅ 抓取 ' + r.ms + 'ms / ' + parsed.days.length + ' 天 / ' +
          roomCount + ' 个课室 → 已推送')
        ok++
      } else {
        console.log('  [' + ws + '] ❌ 推送失败：' + (p.raw || '').slice(0, 200))
        fail++
      }
    } catch (e) {
      console.log('  [' + ws + '] ❌ 抓取失败：' + e.message)
      fail++
    }
  }
  console.log('本轮完成：成功 ' + ok + '，失败 ' + fail)
  return { ok, fail }
}

async function main() {
  if (ONCE) {
    const r = await collectOnce()
    process.exit(r.fail > 0 && r.ok === 0 ? 1 : 0)
  }

  // 「被调用现抓」模式：常驻 HTTP 服务，等线上服务器来调
  if (!PUSH_MODE) {
    serveLocal()
    return
  }

  // 「主动推送」模式：常驻 + 定时推送（两种模式也可以同时开）
  serveLocal()
  console.log('课室占用采集器已启动（主动推送模式）')
  console.log('  目标服务器 : ' + TARGET)
  console.log('  采集间隔   : ' + INTERVAL_MIN + ' 分钟')
  console.log('  采集周数   : 本周 + 后面 ' + WEEKS_AHEAD + ' 周')
  console.log('  推送密钥   : ' + (PUSH_TOKEN ? '已配置' : '未配置'))
  await collectOnce()
  setInterval(function () {
    collectOnce().catch(e => console.log('采集异常：', e.message))
  }, INTERVAL_MIN * 60 * 1000)
}

main().catch(function (e) {
  console.error('采集器启动失败：', e)
  process.exit(1)
})
