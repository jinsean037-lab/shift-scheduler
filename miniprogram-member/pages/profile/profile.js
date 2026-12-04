const { request, requireUser, toast, clearCache, getDiagLog, clearDiagLog, adminRequest } = require('../../utils/api')
const tabbar = require('../../utils/tabbar')
const version = require('../../utils/version')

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
    email: '',
    isAdmin: false,
    isAdminMode: false,
    modeLabel: '个人信息维护',
    profile: {
      bankAccount: '',
      department: '岭南学院',
      studentId: '',
      dorm: '',
      phone: ''
    },
    saving: false,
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
  async loadProfile() {
    const user = requireUser()
    if (!user) return
    const isAdmin = tabbar.isAdmin()
    const isAdminMode = tabbar.getMode() === 'admin'
    this.setData({
      userName: user.name,
      isAdmin: isAdmin,
      isAdminMode: isAdminMode,
      modeLabel: isAdminMode ? '管理员端 · 个人信息维护' : '个人信息维护'
    })
    try {
      const [profileData, emailData] = await Promise.all([
        request('/member/profile?name=' + encodeURIComponent(user.name)),
        request('/member/email?name=' + encodeURIComponent(user.name))
      ])
      this.setData({
        profile: Object.assign({}, this.data.profile, profileData.profile || {}),
        email: emailData.email || ''
      })
    } catch (e) {
      toast(e.message || '加载失败')
    }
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
  onEmailInput(e) {
    this.setData({ email: e.detail.value })
  },
  onProfileInput(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ ['profile.' + key]: e.detail.value })
  },
  async saveProfile() {
    const user = requireUser()
    if (!user) return
    this.setData({ saving: true })
    try {
      const [profileResult, emailResult] = await Promise.all([
        request('/member/profile', {
          method: 'PUT',
          data: { name: user.name, profile: this.data.profile }
        }),
        request('/member/email', {
          method: 'PUT',
          data: { name: user.name, email: this.data.email }
        })
      ])
      const ok = profileResult.ok && emailResult.ok
      toast(ok ? '已保存' : '保存失败', ok ? 'success' : 'none')
      if (ok) {
        const p = this.data.profile || {}
        const missing = []
        if (!String(p.bankAccount || '').trim()) missing.push('银行账号')
        if (!String(p.studentId || '').trim()) missing.push('学号')
        if (!String(p.phone || '').trim()) missing.push('联系电话')
        if (missing.length) {
          setTimeout(() => toast('还缺：' + missing.join('、'), 1800))
        } else {
          setTimeout(() => toast('信息已完善，可回「申报」页提交工时', 'none'), 1800)
        }
      }
    } catch (e) {
      toast(e.message || '保存失败')
    } finally {
      this.setData({ saving: false })
    }
  },
  goSubscribe() {
    wx.navigateTo({ url: '/pages/subscribe/subscribe' })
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
