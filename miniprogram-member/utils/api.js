// v8.10.2（重要）：不能在模块顶层调用 getApp()
// 背景：app.js 顶层 require 了本模块（为了调 warmupInBackground），
//      而此时 App() 还没注册，getApp() 会返回 undefined。
//      于是模块级的 const app = getApp() 拿到 undefined，
//      之后任何一次 baseUrl() 都会抛
//      「Cannot read property 'globalData' of undefined」，
//      所有页面请求全部失败。
// 解决：改成惰性获取 —— 每次用的时候再取，取不到就用兜底值。
function appRef() {
  try {
    return getApp() || null
  } catch (e) {
    return null
  }
}

let warmupPromise = null

// ========== v8.10 性能优化 ==========
//
// 问题：切换页面后数据要等好几秒才出来。拆开看有三块开销：
//   ① 每次业务请求前都要先打一次 /api/health（原来每次都打，白白多一个往返）
//   ② 同一个接口在同一页里被请求多次（today-status 就被打了两遍）
//   ③ 服务端每个接口都现场查一次 MongoDB
//
// 这里的解法：
//   (1) 服务就绪标记 —— 最近成功过就说明服务是热的，不必再单独探测
//   (2) 同 path 并发去重 —— 合并成一次真实请求
//   服务端那一块在 backend/server.js 里用 store 内存缓存解决。

// (1) 服务就绪标记：业务请求成功 = 服务是热的。
// 90 秒足够安全：Render 要连续 15 分钟没入站请求才会休眠。
let serviceReadyAt = 0
const SERVICE_READY_TTL = 90 * 1000

function markServiceReady() {
  serviceReadyAt = Date.now()
}

// (2) 同 path 并发请求去重（只对幂等的 GET 生效）
const inflight = {}

// (3) 响应缓存 —— 让「切换页面」秒开
// 做法：只读接口的结果缓存 30 秒（内存 + 本地 storage）。
// 命中缓存时立刻把上次的数据给页面渲染，同时后台悄悄刷新，拿到新数据写回缓存。
// 任何写操作（POST/PUT）成功后清空缓存 —— 打卡、选班、候补这类操作
// 之后马上要看到新状态，不能读到旧缓存。
const CACHE_TTL = 30 * 1000
const CACHE_PREFIX = 'apiCache:'
const CACHEABLE_PATHS = [
  '/member/today-status',
  '/member/monthly-stats',
  '/member/week-schedule',
  '/member/my-ratings',
  // v8.10.9：'/member/select-status' 已从可缓存名单移除。
  // 它是「选班是否开放」的当前状态，缓存住旧值会让成员端看不到「选班」入口。
  '/member/partner-messages',
  '/my-shifts',
  '/config',
  '/schedule',
  '/overtime',
  '/waitlist'
]

function isCacheable(path) {
  for (let i = 0; i < CACHEABLE_PATHS.length; i++) {
    if (path.indexOf(CACHEABLE_PATHS[i]) === 0) return true
  }
  return false
}

function readCache(path) {
  try {
    const hit = wx.getStorageSync(CACHE_PREFIX + path)
    if (hit && hit.t && (Date.now() - hit.t) < CACHE_TTL) return hit.d
  } catch (e) {}
  return undefined
}

function writeCache(path, data) {
  try {
    wx.setStorageSync(CACHE_PREFIX + path, { t: Date.now(), d: data })
  } catch (e) {}
}

function clearCache() {
  try {
    const keys = (wx.getStorageInfoSync().keys || []).filter(k => k.indexOf(CACHE_PREFIX) === 0)
    keys.forEach(k => wx.removeStorageSync(k))
  } catch (e) {}
}

// v8.10.2：版本升级时自动清空旧缓存。
// 小程序升级后接口结构可能变了，旧缓存里的数据结构对不上新代码，
// 会渲染出奇怪的数据。清一次最省事，也最安全。
let cacheVersionChecked = false
function ensureCacheVersion() {
  if (cacheVersionChecked) return
  cacheVersionChecked = true
  try {
    const v = require('./version')
    const saved = wx.getStorageSync('apiCacheVersion')
    if (saved !== v.VERSION) {
      clearCache()
      wx.setStorageSync('apiCacheVersion', v.VERSION)
    }
  } catch (e) {}
}

// ========== v8.10.1 请求诊断日志 ==========
// 记录最近若干条请求的路径 / 状态码 / 耗时 / 错误信息，
// 在「我的」页显示。以后再遇到「某个页面报错 / 数据不对」，
// 截一张「我的」页的诊断信息图就能定位，不用反复来回试。
const LOG_KEY = 'apiDiagLog'
const LOG_MAX = 12

function pushLog(entry) {
  try {
    const list = wx.getStorageSync(LOG_KEY) || []
    entry.id = 'l' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36)
    list.unshift(entry)
    wx.setStorageSync(LOG_KEY, list.slice(0, LOG_MAX))
  } catch (e) {}
}

function shortPath(url) {
  return String(url || '').replace(/^https?:\/\/[^/]+/i, '')
}

// 记录一次页面级错误（带堆栈第一行）
function logError(where, err) {
  const msg = (err && err.message) || String(err || '')
  const stack = (err && err.stack) || ''
  const line2 = stack.split('\n')[1] ? stack.split('\n')[1].trim() : ''
  pushLog({
    p: where,
    s: 'JS',
    ms: 0,
    ok: false,
    e: msg + (line2 ? '  @ ' + line2 : '')
  })
}

function getDiagLog() {
  try {
    return wx.getStorageSync(LOG_KEY) || []
  } catch (e) {
    return []
  }
}

function clearDiagLog() {
  try {
    wx.removeStorageSync(LOG_KEY)
  } catch (e) {}
}

function baseUrl() {
  const a = appRef()
  return (a && a.globalData && a.globalData.apiBase) || 'https://shift-scheduler-93l6.onrender.com/api'
}

function serviceOrigin() {
  return baseUrl().replace(/\/api\/?$/, '')
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function rawRequest(path, options = {}) {
  const url = /^https?:\/\//.test(path) ? path : baseUrl() + path
  const started = Date.now()
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: options.method || 'GET',
      data: options.data || {},
      header: Object.assign({ 'Content-Type': 'application/json' }, options.header || {}),
      timeout: options.timeout || 20000,
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          pushLog({ p: shortPath(url), s: res.statusCode, ms: Date.now() - started, ok: true, e: '' })
          resolve(res.data || {})
        } else {
          const err = new Error((res.data && (res.data.msg || res.data.error)) || '请求失败')
          err.statusCode = res.statusCode
          pushLog({ p: shortPath(url), s: res.statusCode, ms: Date.now() - started, ok: false, e: err.message })
          reject(err)
        }
      },
      fail(err) {
        const e = new Error(err.errMsg || '网络错误')
        e.isNetworkError = true
        pushLog({ p: shortPath(url), s: 'NET', ms: Date.now() - started, ok: false, e: e.message })
        reject(e)
      }
    })
  })
}

function isWakeupError(err) {
  const msg = (err && err.message) || ''
  return err && (err.isNetworkError || err.statusCode === 404 || /timeout|超时|fail|ERR_NAME_NOT_RESOLVED|socket|TLS/i.test(msg))
}

// v8.9 冷启动优化
// 原来打的是根路径 '/'，会加载整张 HTML 表单；改成打 /api/health（后端刻意不碰数据库，秒回）
//
// 关键：Render 冷启动时是「接受连接、但挂起请求」直到实例就绪（约 50 秒）。
// 原来的 timeout 只有 15 秒 → 请求被小程序主动超时丢弃 → 白白浪费掉正在唤醒的那次机会，
// 只能从头重试，用户等待时间翻倍。
// 现在第一次请求给 55 秒，让它「等」到服务真正起来，一次成功。
async function warmupService(options = {}) {
  const retries = options.retries || 6
  const showTip = options.showTip !== false
  let lastError = null

  for (let i = 0; i < retries; i += 1) {
    try {
      // 首次给足 55 秒（Render 唤醒约 50 秒）；后续重试用短超时，快速重试
      const timeout = i === 0 ? 55000 : 20000
      await rawRequest(serviceOrigin() + '/api/health', { timeout })
      markServiceReady()
      return true
    } catch (err) {
      lastError = err
      if (!isWakeupError(err)) throw err
      if (showTip && i === 0) {
        wx.showLoading({ title: '服务唤醒中', mask: true })
      }
      await delay(2000 + i * 1000)
    }
  }

  throw new Error((lastError && lastError.message) || '服务暂时无法连接，请稍后重试')
}

async function ensureServiceReady(options = {}) {
  // v8.10：最近已经成功请求过（说明服务在线），直接放行，不再多打一次 health
  if (serviceReadyAt && (Date.now() - serviceReadyAt) < SERVICE_READY_TTL) {
    return true
  }
  if (!warmupPromise) {
    warmupPromise = warmupService(options).finally(() => {
      warmupPromise = null
      try { wx.hideLoading() } catch (_) {}
    })
  }
  return warmupPromise
}

// v8.9：静默预热 —— 不弹 loading、不阻塞页面。
// APP 启动时调用，趁用户还在看首页的这几秒把服务唤醒，
// 等他真的点「签到」时服务通常已经就绪，体验上就没有「服务唤醒中」了。
function warmupInBackground() {
  if (warmupPromise) return warmupPromise
  warmupPromise = warmupService({ showTip: false, retries: 8 }).catch(() => {
    // 静默失败不打扰用户，等真正发请求时再走正常流程
  }).then(() => {
    warmupPromise = null
  })
  return warmupPromise
}

async function doRequest(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase()
  try {
    const data = await rawRequest(path, options)
    // v8.10：请求成功说明服务在线，之后 90 秒内不用再单独探测
    markServiceReady()
    if (method === 'GET') {
      if (options.cache !== false && isCacheable(path)) writeCache(path, data)
    } else {
      // v8.10：任何写操作成功后清空缓存
      //（打卡、选班、候补、评价之后必须马上看到新状态，不能读到旧缓存）
      clearCache()
    }
    return data
  } catch (err) {
    // v8.10.3：服务端偶发 5xx（并发冲突等）时静默重试一次。
    // 服务本身是活的，不需要重新预热，直接重发即可，
    // 这样即使后端再有类似抖动，用户也不会看到空页面。
    if (err && err.statusCode >= 500 && !options.noRetry) {
      await delay(300)
      return doRequest(path, Object.assign({}, options, { noRetry: true }))
    }
    // v8.10：失败说明服务可能已经睡了，清掉就绪标记，走预热唤醒流程
    serviceReadyAt = 0
    if (!options.noRetry && isWakeupError(err)) {
      await ensureServiceReady({ showTip: true, retries: 3 })
      return rawRequest(path, Object.assign({}, options, { noRetry: true }))
    }
    throw err
  }
}

// v8.10：GET 请求去重（同一个 path 的并发请求只发一次真实请求）
function fetchGet(path, options) {
  const key = path + '|' + JSON.stringify(options.data || {})
  if (inflight[key]) return inflight[key]
  const promise = doRequest(path, options).finally(() => {
    if (inflight[key] === promise) delete inflight[key]
  })
  inflight[key] = promise
  return promise
}

async function request(path, options = {}) {
  ensureCacheVersion()
  if (!options.skipWarmup) {
    await ensureServiceReady({ showTip: options.showWakeupTip !== false })
  }

  const method = (options.method || 'GET').toUpperCase()

  // 写操作：直接发，发完清缓存
  if (method !== 'GET') {
    return doRequest(path, options)
  }

  // v8.10：只读接口 —— 命中缓存就立刻返回旧数据渲染，后台悄悄刷新
  const cacheable = options.cache !== false && isCacheable(path)
  if (cacheable) {
    const cached = readCache(path)
    if (cached !== undefined) {
      fetchGet(path, options).catch(() => {})
      return cached
    }
  }

  return fetchGet(path, options)
}

function currentUser() {
  return wx.getStorageSync('memberUser') || null
}

// 管理员请求：自动带上 X-Admin-Token（登录时下发的 token）
// 注意：后端的 adminSessions 是内存 Map，服务重启后旧 token 会失效。
// 这里在收到 401 时自动用已保存的姓名密码重新登录换新 token，再重试一次。
async function adminRequest(path, options = {}) {
  const user = currentUser()
  let token = (user && user.adminToken) || wx.getStorageSync('adminToken') || ''
  const header = Object.assign({}, options.header || {})
  if (token) header['X-Admin-Token'] = token
  try {
    return await request(path, Object.assign({}, options, { header: header }))
  } catch (err) {
    if (err && err.statusCode === 401) {
      const fresh = await refreshAdminToken()
      if (fresh) {
        const retryHeader = Object.assign({}, options.header || {})
        retryHeader['X-Admin-Token'] = fresh
        return request(path, Object.assign({}, options, { header: retryHeader }))
      }
    }
    throw err
  }
}

// 重新登录换取新的管理员 token
async function refreshAdminToken() {
  const user = currentUser()
  if (!user || !user.name || !user.password) return ''
  try {
    const data = await request('/login', {
      method: 'POST',
      data: { name: user.name, password: user.password },
      skipWarmup: true
    })
    if (!data || !data.ok || !data.adminToken) return ''
    wx.setStorageSync('adminToken', data.adminToken)
    user.adminToken = data.adminToken
    wx.setStorageSync('memberUser', user)
    const app = appRef()
    if (app && app.globalData) app.globalData.user = user
    return data.adminToken
  } catch (_) {
    return ''
  }
}

function requireUser() {
  const user = currentUser()
  if (!user || !user.name) {
    wx.reLaunch({ url: '/pages/login/login' })
    return null
  }
  return user
}

function toast(title, icon = 'none') {
  wx.showToast({ title, icon, duration: 1800 })
}

function slotLabel(slotId) {
  const map = {
    am1: '8:00-10:00',
    am2: '10:00-12:00',
    pm1: '14:30-16:00',
    pm2: '16:00-17:30'
  }
  return map[slotId] || slotId || ''
}

function statusLabel(status) {
  const map = {
    pending: '待处理',
    approved: '已同意',
    rejected: '已拒绝',
    revoked: '已撤回'
  }
  return map[status] || status || ''
}

// v7.3：给某个具体班次打星（1-5）
async function rateShift(payload) {
  return request('/member/rate-shift', { method: 'POST', data: payload })
}

// v7.3：我给出的评价 + 各时段平均星级
async function getMyRatings(name) {
  return request('/member/my-ratings?name=' + encodeURIComponent(name))
}

// v7.5：清除（撤销）自己给出的某条评价，用于「重评」
async function deleteShiftRating(payload) {
  return request('/member/rate-shift/delete', { method: 'POST', data: payload })
}

// v7.6：申请补签退（忘记签退时用，规则与网页端一致）
async function suppCheckout(payload) {
  return request('/supp-checkout', { method: 'POST', data: payload })
}

// v7.6：工作补报（老师额外安排的工作时间，提交后由管理员审核）
async function reportOvertime(payload) {
  return request('/overtime', { method: 'POST', data: payload })
}

// v8.3：我的工时申报记录（明细查询）
async function getOvertimes(name) {
  return request('/overtime?name=' + encodeURIComponent(name))
}
function getLocation() {
  return new Promise((resolve, reject) => {
    wx.getLocation({
      type: 'gcj02',
      success: resolve,
      fail: () => reject(new Error('请允许定位后再打卡'))
    })
  })
}

module.exports = {
  request,
  adminRequest,
  warmupService,
  warmupInBackground,
  ensureServiceReady,
  clearCache,
  logError,
  getDiagLog,
  clearDiagLog,
  currentUser,
  requireUser,
  toast,
  slotLabel,
  statusLabel,
  getLocation,
  rateShift,
  getMyRatings,
  deleteShiftRating,
  suppCheckout,
  reportOvertime,
  getOvertimes
}
