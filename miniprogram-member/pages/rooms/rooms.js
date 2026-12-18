// v8.11 小程序端：课室占用查询
//
// 数据来源：学院教务系统课室占用看板（http://202.116.92.49/LookKSInfo）
//   —— 只在校内网能访问，且没有 CORS 头，小程序的 wx.request 也不能直接请求 IP，
//   —— 所以由后端代理抓取并解析，本页只调 /api/ks/rooms。
//
// 关于「不在校园网请切换网络」：
//   抓取发生在服务端（Render），与用户自己在不在校园网无关 ——
//   所以正常情况下任何网络下都能看到数据。
//   只有服务端连不上教务系统时，才会显示连接失败提示。
const { request, requireUser, toast } = require('../../utils/api')
const { copyKsBoardLink } = require('../../utils/ks')

function todayStr() {
  const d = new Date()
  const p = function (n) { return (n < 10 ? '0' : '') + n }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function mdStr(s) {
  return String(s || '').slice(5).replace('-', '/')
}

const PERIODS = ['上午', '下午', '晚上']

// 错误码 → 标题 + 说明（放 JS 里算，WXML 只做简单绑定）
function errorTextOf(code, msg) {
  if (code === 'UNREACHABLE') {
    return {
      title: '暂时读不到课室占用数据',
      detail: '本系统的服务器在境外，读不到只在校内网可访问的教务系统。点上面的「打开教务系统课室看板」按钮，直接在教务系统里查看（只要你的设备在校园网里就能看）。'
    }
  }
  if (code === 'PARSE_FAILED') {
    return {
      title: '课室数据格式有变化',
      detail: '教务系统的课室看板可能改版了，暂时无法读取。请截图发给我，我来适配。'
    }
  }
  if (code === 'NETWORK') {
    return {
      title: '网络异常',
      detail: msg || '请检查网络后重试。'
    }
  }
  return {
    title: '课室数据获取失败',
    detail: msg || '请稍后重试。'
  }
}

Page({
  data: {
    loading: false,
    loadFailed: false,
    errorCode: '',
    errorMsg: '',
    // v8.11：错误文案放 JS 里算（WXML 不写嵌套三元，编译期才报错）
    errorTitle: '',
    errorDetail: '',

    date: '',
    weekStart: '',
    weekEnd: '',
    days: [],
    // 教学楼列表（纯名字，picker 用）
    buildings: [],
    buildingIndex: 0,
    buildingText: '全部教学楼',

    // 全部课室（后端返回的扁平列表，已按天压成一格）
    allRooms: [],
    // 按楼分组的结果（渲染用）
    roomGroups: [],
    visibleCount: 0,
    roomCount: 0,
    freeRoomCount: 0,
    cached: false
  },

  onShow() {
    if (!this.data.date) {
      this.setData({ date: todayStr() })
    }
    this.loadRooms()
  },

  onPullDownRefresh() {
    this.loadRooms().then(function () {
      wx.stopPullDownRefresh()
    }, function () {
      wx.stopPullDownRefresh()
    })
  },

  onDateChange(e) {
    this.setData({ date: e.detail.value })
    this.loadRooms()
  },

  onBuildingChange(e) {
    const idx = Number(e.detail.value) || 0
    const list = this.data.buildings || []
    this.setData({
      buildingIndex: idx,
      buildingText: list[idx] || '全部教学楼'
    })
    this.applyFilter()
  },

  reload() {
    this.loadRooms()
  },

  // v8.11.2：复制教务系统课室看板链接（小程序不能直接打开外部网页）
  openKsBoard() {
    copyKsBoardLink()
  },

  loadRooms() {
    const self = this
    this.setData({ loading: true, loadFailed: false, errorCode: '', errorMsg: '' })
    return request('/ks/rooms?date=' + encodeURIComponent(this.data.date || todayStr()), { cache: false })
      .then(function (res) {
        if (!res || !res.ok) {
          const code = (res && res.code) || 'FETCH_FAILED'
          const msg = (res && res.msg) || '课室数据获取失败'
          const et = errorTextOf(code, msg)
          self.setData({
            loadFailed: true,
            errorCode: code,
            errorMsg: msg,
            errorTitle: et.title,
            errorDetail: et.detail,
            allRooms: [],
            roomGroups: [],
            visibleCount: 0
          })
          return
        }
        const buildings = (res.buildings || []).map(function (b) { return b.name })
        // 换周后原来选的楼可能不存在了 → 回到「全部教学楼」
        const bIdx = self.data.buildingIndex
        const keepIdx = bIdx < buildings.length ? bIdx : 0
        self.setData({
          loadFailed: false,
          errorCode: '',
          errorMsg: '',
          weekStart: res.weekStart || '',
          weekEnd: res.weekEnd || '',
          days: res.days || [],
          buildings: buildings,
          buildingIndex: keepIdx,
          buildingText: buildings[keepIdx] || '全部教学楼',
          allRooms: self.flattenRooms(res.rooms || [], res.days || []),
          roomCount: (res.stats && res.stats.roomCount) || 0,
          freeRoomCount: (res.stats && res.stats.freeRoomCount) || 0,
          cached: !!res.cached
        })
        self.applyFilter()
      })
      .catch(function (e) {
        const et = errorTextOf('NETWORK', e.message)
        self.setData({
          loadFailed: true,
          errorCode: 'NETWORK',
          errorMsg: e.message || '网络异常',
          errorTitle: et.title,
          errorDetail: et.detail,
          allRooms: [],
          roomGroups: [],
          visibleCount: 0
        })
      })
      .then(function () {
        self.setData({ loading: false })
      })
  },

  // 把后端的扁平结构压成「一课室 × 一天 × 三时段」
  flattenRooms(rooms, days) {
    return rooms.map(function (r) {
      const dayCells = days.map(function (d) {
        const slots = (r.slots || []).filter(function (s) { return s.date === d.date })
        return {
          date: d.date,
          md: mdStr(d.date),
          week: d.week,
          parts: PERIODS.map(function (p) {
            const s = slots.filter(function (x) { return x.period === p })[0]
            if (!s) return { period: p, busy: false, tag: '', items: [] }
            return {
              period: p,
              busy: !!s.busy,
              tag: (s.types && s.types.length) ? s.types.join('/') : (s.busy ? '占用' : ''),
              // 明细可能重复（同一时段两门课），所以补一个稳定的 key
              items: (s.items || []).map(function (it, i) {
                return { key: p + '_' + i, text: it.text }
              })
            }
          })
        }
      })
      return {
        key: r.building + '_' + r.name,
        building: r.building,
        name: r.name,
        desc: r.desc || '',
        seats: r.seats || 0,
        busyCount: r.busyCount || 0,
        freeSlots: r.freeSlots || 0,
        allFree: !!r.allFree,
        days: dayCells
      }
    })
  },

  // 按当前选中的教学楼过滤并分组
  applyFilter() {
    const building = this.data.buildingText
    const all = this.data.allRooms || []
    const list = (building && building !== '全部教学楼')
      ? all.filter(function (r) { return r.building === building })
      : all

    const groups = []
    const map = {}
    list.forEach(function (r) {
      if (!map[r.building]) {
        map[r.building] = { name: r.building, rooms: [] }
        groups.push(map[r.building])
      }
      map[r.building].rooms.push(r)
    })

    this.setData({ roomGroups: groups, visibleCount: list.length })
  },

  tapRoom(e) {
    const ds = e.currentTarget.dataset
    const name = ds.name || ''
    const building = ds.building || ''
    const desc = ds.desc || ''
    const seats = ds.seats || 0
    wx.showModal({
      title: building + ' · ' + name,
      content: (desc ? desc + '\n' : '') + seats + ' 座',
      showCancel: false,
      confirmText: '知道了'
    })
  },

  copyWeek() {
    if (!this.data.weekStart) return
    wx.setClipboardData({
      data: this.data.weekStart + ' ~ ' + this.data.weekEnd,
      success: function () { toast('已复制本周日期范围') }
    })
  }
})
