const { request, requireUser, toast, clearCache, getDiagLog, clearDiagLog } = require('../../utils/api')
const tabbar = require('../../utils/tabbar')
const version = require('../../utils/version')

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
    // v8.10.1：诊断信息
    version: version.VERSION,
    build: version.BUILD_TIME,
    git: version.GIT,
    diagLog: []
  },
  onShow() {
    this.loadProfile()
    this.loadDiag()
  },
  // v8.10.1：加载最近请求日志（排查问题时截这张卡就行）
  loadDiag() {
    this.setData({ diagLog: getDiagLog() })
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
