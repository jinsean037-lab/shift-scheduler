/**
 * 课室占用看板抓取模块（v8.11）
 * ------------------------------------------------------------------
 * 数据源：中山大学岭南学院综合信息管理系统 · 课室占用看板
 *        http://202.116.92.49/ 下的「课室占用看板」页面
 *
 * 为什么要做这个模块：
 *   课室占用信息只在这个系统里看，助理们经常问「明天哪个教室空着」。
 *   但这个系统：
 *     ① 只在校内网能进（根路径是登录页）
 *     ② 没有 CORS 响应头 —— 网页端/小程序端都不能直接 fetch
 *     ③ 小程序的 wx.request 只能请求已备案的 https 域名，不能用 IP
 *   所以唯一可行的做法是：由后端代理抓取 → 解析成 JSON → 缓存 → 提供给两端。
 *
 * 抓取特征（实测）：
 *   - 单次响应约 400KB，服务端渲染耗时 4.5~9.5 秒（很慢，必须缓存）
 *   - 免登录参数 nocklogin=1
 *   - starttime=YYYY-MM-DD 可以定位到那一周（7 天 × 上午/下午/晚上）
 *   - 学期末周会被截断（例如 2026-12-28 那周只有 4 天）
 *   - 没有 CORS 头，且响应是 GB2312/UTF-8 混杂的中文 HTML
 *
 * 设计要点：
 *   ① 按「周」为单位缓存（starttime 的语义是周）
 *   ② 同 key 请求去重（单飞）—— 抓一次要 5~9 秒，不能并发打爆教务系统
 *   ③ 抓取失败时区分「连不上」与「解析失败」，给前端不同的提示
 *   ④ 绝不把教务系统的原始 HTML 吐给前端
 */

const http = require('http')

// ========== 配置 ==========
const KS_BASE = process.env.KS_BOARD_BASE || 'http://202.116.92.49'
const KS_PATH = '/servlet/showpage'
const KS_TIMEOUT_MS = Number(process.env.KS_TIMEOUT_MS || 25000)
const KS_CACHE_TTL_MS = Number(process.env.KS_CACHE_TTL_MS || 10 * 60 * 1000)
const KS_USER_AGENT = 'shift-scheduler-ks-board/1.0'

// 缓存：key = 周起始日字符串
const cache = new Map()          // key -> { ts, data }
const inflight = new Map()       // key -> Promise

// ========== 工具 ==========
function pad2(n) { return (n < 10 ? '0' : '') + n }

function toDateStr(d) {
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
}

// 把任意日期归一到「所在周的周一」（教务系统 starttime 的语义是周）
function weekStartOf(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  if (isNaN(d.getTime())) return null
  const dow = d.getUTCDay()            // 0=周日
  const back = (dow + 6) % 7            // 周一=0
  d.setUTCDate(d.getUTCDate() - back)
  return toDateStr(d)
}

function nextWeekStart(dateStr) {
  const ws = weekStartOf(dateStr)
  if (!ws) return null
  const d = new Date(ws + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + 7)
  return toDateStr(d)
}

// HTML 实体解码（教务系统里中文基本是原样 UTF-8，但偶尔有 &nbsp; &amp;）
function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)) })
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

// ========== 抓取 ==========
function fetchBoard(starttime) {
  return new Promise(function (resolve, reject) {
    const qs = 'eventID=61001&all_mba_res=ks.kb.list&nocklogin=1&starttime=' + encodeURIComponent(starttime)
    const url = KS_BASE + KS_PATH + '?' + qs
    const started = Date.now()
    const req = http.get(url, {
      timeout: KS_TIMEOUT_MS,
      headers: {
        'User-Agent': KS_USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml'
      }
    }, function (res) {
      const chunks = []
      let size = 0
      res.on('data', function (c) {
        size += c.length
        // 防御：异常大的响应直接掐断（正常约 400KB）
        if (size > 8 * 1024 * 1024) {
          req.destroy()
          reject(new Error('响应过大'))
          return
        }
        chunks.push(c)
      })
      res.on('end', function () {
        const body = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          reject(new Error('HTTP ' + res.statusCode))
          return
        }
        resolve({ body: body, ms: Date.now() - started })
      })
    })
    req.on('timeout', function () {
      req.destroy()
      reject(new Error('请求超时'))
    })
    req.on('error', function (err) {
      reject(err)
    })
  })
}

// ========== 解析 ==========
// 表头：<td width="12%" colspan="3" >星期一（2026-12-07）</td>
function parseHeaderDates(html) {
  const navBlock = html.indexOf('<div id="nav">')
  const contentStart = html.indexOf('<div id="table_content"')
  const head = html.slice(navBlock >= 0 ? navBlock : 0, contentStart > 0 ? contentStart : html.length)
  const days = []
  const re = /星期([一二三四五六日])（(\d{4}-\d{2}-\d{2})）/g
  let m
  while ((m = re.exec(head)) !== null) {
    days.push({ week: '周' + m[1], date: m[2] })
  }
  return days
}

// 单元格里的占用详情：
//   <p class='w_tqxx'><font style=color:red>本科</font></br>鲁晓东 本科:国际经济学 19:00-21:35</p>
function parseCellDetail(inner) {
  const items = []
  const re = /<p class='w_tqxx'><font[^>]*>([^<]*)<\/font><\/br>([^<]*)/g
  let m
  while ((m = re.exec(inner)) !== null) {
    const text = stripTags(m[2])
    if (!text) continue
    items.push({ type: stripTags(m[1]), text: text })
  }
  return items
}

// 一个格子里可能有多种事项类型（例如同一格既有「本科」又有「博士」）。
// 原始 HTML 里 jxxm_div 内是多段换行分隔的文本，所以要拆成数组。
function parseTagList(tagHtml) {
  const list = []
  // 先把 <br> / 换行当成分隔符
  const parts = String(tagHtml || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/[\r\n]+/)
  parts.forEach(function (p) {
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

  // 按 <tr> 切行
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g
  const buildings = []
  let current = null
  let rm
  while ((rm = rowRe.exec(body)) !== null) {
    const rowHtml = rm[1]

    // 教学楼（带 rowspan 的第一列）
    const bMatch = rowHtml.match(/<td[^>]*rowspan="(\d+)"[^>]*>([^<]*)<\/td>/)
    if (bMatch) {
      const name = stripTags(bMatch[2])
      if (name && name !== '教学楼') {
        current = { name: name, rooms: [] }
        buildings.push(current)
      }
    }
    if (!current) continue

    // 课室名
    const roomMatch = rowHtml.match(/<div class="shows">([\s\S]*?)<\/div>/)
    if (!roomMatch) continue
    const roomName = stripTags(roomMatch[1])
    if (!roomName) continue

    // 课室说明（鼠标悬停显示的那段）
    const descMatch = rowHtml.match(/<div style="display:none;" class="shoind">([\s\S]*?)<\/div>/)

    // 座位数：课室名之后第一个纯数字 td
    let seats = null
    const afterRoom = rowHtml.slice(roomMatch.index + roomMatch[0].length)
    const seatMatch = afterRoom.match(/<td[^>]*>(\d+)<\/td>/)
    if (seatMatch) seats = Number(seatMatch[1])

    // 21 个时段格子（7 天 × 上午/下午/晚上）
    // 注意：必须要求格子里有 jxxm_div —— 课室名那一格也是 position:relative，
    //       只按 style 匹配会把它当成第一个时段格，导致整体错位一格。
    const cells = []
    const cellRe = /<td[^>]*style="position: relative;[^"]*"[^>]*>([\s\S]*?)<\/td>/g
    let cm
    while ((cm = cellRe.exec(rowHtml)) !== null) {
      const inner = cm[1]
      if (inner.indexOf('class="jxxm_div"') === -1) continue
      const tagMatch = inner.match(/<div class="jxxm_div">([\s\S]*?)<\/div>/)
      const types = tagMatch ? parseTagList(tagMatch[1]) : []
      const items = parseCellDetail(inner)
      cells.push({ types: types, items: items })
    }

    // 格子数应当等于 天数 × 3；不足说明学期末被截断，按实际天数对齐
    const expect = days.length * 3
    const slots = []
    const n = Math.min(cells.length, expect)
    for (let i = 0; i < n; i++) {
      const d = Math.floor(i / 3)
      const p = ['上午', '下午', '晚上'][i % 3]
      const c = cells[i]
      slots.push({
        date: days[d] ? days[d].date : '',
        week: days[d] ? days[d].week : '',
        period: p,
        types: c.types,
        tag: c.types.join('/'),
        items: c.items,
        busy: c.types.length > 0 || c.items.length > 0
      })
    }

    current.rooms.push({
      name: roomName,
      desc: descMatch ? stripTags(descMatch[1]) : '',
      seats: seats,
      slots: slots
    })
  }

  return { days: days, buildings: buildings }
}

// ========== 对外接口 ==========
/**
 * 取某一周的课室占用情况
 * @param {string} dateStr 任意日期（内部会归一到所在周的周一）
 * @returns {Promise<{ok:boolean, code?:string, msg?:string, data?:object}>}
 */
function getOccupancy(dateStr) {
  const start = weekStartOf(dateStr) || weekStartOf(toDateStr(new Date()))
  const hit = cache.get(start)
  const now = Date.now()
  if (hit && (now - hit.ts) < KS_CACHE_TTL_MS) {
    return Promise.resolve({ ok: true, data: hit.data, cached: true, fetchedAt: hit.ts })
  }
  // 单飞：同一周并发请求只抓一次
  if (inflight.has(start)) return inflight.get(start)

  const p = fetchBoard(start).then(function (r) {
    let parsed
    try {
      parsed = parseBoard(r.body)
    } catch (e) {
      const err = new Error('解析课室看板失败：' + e.message)
      err.code = 'PARSE_FAILED'
      throw err
    }
    if (!parsed.days.length || !parsed.buildings.length) {
      const err = new Error('课室看板返回空数据（教务系统可能改版或已下线）')
      err.code = 'PARSE_FAILED'
      throw err
    }
    const data = {
      weekStart: start,
      weekEnd: parsed.days.length ? parsed.days[parsed.days.length - 1].date : '',
      days: parsed.days,
      buildings: parsed.buildings,
      fetchedAt: Date.now(),
      sourceMs: r.ms
    }
    cache.set(start, { ts: Date.now(), data: data })
    return { ok: true, data: data, cached: false, fetchedAt: data.fetchedAt }
  }).catch(function (err) {
    // 连不上（超时 / DNS / 连接拒绝）→ 判定为「教务系统不可达」
    const netCodes = ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']
    const isNet = netCodes.indexOf(err.code || '') !== -1 || /超时|timeout|socket hang up|EAI_AGAIN/i.test(err.message || '')
    const e = new Error(err.message)
    e.code = err.code === 'PARSE_FAILED' ? 'PARSE_FAILED' : (isNet ? 'UNREACHABLE' : 'FETCH_FAILED')
    throw e
  }).finally(function () {
    inflight.delete(start)
  })

  inflight.set(start, p)
  return p
}

function clearCache() {
  cache.clear()
  inflight.clear()
}

module.exports = {
  getOccupancy,
  clearCache,
  // 导出内部函数给测试用
  _internal: {
    parseBoard: parseBoard,
    parseHeaderDates: parseHeaderDates,
    weekStartOf: weekStartOf,
    nextWeekStart: nextWeekStart,
    fetchBoard: fetchBoard
  }
}
