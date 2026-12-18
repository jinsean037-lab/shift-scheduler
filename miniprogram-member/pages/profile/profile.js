// v8.10.9 「我的」页改成入口页：
//   - 个人信息（邮箱/院系/学号/电话/宿舍/银行卡）→ pages/info/info
//   - 订阅提醒 → pages/subscribe/subscribe
//   - 密码与安全 → pages/password/password
// 原因：这些表单太长，占满一屏，真正要点的入口反而找不到。
const { requireUser, toast, clearCache, getDiagLog, clearDiagLog, adminRequest } = require('../../utils/api')
const tabbar = require('../../utils/tabbar')
const version = require('../../utils/version')
const { copyKsBoardLink } = require('../../utils/ks')

// v8.10.6：把 ISO(UTC) 时间转成北京时间显示
// 之前直接 slice 截字符串，显示的是 UTC 时间（比北京时间少 8 小时），看着很费解。
function beijingTime(iso) {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (isNaN(t)) return String(iso).slice(0, 16).replace('T', ' ')
  const d = new Date(t + 8 * 3600 * 1000)
  const p = function (n) { return (n < 10 ? '0' : '') + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
}

// v8.10.6：把微信的英文报错翻成人话
function friendlyMsg(msg) {
  const m = String(msg || '')
  if (/user refuse to accept the msg/i.test(m)) return '订阅授权已用尽，需重新授权'
  if (/template id is empty|not exist/i.test(m)) return '提醒模板未配置'
  if (/access_token|invalid appid|invalid appsecret/i.test(m)) return '微信凭证获取失败'
  if (/未绑定微信 openid/.test(m)) return '未绑定微信'
  if (/未开启/.test(m)) return '未开启该提醒'
  return m.slice(0, 60)
}

Page({
  data: {
    userName: '',
    isAdmin: false,
    isAdminMode: false,
    modeLabel: '个人信息维护',
    // v8.10.9：顶部身份切换按钮的文案放 JS 里算，WXML 不写嵌套三元
    modeBtnText: '成员',
    // v8.10.1：诊断信息（默认隐藏，见 toggleDiag）
    version: version.VERSION,
    build: version.BUILD_TIME,
    git: version.GIT,
    diagVisible: false,
    diagLog: [],
    // v8.10.5 微信提醒诊断（仅管理员端可见）
    wxDiag: null,
    wxDiagBusy: false
  },
  onShow() {
    this.loadProfile()
    this.loadDiag()
    this.loadWxDiag()
  },
  // v8.10.5：拉取微信提醒诊断信息（配置 / 今日排班 / 订阅状态 / 发送日志）
  loadWxDiag() {
    if (tabbar.getMode() !== 'admin') {
      this.setData({ wxDiag: null })
      return Promise.resolve()
    }
    return adminRequest('/admin/wechat-reminder-status')
      .then(function (res) {
        if (res && res.ok) {
          const logs = (res.logs || []).slice(0, 12).map(function (l) {
            return {
              key: (l.key || '') + (l.createdAt || ''),
              time: beijingTime(l.createdAt),
              name: l.name || '',
              type: l.type === 'missedCheckout' ? '签退提醒' : (l.type === 'missedCheckin' ? '签到提醒' : (l.type || '')),
              ok: !!l.ok,
              msg: l.ok ? '已发送' : friendlyMsg(l.msg)
            }
          })
          const subs = res.subscriptions || {}
          const subList = Object.keys(subs).map(function (n) {
            const s = subs[n] || {}
            const q = s.quotaExhausted || {}
            return {
              name: n,
              bound: !!s.bound,
              boundAt: s.boundAt || '',
              quotaOut: !!(q.missedCheckin || q.missedCheckout)
            }
          })
          this.setData({
            wxDiag: {
              date: res.date || '',
              weekday: res.weekday || '',
              inPeriod: !!res.inPeriod,
              period: (res.period && res.period.start) ? (String(res.period.start).slice(0, 10) + ' ~ ' + String(res.period.end || '').slice(0, 10)) : '未设置',
              appid: !!(res.config && res.config.appid),
              secret: !!(res.config && res.config.secret),
              tplCheckin: !!(res.config && res.config.templates && res.config.templates.missedCheckin),
              tplCheckout: !!(res.config && res.config.templates && res.config.templates.missedCheckout),
              today: res.today || [],
              subs: subList,
              logs: logs
            }
          })
        }
      }.bind(this))
      .catch(function () {
        this.setData({ wxDiag: null })
      }.bind(this))
  },
  // v8.10.5：给自己发一条测试消息，验证微信链路
  sendTestReminder() {
    const user = requireUser()
    if (!user) return
    this.setData({ wxDiagBusy: true })
    adminRequest('/admin/wechat-reminder-test', {
      method: 'POST',
      data: { name: user.name, templateKey: 'missedCheckin' }
    }).then(function (r) {
      toast((r && r.msg) || '已发送', (r && r.ok) ? 'success' : 'none')
      return this.loadWxDiag()
    }.bind(this)).catch(function (e) {
      toast((e && e.message) || '发送失败')
    }.bind(this)).then(function () {
      this.setData({ wxDiagBusy: false })
    }.bind(this))
  },
  // v8.10.5：重发今天的签到提醒
  resendReminder() {
    const user = requireUser()
    if (!user) return
    wx.showModal({
      title: '重发今日提醒',
      content: '清除今天的提醒去重记录并立即重新检查一次，确定吗？',
      confirmText: '重发',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        this.setData({ wxDiagBusy: true })
        adminRequest('/admin/wechat-reminder-resend', {
          method: 'POST',
          data: { name: user.name }
        }).then(function (r) {
          toast((r && r.msg) || '已重发', 'success')
          return this.loadWxDiag()
        }.bind(this)).catch(function (e) {
          toast((e && e.message) || '操作失败')
        }.bind(this)).then(function () {
          this.setData({ wxDiagBusy: false })
        }.bind(this))
      }.bind(this)
    })
  },
  // v8.10.3：诊断面板默认对所有人隐藏。
  // 打开方式（二选一）：
  //   ① 长按顶部自己的姓名 1.5 秒
  //   ② 管理员切换到管理员端后自动可见
  // 这样普通成员不会看到接口路径、错误详情这类内部信息。
  toggleDiag() {
    const next = !this.data.diagVisible
    wx.setStorageSync('showDiag', next)
    this.setData({ diagVisible: next })
    toast(next ? '已打开诊断面板' : '已关闭诊断面板')
  },
  // v8.10.1：加载最近请求日志（排查问题时截这块就行）
  loadDiag() {
    let visible = false
    try {
      if (wx.getStorageSync('showDiag') === true) visible = true
    } catch (e) {}
    // 管理员端自动可见
    if (!visible && tabbar.getMode() === 'admin') visible = true
    this.setData({ diagVisible: visible, diagLog: visible ? getDiagLog() : [] })
  },
  clearLog() {
    clearDiagLog()
    this.setData({ diagLog: [] })
    toast('已清空诊断日志')
  },
  loadProfile() {
    const user = requireUser()
    if (!user) return
    const isAdmin = tabbar.isAdmin()
    const isAdminMode = tabbar.getMode() === 'admin'
    this.setData({
      userName: user.name,
      isAdmin: isAdmin,
      isAdminMode: isAdminMode,
      modeLabel: isAdminMode ? '管理员端' : '助理端',
      modeBtnText: isAdmin ? (isAdminMode ? '返回助理端' : '切换管理员端') : '成员'
    })
  },
  // v8.8：切换助理端 / 管理员端（仅管理员可见入口）
  toggleMode() {
    if (!this.data.isAdmin) return
    const next = this.data.isAdminMode ? 'assistant' : 'admin'
    tabbar.setMode(next)
    toast(next === 'admin' ? '已切换到管理员端' : '已返回助理端')
    setTimeout(() => {
      wx.reLaunch({ url: tabbar.homeRoute(next) })
    }, 400)
  },
  // v8.10.9：三个二级页入口
  goInfo() {
    wx.navigateTo({ url: '/pages/info/info' })
  },
  goSubscribe() {
    wx.navigateTo({ url: '/pages/subscribe/subscribe' })
  },
  goPassword() {
    wx.navigateTo({ url: '/pages/password/password' })
  },
  // v8.11.2：课室占用 —— 主入口改成「教务系统看板链接」
  // 小程序不能直接打开外部网页（web-view 业务域名要 ICP 备案），
  // 所以点一下先复制链接，同学粘贴到浏览器/微信里打开即可（需在校园网环境）。
  openKsBoard() {
    wx.showModal({
      title: '教务系统课室看板',
      content: '课室占用看板在学院教务系统上，只在校内网可访问。小程序不能直接打开外部网页，已为你复制链接，粘贴到浏览器即可查看。',
      confirmText: '复制链接',
      cancelText: '系统内查看',
      success: (res) => {
        if (res.confirm) {
          copyKsBoardLink()
        } else if (res.cancel) {
          wx.navigateTo({ url: '/pages/rooms/rooms' })
        }
      }
    })
  },
  // v8.11：课室占用查询（助理端）—— 系统内查看（备用，需要校园网采集器）
  goRooms() {
    wx.navigateTo({ url: '/pages/rooms/rooms' })
  },
  // v8.10.9：管理员端专属入口 —— 成员密码管理（处理重置申请 / 手动重置）
  goAdminPassword() {
    if (!this.data.isAdminMode) return
    wx.navigateTo({ url: '/pages/admin/password/password' })
  },
  logout() {
    wx.removeStorageSync('memberUser')
    wx.removeStorageSync('adminToken')
    wx.removeStorageSync('appMode')
    // v8.10：登出后清掉缓存，避免下一个人看到上一个人的数据
    clearCache()
    const app = getApp()
    app.globalData.user = null
    app.globalData.isAdmin = false
    app.globalData.appMode = 'assistant'
    wx.reLaunch({ url: '/pages/login/login' })
  }
})
