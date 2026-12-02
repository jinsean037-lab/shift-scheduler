const { request, toast, clearCache } = require('../../utils/api')
const tabbar = require('../../utils/tabbar')

Page({
  data: {
    name: '',
    password: '',
    loading: false
  },
  onLoad() {
    const user = wx.getStorageSync('memberUser')
    if (user && user.name) {
      wx.reLaunch({ url: tabbar.homeRoute(tabbar.getMode()) })
    }
  },
  onNameInput(e) {
    this.setData({ name: e.detail.value })
  },
  onPasswordInput(e) {
    this.setData({ password: e.detail.value })
  },
  async login() {
    const name = this.data.name.trim()
    const password = this.data.password.trim()
    if (!name || !password) return toast('请输入姓名和密码')
    this.setData({ loading: true })
    try {
      const data = await request('/login', {
        method: 'POST',
        data: { name, password }
      })
      if (!data.ok) return toast(data.msg || '登录失败')
      // v8.8：后端会下发 isAdmin 与 adminToken（管理员名单内的成员才有）
      const isAdmin = !!(data.isAdmin || data.memberAdmin)
      const user = {
        name: data.name || name,
        role: isAdmin ? 'admin' : 'member',
        isAdmin: isAdmin,
        adminToken: data.adminToken || '',
        password: password
      }
      wx.setStorageSync('memberUser', user)
      // v8.10：换了人身份，把上一个人的缓存清掉（缓存键里带姓名，但保险起见）
      clearCache()
      if (isAdmin && data.adminToken) wx.setStorageSync('adminToken', data.adminToken)
      const app = getApp()
      app.globalData.user = user
      app.globalData.isAdmin = isAdmin
      // 默认进入助理端（管理员可在「我的」页切换）
      tabbar.setMode('assistant')
      this.bindWechat(user.name)
      wx.reLaunch({ url: '/pages/index/index' })
    } catch (e) {
      toast(e.message || '网络错误')
    } finally {
      this.setData({ loading: false })
    }
  },
  bindWechat(name) {
    wx.login({
      success: async (loginRes) => {
        if (!loginRes.code) return
        try {
          await request('/member/wechat-bind', {
            method: 'POST',
            data: { name, code: loginRes.code }
          })
        } catch (_) {}
      }
    })
  }
})
