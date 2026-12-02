const { adminRequest, toast } = require('../../../utils/api')

// 管理员端 · 节假日与调休设置
// GET /api/admin/holiday-settings → { ok, settings: { noShiftDates: ['YYYY-MM-DD'], workdayOverrides: { 'YYYY-MM-DD': '周一'~'周五' } } }
// PUT /api/admin/holiday-settings body: { settings: { noShiftDates, workdayOverrides } }
// 后端 normalizeHolidaySettings 只接受 YYYY-MM-DD 日期和 周一~周五 的取值，其余会被丢弃。

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五']

function todayStr() {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const y = bj.getUTCFullYear()
  const m = bj.getUTCMonth() + 1
  const d = bj.getUTCDate()
  return y + '-' + (m < 10 ? '0' + m : '' + m) + '-' + (d < 10 ? '0' + d : '' + d)
}

Page({
  data: {
    noShiftDates: [],
    overrides: [],
    newDate: '',
    newOvdDate: '',
    newWeekdayIndex: 0,
    weekdayOptions: WEEKDAYS,
    dirty: false,
    saving: false
  },

  onLoad() {
    this.setData({ newDate: todayStr(), newOvdDate: todayStr() })
    return this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    try {
      const res = await adminRequest('/admin/holiday-settings')
      const settings = res.settings || {}
      const rawDates = settings.noShiftDates || []
      const dates = rawDates.slice().sort()

      const rawOverrides = settings.workdayOverrides || {}
      const overrides = []
      Object.keys(rawOverrides).sort().forEach(date => {
        const day = rawOverrides[date]
        if (WEEKDAYS.indexOf(day) >= 0) overrides.push({ date: date, day: day })
      })

      this.setData({
        noShiftDates: dates,
        overrides: overrides,
        dirty: false
      })
    } catch (err) {
      toast((err && err.message) || '加载失败')
    }
  },

  onDateChange(e) {
    this.setData({ newDate: e.detail.value })
  },

  onOvdDateChange(e) {
    this.setData({ newOvdDate: e.detail.value })
  },

  onWeekdayChange(e) {
    this.setData({ newWeekdayIndex: parseInt(e.detail.value, 10) || 0 })
  },

  addNoShift() {
    const date = this.data.newDate
    if (!date) return toast('请先选择日期')
    if (this.data.noShiftDates.indexOf(date) >= 0) return toast('该日期已在休假日列表中')
    const dates = this.data.noShiftDates.slice()
    dates.push(date)
    dates.sort()
    this.setData({ noShiftDates: dates, dirty: true })
    toast('已加入列表，记得点「保存设置」')
  },

  addOverride() {
    const date = this.data.newOvdDate
    const day = WEEKDAYS[this.data.newWeekdayIndex]
    if (!date) return toast('请先选择日期')
    if (!day) return toast('请选择调休对应的星期')
    const overrides = this.data.overrides.slice()
    let replaced = false
    for (let i = 0; i < overrides.length; i++) {
      if (overrides[i].date === date) {
        overrides[i] = { date: date, day: day }
        replaced = true
        break
      }
    }
    if (!replaced) overrides.push({ date: date, day: day })
    overrides.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0) })
    this.setData({ overrides: overrides, dirty: true })
    toast('已加入列表，记得点「保存设置」')
  },

  removeNoShift(e) {
    const index = e.currentTarget.dataset.index
    const dates = this.data.noShiftDates.slice()
    dates.splice(index, 1)
    this.setData({ noShiftDates: dates, dirty: true })
  },

  removeOverride(e) {
    const index = e.currentTarget.dataset.index
    const overrides = this.data.overrides.slice()
    overrides.splice(index, 1)
    this.setData({ overrides: overrides, dirty: true })
  },

  async saveAll() {
    if (this.saving) return
    this.setData({ saving: true })
    try {
      const workdayOverrides = {}
      this.data.overrides.forEach(item => {
        workdayOverrides[item.date] = item.day
      })
      const settings = {
        noShiftDates: this.data.noShiftDates.slice(),
        workdayOverrides: workdayOverrides
      }
      const res = await adminRequest('/admin/holiday-settings', {
        method: 'PUT',
        data: { settings: settings }
      })
      if (res && res.ok === false) {
        toast(res.msg || '保存失败')
      } else {
        this.setData({ dirty: false })
        toast('节假日调休设置已保存')
      }
    } catch (err) {
      toast((err && err.message) || '保存失败')
    }
    this.setData({ saving: false })
  }
})
