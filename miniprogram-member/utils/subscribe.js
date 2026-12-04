// v8.10.8：微信订阅消息「总是保持以上选择」状态
//
// ── 为什么需要它 ──────────────────────────────────────────────
// 微信一次性订阅 = 一次授权换一条消息额度，发完就归零（errcode 43101）。
// 但用户在授权弹窗左下角勾了「总是保持以上选择，不再询问」之后：
//   · 以后再调 wx.requestSubscribeMessage 不再弹窗，默认沿用上次的「允许」
//   · 每调一次，就自动 +1 条额度
// 效果上等于「一次勾选，长期可用」——这是不用长期订阅模板也能一劳永逸的办法。
//
// wx.getSetting({ withSubscriptions: true }) 能读出哪些模板被勾了「总是保持」：
//   res.subscriptionsSetting.itemSettings[模板ID] = 'accept' | 'reject' | 'ban'
// 注意：只返回勾选过「总是保持」的模板，没勾过的根本不在里面。
//
// ── 三种状态分别怎么处理 ──────────────────────────────────────
//   accept  → 已勾且允许：调用 requestSubscribeMessage 不弹面板，可以静默补额度
//   reject  → 已勾但拒绝：面板永远不再出现，只能引导用户去微信设置页改
//   缺失     → 从没勾过：调用会弹系统面板打断用户，所以不能静默调
//
// ── 额度怎么补 ────────────────────────────────────────────────
// wx.requestSubscribeMessage 必须在「用户手势的同步调用栈」里调用，
// 所以补额度只能挂在打卡按钮 / 授权按钮的 tap 上（不能放后台定时器）。
// 打卡页的映射：
//   签到 tap → 补 missedCheckin 额度（刚被「记得签到」提醒消耗掉的那条）
//   签退 tap → 补 missedCheckout 额度（刚被「记得签退」提醒消耗掉的那条）
// 1:1 刚好平衡，不需要额外计数。

const CACHE_KEY = 'wechatAlwaysState'

let memoryCache = null

function appRef() {
  try { return getApp() || null } catch (e) { return null }
}

function templateIds() {
  const app = appRef()
  return (app && app.globalData && app.globalData.subscribeTemplateIds) || {}
}

// 把 itemSettings（按模板ID）换算成按业务key（missedCheckin 等）
function computeByKey(itemSettings) {
  const ids = templateIds()
  const byKey = {}
  Object.keys(ids).forEach(function (key) {
    const tid = ids[key]
    if (!tid) return
    const st = itemSettings[tid]
    if (st) byKey[key] = st
  })
  return byKey
}

function readCache() {
  if (memoryCache) return memoryCache
  try {
    const raw = wx.getStorageSync(CACHE_KEY)
    if (raw && raw.itemSettings) memoryCache = raw
  } catch (e) { /* ignore */ }
  if (!memoryCache) memoryCache = { itemSettings: {}, byKey: {} }
  return memoryCache
}

// 重新读取微信的订阅设置（异步，只在非手势场景调用）
function refreshAlwaysState() {
  return new Promise(function (resolve) {
    // 老基础库 / 部分环境没有 getSetting —— 当作「没勾过总是保持」处理
    if (typeof wx.getSetting !== 'function') {
      resolve(readCache())
      return
    }
    wx.getSetting({
      withSubscriptions: true,
      success(res) {
        const ss = (res && res.subscriptionsSetting) || {}
        const itemSettings = ss.itemSettings || {}
        memoryCache = { itemSettings: itemSettings, byKey: computeByKey(itemSettings) }
        try { wx.setStorageSync(CACHE_KEY, memoryCache) } catch (e) { /* ignore */ }
        resolve(memoryCache)
      },
      fail() {
        // 读不到就沿用旧缓存 —— 顶多少补一次额度，不会出错
        resolve(readCache())
      }
    })
  })
}

// 某个提醒项的「总是保持」状态：'accept' | 'reject' | 'ban' | ''
function getAlwaysStatus(key) {
  const cache = readCache()
  return (cache.byKey && cache.byKey[key]) || ''
}

// 是否可以静默补额度（已勾「总是保持」且允许）
function isAlwaysAllowed(key) {
  return getAlwaysStatus(key) === 'accept'
}

// 静默补额度。
// ⚠️ 必须由用户手势的同步调用栈直接调用（中间不能有 await / setTimeout），
//    否则微信报「can only be invoked by user tap action」。
// 只对「已勾总是保持且允许」的模板补 —— 其余模板调用会弹系统面板打断用户。
// onDone(acceptedKeys, res)：回调里拿到哪些 key 成功补到了额度
function requestTopUp(keys, onDone) {
  const cache = readCache()
  const ids = templateIds()
  const list = []
  const keyByTid = {}
  ;(keys || []).forEach(function (key) {
    const tid = ids[key]
    if (!tid) return
    if (cache.byKey && cache.byKey[key] === 'accept') {
      list.push(tid)
      keyByTid[tid] = key
    }
  })
  if (!list.length) return null
  wx.requestSubscribeMessage({
    tmplIds: list,
    success(res) {
      const accepted = []
      Object.keys(keyByTid).forEach(function (tid) {
        if (res[tid] === 'accept') accepted.push(keyByTid[tid])
      })
      if (onDone) onDone(accepted, res)
    },
    fail() {
      if (onDone) onDone([], null)
    }
  })
  return list
}

// 授权结果同步进缓存（用户刚在弹窗里勾了「总是保持」时用得上）
function applySubscribeResult(res) {
  const cache = readCache()
  const itemSettings = Object.assign({}, cache.itemSettings || {})
  Object.keys(res || {}).forEach(function (tid) {
    if (tid === 'errMsg') return
    itemSettings[tid] = res[tid]
  })
  memoryCache = { itemSettings: itemSettings, byKey: computeByKey(itemSettings) }
  try { wx.setStorageSync(CACHE_KEY, memoryCache) } catch (e) { /* ignore */ }
  return memoryCache
}

module.exports = {
  refreshAlwaysState,
  getAlwaysStatus,
  isAlwaysAllowed,
  requestTopUp,
  applySubscribeResult
}
