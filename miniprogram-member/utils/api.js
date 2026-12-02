const app = getApp()
let warmupPromise = null

function baseUrl() {
  return (app.globalData && app.globalData.apiBase) || 'https://shift-scheduler-93l6.onrender.com/api'
}

function serviceOrigin() {
  return baseUrl().replace(/\/api\/?$/, '')
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function rawRequest(path, options = {}) {
  const url = /^https?:\/\//.test(path) ? path : baseUrl() + path
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: options.method || 'GET',
      data: options.data || {},
      header: Object.assign({ 'Content-Type': 'application/json' }, options.header || {}),
      timeout: options.timeout || 20000,
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data || {})
        else {
          const err = new Error((res.data && (res.data.msg || res.data.error)) || '请求失败')
          err.statusCode = res.statusCode
          reject(err)
        }
      },
      fail(err) {
        const e = new Error(err.errMsg || '网络错误')
        e.isNetworkError = true
        reject(e)
      }
    })
  })
}

function isWakeupError(err) {
  const msg = (err && err.message) || ''
  return err && (err.isNetworkError || err.statusCode === 404 || /timeout|超时|fail|ERR_NAME_NOT_RESOLVED|socket|TLS/i.test(msg))
}

async function warmupService(options = {}) {
  const retries = options.retries || 6
  const showTip = options.showTip !== false
  let lastError = null

  for (let i = 0; i < retries; i += 1) {
    try {
      await rawRequest(serviceOrigin() + '/', { timeout: i === 0 ? 15000 : 25000 })
      return true
    } catch (err) {
      lastError = err
      if (!isWakeupError(err)) throw err
      if (showTip && i === 0) {
        wx.showLoading({ title: '服务唤醒中', mask: true })
      }
      await delay(2500 + i * 1500)
    }
  }

  throw new Error((lastError && lastError.message) || '服务暂时无法连接，请稍后重试')
}

async function ensureServiceReady(options = {}) {
  if (!warmupPromise) {
    warmupPromise = warmupService(options).finally(() => {
      warmupPromise = null
      try { wx.hideLoading() } catch (_) {}
    })
  }
  return warmupPromise
}

async function request(path, options = {}) {
  if (!options.skipWarmup) {
    await ensureServiceReady({ showTip: options.showWakeupTip !== false })
  }

  try {
    return await rawRequest(path, options)
  } catch (err) {
    if (!options.noRetry && isWakeupError(err)) {
      await ensureServiceReady({ showTip: true, retries: 3 })
      return rawRequest(path, Object.assign({}, options, { noRetry: true }))
    }
    throw err
  }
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
    const app = getApp()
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
  ensureServiceReady,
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
