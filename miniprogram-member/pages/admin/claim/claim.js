const { adminRequest, request, toast } = require('../../../utils/api')

// 管理员端 · 工时申报设置
// GET  /api/worktime-claim/status        （成员通用接口）→ { ok, workTimeClaim: { year, month, isOpen, submissions } }
// POST /api/admin/worktime-claim/toggle  body { year, month, isOpen }
//        注意：isOpen=true 时后端会重置 submissions（清空所有成员上一次的申报记录）
// GET  /api/admin/meetings?year=&month=  → { ok, year, month, weeks: [ { week, date, hours } ] }
// POST /api/admin/meetings               body { year, month, weeks: [ { week, date, hours } ] }（整体替换）
//        后端会丢弃 week 不是数字、日期不合法或不在该年月的条目；hours 取 0.5 的倍数
// GET  /api/admin/worktime-claim/all     → { ok, year, month, isOpen, submissions: [ { name, submitted, totalHours, totalPay, submittedAt, meetingsAttended, workDays } ] }

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

function beijingNow() {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  return { year: bj.getUTCFullYear(), month: bj.getUTCMonth() + 1 }
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10
}

Page({
  data: {
    // 申报周期
    cycleText: '尚未开启过申报',
    isOpen: false,
    claimYear: 0,
    claimMonth: 0,
    yearOptions: [],
    yearIndex: 0,
    monthOptions: [],
    monthIndex: 0,
    toggling: false,
    // 例会设置
    weeks: [],
    newWeek: '',
    newDate: '',
    newHours: '',
    savingMeetings: false,
    // 申报进度
    subs: [],
    loadingSubs: false
  },

  onLoad() {
    const now = beijingNow()
    const yearOptions = []
    for (let y = now.year - 1; y <= now.year + 2; y++) yearOptions.push(String(y))
    const monthOptions = []
    for (let m = 1; m <= 12; m++) monthOptions.push(m + ' 月')

    this.setData({
      yearOptions: yearOptions,
      monthOptions: monthOptions,
      claimYear: now.year,
      claimMonth: now.month,
      yearIndex: yearOptions.indexOf(String(now.year)),
      monthIndex: now.month - 1
    })
    return this.loadAll()
  },

  onPullDownRefresh() {
    this.loadAll().then(() => wx.stopPullDownRefresh())
  },

  async loadAll() {
    await this.loadStatus()
    await this.loadMeetings()
    await this.loadSubs()
  },

  async loadStatus() {
    try {
      const res = await request('/worktime-claim/status')
      const wtc = (res && res.workTimeClaim) || {}
      const isOpen = !!(wtc.isOpen && wtc.year && wtc.month)
      let cycleText = '尚未开启过申报'
      if (wtc.year && wtc.month) cycleText = wtc.year + ' 年 ' + wtc.month + ' 月'
      this.setData({
        isOpen: isOpen,
        cycleText: cycleText,
        claimYear: wtc.year || this.data.claimYear,
        claimMonth: wtc.month || this.data.claimMonth
      })
      this.syncPickerIndex()
    } catch (err) {
      toast((err && err.message) || '加载申报状态失败')
    }
  },

  syncPickerIndex() {
    const yearOptions = this.data.yearOptions
    let yearIndex = yearOptions.indexOf(String(this.data.claimYear))
    if (yearIndex < 0) yearIndex = 0
    let monthIndex = this.data.claimMonth - 1
    if (monthIndex < 0 || monthIndex > 11) monthIndex = 0
    this.setData({ yearIndex: yearIndex, monthIndex: monthIndex })
  },

  async loadMeetings() {
    const year = this.data.claimYear
    const month = this.data.claimMonth
    if (!year || !month) return
    try {
      const res = await adminRequest('/admin/meetings?year=' + year + '&month=' + month)
      const rawWeeks = res.weeks || []
      const weeks = []
      rawWeeks.forEach(w => {
        weeks.push({
          week: w.week,
          date: w.date || '',
          dateLabel: (w.date || '').slice(5).replace('-', '/'),
          hours: w.hours || 0
        })
      })
      weeks.sort(function (a, b) { return a.week - b.week })
      this.setData({ weeks: weeks })
    } catch (err) {
      toast((err && err.message) || '加载例会失败')
    }
  },

  async loadSubs() {
    this.setData({ loadingSubs: true })
    try {
      const res = await adminRequest('/admin/worktime-claim/all')
      const raw = res.submissions || []
      const subs = []
      raw.forEach(s => {
        const attended = s.meetingsAttended || {}
        subs.push({
          name: s.name || '',
          submitted: !!s.submitted,
          totalHours: round1(s.totalHours),
          totalPay: round1(s.totalPay),
          submittedAt: s.submittedAt || '',
          meetingCount: Object.keys(attended).length
        })
      })
      this.setData({ subs: subs })
    } catch (err) {
      toast((err && err.message) || '加载申报进度失败')
    }
    this.setData({ loadingSubs: false })
  },

  onYearChange(e) {
    const index = parseInt(e.detail.value, 10) || 0
    const year = parseInt(this.data.yearOptions[index], 10)
    if (!year) return
    this.setData({ claimYear: year, yearIndex: index })
    this.loadMeetings()
  },

  onMonthChange(e) {
    const index = parseInt(e.detail.value, 10) || 0
    const month = index + 1
    this.setData({ claimMonth: month, monthIndex: index })
    this.loadMeetings()
  },

  onToggleClaim() {
    const year = this.data.claimYear
    const month = this.data.claimMonth
    if (!year || !month) return toast('请先选择申报年月')
    if (this.data.isOpen) {
      wx.showModal({
        title: '关闭申报',
        content: '关闭后成员将无法继续提交本轮工时申报，已提交的内容会保留。',
        confirmColor: '#8B1A1A',
        success: (res) => {
          if (res.confirm) this.doToggle(year, month, false)
        }
      })
    } else {
      wx.showModal({
        title: '开启新的一轮申报',
        content: '开启新的一轮会清空所有成员上一次的申报记录，确定继续吗？',
        confirmColor: '#8B1A1A',
        success: (res) => {
          if (res.confirm) this.doToggle(year, month, true)
        }
      })
    }
  },

  async doToggle(year, month, isOpen) {
    if (this.toggling) return
    this.toggling = true
    this.setData({ toggling: true })
    try {
      const res = await adminRequest('/admin/worktime-claim/toggle', {
        method: 'POST',
        data: { year: year, month: month, isOpen: isOpen }
      })
      if (res && res.ok === false) {
        toast(res.msg || '操作失败')
      } else {
        const wtc = (res && res.workTimeClaim) || {}
        const nowOpen = !!(wtc.isOpen && wtc.year && wtc.month)
        let cycleText = this.data.cycleText
        if (wtc.year && wtc.month) cycleText = wtc.year + ' 年 ' + wtc.month + ' 月'
        this.setData({
          isOpen: nowOpen,
          cycleText: cycleText,
          claimYear: wtc.year || year,
          claimMonth: wtc.month || month
        })
        this.syncPickerIndex()
        toast(nowOpen ? '已开启本轮工时申报' : '已关闭工时申报')
        this.loadSubs()
      }
    } catch (err) {
      toast((err && err.message) || '操作失败')
    }
    this.toggling = false
    this.setData({ toggling: false })
  },

  onNewWeekInput(e) {
    this.setData({ newWeek: e.detail.value })
  },

  onNewDateChange(e) {
    this.setData({ newDate: e.detail.value })
  },

  onNewHoursInput(e) {
    this.setData({ newHours: e.detail.value })
  },

  addWeek() {
    const week = parseInt(this.data.newWeek, 10)
    const date = this.data.newDate
    const hours = parseFloat(this.data.newHours)
    if (!week || week < 1) return toast('请填写周次（从 1 开始的整数）')
    if (!date) return toast('请选择例会日期')
    if (isNaN(hours) || hours < 0) return toast('请填写例会时长（小时）')
    const prefix = this.data.claimYear + '-' + pad2(this.data.claimMonth)
    if (date.indexOf(prefix) !== 0) return toast('例会日期必须在所选年月内')
    const weeks = this.data.weeks.slice()
    weeks.push({ week: week, date: date, dateLabel: date.slice(5).replace('-', '/'), hours: hours })
    weeks.sort(function (a, b) { return a.week - b.week })
    this.setData({ weeks: weeks, newWeek: '', newDate: '', newHours: '' })
  },

  removeWeek(e) {
    const index = e.currentTarget.dataset.index
    const weeks = this.data.weeks.slice()
    weeks.splice(index, 1)
    this.setData({ weeks: weeks })
  },

  async saveMeetings() {
    if (this.savingMeetings) return
    const year = this.data.claimYear
    const month = this.data.claimMonth
    if (!year || !month) return toast('请先选择年月')
    this.savingMeetings = true
    this.setData({ savingMeetings: true })
    try {
      const payload = []
      this.data.weeks.forEach(w => {
        payload.push({ week: Number(w.week), date: w.date, hours: Number(w.hours) || 0 })
      })
      const res = await adminRequest('/admin/meetings', {
        method: 'POST',
        data: { year: year, month: month, weeks: payload }
      })
      if (res && res.ok === false) {
        toast(res.msg || '保存失败')
      } else {
        toast('例会设置已保存')
        this.loadMeetings()
      }
    } catch (err) {
      toast((err && err.message) || '保存失败')
    }
    this.savingMeetings = false
    this.setData({ savingMeetings: false })
  }
})
