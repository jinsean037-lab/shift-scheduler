// v8.8 导航与模式状态管理
// 说明：微信原生 tabBar.list 最多 5 项，且 list 内的页面才能被 switchTab。
// 本项目助理端最多 6 项（打卡/班次/选班/申报/换代班/我的）、管理员端 6 项，
// 因此放弃原生 tabBar，改用自研 components/nav-bar 组件 + wx.reLaunch 切换。
const { request } = require('./api')

// v8.10.2：同样不能在模块顶层调用 getApp()
// （app.js 若在顶层 require 本模块，App() 还没注册，getApp() 返回 undefined）
function appRef() {
  try {
    return getApp() || null
  } catch (e) {
    return null
  }
}

const TTL = 60 * 1000
let cache = { ts: 0, selectOpen: false, claimOpen: false }

// 导航项定义（need 对应 globalData 上的开关字段）
const NAV = {
  assistant: [
    { route: 'pages/index/index', text: '打卡', icon: '📍' },
    { route: 'pages/shifts/shifts', text: '班次', icon: '🗓' },
    { route: 'pages/select/select', text: '选班', icon: '✋', need: 'selectOpen' },
    { route: 'pages/overtime/overtime', text: '申报', icon: '📝', need: 'claimOpen' },
    { route: 'pages/exchange/exchange', text: '换代班', icon: '🔄' },
    { route: 'pages/profile/profile', text: '我的', icon: '👤' }
  ],
  admin: [
    { route: 'pages/admin/stats/stats', text: '统计', icon: '📊' },
    { route: 'pages/admin/holiday/holiday', text: '调休', icon: '🗓' },
    { route: 'pages/admin/claim/claim', text: '申报设置', icon: '📝' },
    { route: 'pages/admin/schedule/schedule', text: '排班', icon: '🧩' },
    { route: 'pages/admin/review/review', text: '审核', icon: '✅' },
    { route: 'pages/profile/profile', text: '我的', icon: '👤' }
  ]
}

function currentUser() {
  const app = appRef()
  return (app && app.globalData && app.globalData.user) || wx.getStorageSync('memberUser') || null
}

function isAdmin() {
  const u = currentUser()
  if (!u) return false
  const app = appRef()
  if (app && app.globalData && app.globalData.isAdmin) return true
  return u.role === 'admin' || !!u.isAdmin
}

function getMode() {
  if (!isAdmin()) return 'assistant'
  const app = appRef()
  if (app && app.globalData && app.globalData.appMode === 'admin') return 'admin'
  return 'assistant'
}

// 当前模式下应该显示的导航项
function getNavItems() {
  const app = appRef()
  const g = (app && app.globalData) || {}
  const mode = g.appMode === 'admin' && g.isAdmin ? 'admin' : 'assistant'
  const all = NAV[mode] || NAV.assistant
  const list = []
  for (let i = 0; i < all.length; i++) {
    const it = all[i]
    if (!it.need || g[it.need]) {
      list.push({ route: it.route, text: it.text, icon: it.icon })
    }
  }
  return list
}

// 同步功能开关（选班是否开放 / 工时申报是否开放）
function syncState(force) {
  const u = currentUser()
  if (!u || !u.name) return Promise.resolve()
  const now = Date.now()
  if (!force && now - cache.ts < TTL) {
    applyCache()
    return Promise.resolve()
  }
  return Promise.all([
    // v8.10.9：cache:false —— select-status 必须实时，
    // 否则会读到 30 秒前的旧状态（管理员刚开启新一轮，成员端却还显示「已确认生效」）。
    request('/member/select-status?name=' + encodeURIComponent(u.name), { cache: false }),
    request('/worktime-claim/status')
  ]).then(function (res) {
    const sel = res[0] || {}
    const claim = res[1] || {}
    const wtc = claim.workTimeClaim || {}
    cache = {
      ts: now,
      selectOpen: !!(sel.ok && sel.selectOpen),
      claimOpen: !!(wtc.isOpen && wtc.year && wtc.month)
    }
    applyCache()
  }).catch(function () {
    // 网络失败时保留上一次的状态，不清空
    applyCache()
  })
}

function applyCache() {
  const app = appRef()
  if (!app || !app.globalData) return
  app.globalData.selectOpen = cache.selectOpen
  app.globalData.claimOpen = cache.claimOpen
  app.globalData.isAdmin = isAdmin()
}

// 立即把最新的开关状态应用到 globalData（导航栏重绘时用）
// v8.10.9：管理员开启新一轮排班后，成员端切回前台时要能立刻看到「选班」入口，
// 所以除了 60 秒 TTL 缓存之外，还要在页面显示时主动拉一次最新的。
function refreshNow() {
  return syncState(true).then(function () {
    return getNavItems()
  })
}

// 切换身份（助理端 <-> 管理员端）
function setMode(mode) {
  const m = mode === 'admin' && isAdmin() ? 'admin' : 'assistant'
  const app = appRef()
  if (app && app.globalData) app.globalData.appMode = m
  wx.setStorageSync('appMode', m)
  return m
}

// 切换身份后要跳转的落地页
function homeRoute(mode) {
  return mode === 'admin' ? '/pages/admin/stats/stats' : '/pages/index/index'
}

module.exports = {
  NAV,
  syncState,
  refreshNow,
  getNavItems,
  setMode,
  getMode,
  isAdmin,
  currentUser,
  homeRoute
}
