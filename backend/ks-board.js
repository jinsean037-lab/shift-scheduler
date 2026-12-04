/**
 * 课室占用数据仓库（v8.11.1）
 * ------------------------------------------------------------------
 * 背景与架构演进：
 *
 *   v8.11 初版：Render 后端直接抓教务系统 → 失败。
 *   实测原因：教务系统（202.116.92.49）属于中国教育和科研网（CERNET），
 *   **境外出口访问不到**：
 *     - 校园网内的电脑     → ✅ 4.5~9.5 秒抓到 400KB
 *     - 国内教育网侧出口   → ✅ 能抓到
 *     - Render（境外）     → ❌ UNREACHABLE，25 秒超时
 *   这不是配置问题，是网络位置问题，调参/换 URL 都解决不了。
 *
 *   同时，两端也无法「自己直连」：
 *     - 网页端：浏览器 fetch 被 CORS 拦（教务系统无 Access-Control-Allow-Origin）；
 *       iframe 也行不通——我们的页面是 HTTPS，嵌 HTTP iframe 属于混合内容会被浏览器拦截。
 *     - 小程序端：wx.request 只能用已备案 https 域名（不能用 IP）；
 *       web-view 的业务域名同样要 ICP 备案，.onrender.com 备不了案。
 *
 *   v8.11.1 方案：**校园网内的采集器 → 给两端供数**
 *     ① 采集器（tools/ks-collector）跑在校园网内的机器上。
 *        主模式是「被调用现抓」：Render 收到查询请求时反过来调采集器的 /fetch，
 *        采集器当场去教务系统抓一次再返回 —— 满足「有人看时才现抓」。
 *        备模式是「主动推送」：采集器定时 POST /api/ks/push 到 Render。
 *     ② Render 把拿到的数据缓起来，对外仍是 /api/ks/rooms
 *     ③ 网页端 / 小程序端**代码不用改**，照常调 /api/ks/rooms
 *
 *   这样数据来自校园网，且绕开了 CORS 和小程序域名白名单两个死结。
 *
 * 数据来源标识（前端会显示出来，让用户知道数据是谁抓的）：
 *   'collector' —— 校园网采集器推送的（正常情况）
 *   'direct'    —— Render 自己抓的（只有 Render 能出网到该 IP 时才可能）
 *   'stale'     —— 用的是过期缓存
 */

const http = require('http')
const https = require('https')

// ========== 配置 ==========
const KS_BASE = process.env.KS_BOARD_BASE || 'http://202.116.92.49'
const KS_PATH = '/servlet/showpage'
const KS_TIMEOUT_MS = Number(process.env.KS_TIMEOUT_MS || 25000)
const KS_CACHE_TTL_MS = Number(process.env.KS_CACHE_TTL_MS || 10 * 60 * 1000)
// 采集器推送的数据，在多久之内算「新鲜」
const KS_FRESH_MS = Number(process.env.KS_FRESH_MS || 30 * 60 * 1000)
// 超过多久就完全不用了（宁可报「数据太旧」也不给过期数据）
const KS_MAX_AGE_MS = Number(process.env.KS_MAX_AGE_MS || 12 * 60 * 60 * 1000)
// 采集器推送用的密钥（防止被人随便刷数据）
const KS_PUSH_TOKEN = process.env.KS_PUSH_TOKEN || ''

// ===== v8.11.1：回调校园网采集器 =====
// 采集器部署在校园网内的机器上（Render 访问不到 CERNET，它可以）。
// Render 收到查询请求时反过来调它，让它**当场**抓一次 —— 满足「有人看时才现抓」。
const KS_FETCH_BASE = (process.env.KS_FETCH_BASE || '').replace(/\/+$/, '')
const KS_FETCH_TOKEN = process.env.KS_FETCH_TOKEN || ''
const KS_FETCH_TIMEOUT_MS = Number(process.env.KS_FETCH_TIMEOUT_MS || 35000)

const KS_USER_AGENT = 'shift-scheduler-ks-board/1.1'

// 内存缓存：key = 周起始日
const cache = new Map()      // key -> { ts, data }
const inflight = new Map()   // key -> Promise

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

// ========== 抓取（仅当 Render 能出网时才用得上） ==========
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

  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g
  const buildings = []
  let current = null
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

// ========== 回调校园网采集器现抓 ==========
// 采集器返回的是**已解析的 JSON**（days / buildings），直接用即可。
function fetchFromCollector(starttime) {
  return new Promise(function (resolve, reject) {
    if (!KS_FETCH_BASE) {
      reject(new Error('未配置 KS_FETCH_BASE（没有可用的校园网采集器）'))
      return
    }
    const u = new URL(KS_FETCH_BASE + '/fetch?starttime=' + encodeURIComponent(starttime))
    const client = u.protocol === 'https:' ? https : http
    const headers = { 'User-Agent': KS_USER_AGENT, Accept: 'application/json' }
    if (KS_FETCH_TOKEN) headers['X-KS-Token'] = KS_FETCH_TOKEN
    const started = Date.now()
    const req = client.get(u, { timeout: KS_FETCH_TIMEOUT_MS, headers: headers }, function (res) {
      const chunks = []
      let size = 0
      res.on('data', function (c) {
        size += c.length
        if (size > 12 * 1024 * 1024) {
          req.destroy()
          reject(new Error('采集器响应过大'))
          return
        }
        chunks.push(c)
      })
      res.on('end', function () {
        const body = Buffer.concat(chunks).toString('utf8')
        let j = null
        try { j = JSON.parse(body) } catch (e) {}
        if (res.statusCode !== 200) {
          reject(new Error('采集器返回 HTTP ' + res.statusCode + (j && j.msg ? '（' + j.msg + '）' : '')))
          return
        }
        if (!j || !j.ok || !j.days || !j.buildings) {
          reject(new Error('采集器返回的数据不完整'))
          return
        }
        resolve({ data: j, ms: Date.now() - started })
      })
    })
    req.on('timeout', function () {
      req.destroy()
      reject(new Error('采集器响应超时'))
    })
    req.on('error', function (err) {
      reject(err)
    })
  })
}

// ========== 采集器推送入口 ==========
/**
 * 接收采集器推送的数据（已解析的 JSON）
 * @param {object} payload { weekStart, days, buildings }
 * @returns {object} { ok, msg }
 */
function pushFromCollector(payload) {
  if (!payload || !payload.weekStart) {
    return { ok: false, msg: '缺少 weekStart' }
  }
  if (!Array.isArray(payload.days) || !payload.days.length) {
    return { ok: false, msg: '缺少 days' }
  }
  if (!Array.isArray(payload.buildings) || !payload.buildings.length) {
    return { ok: false, msg: '缺少 buildings' }
  }
  const start = weekStartOf(payload.weekStart)
  if (!start) return { ok: false, msg: 'weekStart 格式不对' }

  const data = {
    weekStart: start,
    weekEnd: payload.days.length ? payload.days[payload.days.length - 1].date : '',
    days: payload.days,
    buildings: payload.buildings,
    fetchedAt: Date.now(),
    source: 'collector',
    sourceMs: 0
  }
  cache.set(start, { ts: Date.now(), data: data })
  return { ok: true, msg: '已接收', weekStart: start, roomCount: countRooms(data.buildings) }
}

function countRooms(buildings) {
  let n = 0
  ;(buildings || []).forEach(function (b) { n += (b.rooms || []).length })
  return n
}

// 采集器也可以直接推原始 HTML，由服务器解析（省得采集器重复实现解析逻辑）
function pushRawHtml(weekStart, html) {
  let parsed
  try {
    parsed = parseBoard(html)
  } catch (e) {
    return { ok: false, msg: '解析失败：' + e.message }
  }
  if (!parsed.days.length || !parsed.buildings.length) {
    return { ok: false, msg: '页面里没有课室数据（可能教务系统改版了）' }
  }
  const data = {
    weekStart: weekStartOf(weekStart) || weekStart,
    weekEnd: parsed.days.length ? parsed.days[parsed.days.length - 1].date : '',
    days: parsed.days,
    buildings: parsed.buildings,
    fetchedAt: Date.now(),
    source: 'collector',
    sourceMs: 0
  }
  cache.set(data.weekStart, { ts: Date.now(), data: data })
  return { ok: true, msg: '已接收（原始 HTML）', weekStart: data.weekStart, roomCount: countRooms(data.buildings) }
}

// ========== 对外接口 ==========
/**
 * 取某一周的课室占用情况
 * 取数顺序（v8.11.1）：
 *   ① 回调校园网采集器**现抓**（配了 KS_FETCH_BASE 时）—— 数据最新，符合「有人看时才现抓」
 *   ② 内存缓存里有新鲜数据（采集器推的）→ 直接用
 *   ③ 尝试自己抓（只有 Render 能出网时才成功）
 *   ④ 内存缓存里有旧数据 → 标 stale 返回
 *   ⑤ 都没有 → 抛 UNREACHABLE
 */
function getOccupancy(dateStr) {
  const start = weekStartOf(dateStr) || weekStartOf(toDateStr(new Date()))
  const now = Date.now()
  const hit = cache.get(start)

  // ① 有配置采集器 → 现抓（这是主路径）
  if (KS_FETCH_BASE) {
    if (inflight.has(start)) return inflight.get(start)
    const p = fetchFromCollector(start).then(function (r) {
      const data = {
        weekStart: start,
        weekEnd: r.data.days.length ? r.data.days[r.data.days.length - 1].date : '',
        days: r.data.days,
        buildings: r.data.buildings,
        fetchedAt: r.data.fetchedAt || Date.now(),
        source: 'collector',
        sourceMs: r.ms
      }
      cache.set(start, { ts: Date.now(), data: data })
      return { ok: true, data: data, cached: false, fetchedAt: data.fetchedAt, source: 'collector' }
    }).catch(function (err) {
      // 采集器挂了 → 回落到缓存 / 自己抓
      console.warn('[ks-board] 采集器回调失败：' + err.message)
      // 关键：先把 inflight 里的自己删掉，再调回落。
      // 否则回落函数里的去重检查会等自己 → 死锁；
      // 而且外层 finally 也会把回落刚建的那条记录误删（并发去重失效）。
      inflight.delete(start)
      return fallbackOccupancy(start, hit, now, err)
    }).finally(function () {
      inflight.delete(start)
    })
    inflight.set(start, p)
    return p
  }

  // ② 没配置采集器 → 走缓存 / 自己抓
  if (hit && (now - hit.ts) < KS_FRESH_MS) {
    return Promise.resolve({
      ok: true,
      data: hit.data,
      cached: true,
      fetchedAt: hit.data.fetchedAt,
      source: hit.data.source || 'collector'
    })
  }
  return fallbackOccupancy(start, hit, now, null)
}

// 回落逻辑：自己抓 → 旧缓存 → 报错
function fallbackOccupancy(start, hit, now, collectorErr) {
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
      source: 'direct',
      sourceMs: r.ms
    }
    cache.set(start, { ts: Date.now(), data: data })
    return { ok: true, data: data, cached: false, fetchedAt: data.fetchedAt, source: 'direct' }
  }).catch(function (err) {
    // 抓不到 → 回落到旧缓存
    const stale = cache.get(start)
    if (stale && (now - stale.ts) < KS_MAX_AGE_MS) {
      return {
        ok: true,
        data: stale.data,
        cached: true,
        fetchedAt: stale.data.fetchedAt,
        source: 'stale',
        stale: true,
        staleMinutes: Math.round((now - stale.ts) / 60000)
      }
    }
    const netCodes = ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']
    const isNet = netCodes.indexOf(err.code || '') !== -1 || /超时|timeout|socket hang up|EAI_AGAIN/i.test(err.message || '')
    const e = new Error(err.message)
    e.code = err.code === 'PARSE_FAILED' ? 'PARSE_FAILED' : (isNet ? 'UNREACHABLE' : 'FETCH_FAILED')
    // 采集器也失败时，把原因一并带出去，方便前端判断
    if (collectorErr) e.collectorError = collectorErr.message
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

// 采集器推送鉴权：没有配 token 就允许（内网自用场景），配了就必须带对
function checkPushToken(token) {
  if (!KS_PUSH_TOKEN) return true
  return String(token || '') === KS_PUSH_TOKEN
}

module.exports = {
  getOccupancy,
  pushFromCollector,
  pushRawHtml,
  clearCache,
  checkPushToken,
  countRooms,
  _internal: {
    parseBoard: parseBoard,
    parseHeaderDates: parseHeaderDates,
    weekStartOf: weekStartOf,
    nextWeekStart: nextWeekStart,
    fetchBoard: fetchBoard,
    parseTagList: parseTagList
  }
}
