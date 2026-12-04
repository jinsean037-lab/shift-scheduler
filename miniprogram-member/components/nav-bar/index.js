// v8.8 自研底部导航栏组件
// 为什么要自己写：微信原生 tabBar.list 最多 5 项，而本项目助理端最多 6 项、
// 管理员端 6 项，原生方案无法同时承载「动态增删」和「身份切换」。
// 实现方式：每个页面底部放一个 <nav-bar />，点击用 wx.reLaunch 切换（栈始终只有 1 层）。
const tabbar = require('../../utils/tabbar')

Component({
  data: {
    list: [],
    selected: -1
  },
  lifetimes: {
    attached() {
      this.refresh()
    }
  },
  pageLifetimes: {
    show() {
      // 页面重新显示时同步开关（选班/申报是否开放）并重绘
      // v8.10.9：这里改用 refreshNow()（强制拉最新），
      // 否则会读到 60 秒 TTL 里的旧状态，管理员刚开启新一轮选班时成员端看不到入口。
      tabbar.refreshNow().then(() => {
        this.refresh()
      })
    }
  },
  methods: {
    refresh() {
      const list = tabbar.getNavItems()
      const pages = getCurrentPages()
      const cur = pages.length ? pages[pages.length - 1].route : ''
      let selected = -1
      for (let i = 0; i < list.length; i++) {
        if (list[i].route === cur) {
          selected = i
          break
        }
      }
      this.setData({ list: list, selected: selected })
    },
    onTap(e) {
      const route = e.currentTarget.dataset.route
      if (!route) return
      const pages = getCurrentPages()
      const cur = pages.length ? pages[pages.length - 1].route : ''
      if (route === cur) return
      wx.reLaunch({ url: '/' + route })
    }
  }
})
