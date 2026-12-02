const { warmupInBackground } = require('./utils/api')

App({
  globalData: {
    apiBase: 'https://shift-scheduler-93l6.onrender.com/api',
    user: null,
    // v8.8：模式与功能开关（驱动自定义 tabBar）
    appMode: 'assistant',        // assistant 助理端 | admin 管理员端
    isAdmin: false,              // 当前登录成员是否在管理员名单里
    selectOpen: false,           // 选班是否开放
    claimOpen: false,            // 工时申报是否开放
    subscribeTemplateIds: {
      shiftSwap: 'sUpPazzV67bnvZAaeHMOYznai9GOZ_TRLL2dJYrfBuM',
      shiftSubstitute: '6hP43mHFnHj9yHLgClg8YMlDFW31YqTtBxYf7CUxkW8',
      missedCheckout: 'tAPP0R-7ZnsS5NshiCLGfKEgpN6YXlguQBI494uo7_w',
      missedCheckin: 'Fq6xyq1ox9iIs8xo8LCbql9Ek-2wC_sZryVOrY3XWaI'
    }
  },
  onLaunch() {
    const user = wx.getStorageSync('memberUser')
    if (user && user.name) {
      this.globalData.user = user
      this.globalData.isAdmin = !!(user.role === 'admin' || user.isAdmin)
      this.globalData.appMode = wx.getStorageSync('appMode') === 'admin' && this.globalData.isAdmin ? 'admin' : 'assistant'
    }
    // v8.9：静默预热服务（Render 免费实例 15 分钟休眠会被唤醒）
    // 趁用户还在看首页的这几秒把服务叫醒，等他点「签到」时通常已经就绪
    warmupInBackground()
  }
})
