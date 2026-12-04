const { request, requireUser, toast } = require('../../utils/api')
const subscribe = require('../../utils/subscribe')

// v8.10.8：提醒项的展示名
// 注意：WXML 的表达式不支持嵌套三元运算，文案必须在 JS 里拼好再 setData。
const ALWAYS_NAMES = {
  missedCheckin: '签到提醒',
  missedCheckout: '签退提醒',
  shiftSwap: '换班申请提醒',
  shiftSubstitute: '替班通知'
}

// 把 { key: 'accept' } 转成展示列表
function buildAlwaysList(state) {
  const list = []
  Object.keys(state || {}).forEach(function (key) {
    const ok = state[key] === 'accept'
    list.push({
      key: key,
      name: ALWAYS_NAMES[key] || key,
      ok: ok,
      text: ok ? '已保持 · 自动补额度' : '已被拒绝'
    })
  })
  return list
}

Page({
  data: {
    settings: {
      missedCheckin: true,
      missedCheckout: true,
      shiftSwap: true,
      shiftSubstitute: true
    },
    saving: false,
    requestingKey: '',
    subscribeResult: {},
    // v8.10.8：微信「总是保持」状态
    alwaysState: {},          // { missedCheckin: 'accept' | 'reject' | 'ban' }
    alwaysList: [],           // 展示用列表（文案在 JS 里拼好，WXML 不做复杂表达式）
    alwaysHint: ''            // 页面顶部的一句话说明
  },
  onLoad() {
    this.loadSettings()
    this.loadAlwaysState()
  },
  onShow() {
    // 从微信设置页返回时状态可能变了，回来刷新一下
    this.loadAlwaysState()
  },
  async loadSettings() {
    const user = requireUser()
    if (!user) return
    try {
      const data = await request('/member/wechat-subscription?name=' + encodeURIComponent(user.name))
      this.setData({ settings: Object.assign({}, this.data.settings, data.settings || {}) })
    } catch (e) {
      toast(e.message || '加载失败')
    }
  },
  // v8.10.8：读「总是保持」状态并生成说明文案
  async loadAlwaysState() {
    const cache = await subscribe.refreshAlwaysState()
    const byKey = (cache && cache.byKey) || {}
    const state = {}
    Object.keys(byKey).forEach(function (key) { state[key] = byKey[key] })
    const acceptKeys = Object.keys(state).filter(function (k) { return state[k] === 'accept' })
    const rejectKeys = Object.keys(state).filter(function (k) { return state[k] === 'reject' || state[k] === 'ban' })
    let hint = ''
    if (acceptKeys.length) {
      hint = '已开启「总是保持以上选择」：之后每次打卡系统会自动补上提醒额度，到点照样能收到通知，也不会再弹窗。'
    } else if (rejectKeys.length) {
      hint = '你之前在微信里拒绝过这类消息，授权面板不会再弹出。请到「微信 → 我 → 设置 → 通知管理 → 订阅消息」里重新打开。'
    } else {
      hint = '微信一次性订阅的额度用一次少一次。授权时勾选左下角「总是保持以上选择，不再询问」，之后每次打卡会自动补额度，提醒就能长期送达。'
    }
    this.setData({
      alwaysState: state,
      alwaysList: buildAlwaysList(state),
      alwaysHint: hint
    })
  },
  onSwitch(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ ['settings.' + key]: e.detail.value })
  },
  async requestOneSubscribe(e) {
    const key = e.currentTarget.dataset.key
    await this.requestSubscribeByKey(key)
  },
  async requestSubscribeByKey(key) {
    // v8.10.2：getApp() 可能返回 undefined（App 还没注册完），加保护
    const app = (function () { try { return getApp() || null } catch (e) { return null } })()
    const allIds = (app && app.globalData && app.globalData.subscribeTemplateIds) || {}
    const templateId = allIds[key]
    if (!templateId) {
      toast('模板 ID 尚未配置')
      return
    }
    this.setData({ requestingKey: key })
    try {
      const result = await new Promise((resolve, reject) => {
        wx.requestSubscribeMessage({
          tmplIds: [templateId],
          success: resolve,
          fail: reject
        })
      })
      this.setData({
        subscribeResult: Object.assign({}, this.data.subscribeResult, result)
      })
      // v8.10.8：记录授权结果，用户可能刚勾了「总是保持」
      subscribe.applySubscribeResult(result)
      await this.save()
      const r = result[templateId]
      if (r === 'accept') {
        wx.showModal({
          title: '订阅成功',
          content: '建议在微信弹窗左下角勾选「总是保持以上选择，不再询问」。\n勾选后每次打卡系统会自动补上提醒额度，到点照样能收到通知，也不会再弹窗打扰你。',
          confirmText: '知道了',
          showCancel: false
        })
      } else if (r === 'ban') {
        wx.showModal({
          title: '订阅已被关闭',
          content: '请到「微信 → 我 → 设置 → 通知管理 → 订阅消息」里重新打开这项通知。',
          showCancel: false
        })
      } else {
        wx.showModal({
          title: '未同意本次订阅',
          content: '这次不会推送提醒。你也可以勾选左下角「总是保持以上选择，不再询问」，之后系统就能长期自动补额度。',
          showCancel: false
        })
      }
      this.loadAlwaysState()
    } catch (e) {
      const msg = e && (e.errMsg || e.message)
      wx.showModal({
        title: '授权未完成',
        content: msg || '微信未返回具体原因，请稍后重试',
        showCancel: false
      })
    } finally {
      this.setData({ requestingKey: '' })
    }
  },
  // v8.10.8：打开微信的订阅消息设置页（用户拒绝过时用得上）
  openWechatSetting() {
    wx.openSetting({
      success() {
        toast('设置页已打开，改完记得回来刷新一下')
      },
      fail() {
        toast('无法打开设置页，请手动到「微信 → 我 → 设置 → 通知管理」修改')
      }
    })
  },
  async save() {
    const user = requireUser()
    if (!user) return
    this.setData({ saving: true })
    try {
      const data = await request('/member/wechat-subscription', {
        method: 'PUT',
        data: {
          name: user.name,
          settings: Object.assign({}, this.data.settings, { subscribeResult: this.data.subscribeResult })
        }
      })
      if (!this.data.requestingKey) toast(data.ok ? '已保存' : '保存失败', data.ok ? 'success' : 'none')
    } catch (e) {
      toast(e.message || '保存失败')
    } finally {
      this.setData({ saving: false })
    }
  }
})
