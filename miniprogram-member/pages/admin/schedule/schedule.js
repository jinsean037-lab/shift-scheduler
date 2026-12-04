// 管理员端：排班设置（选班开启时间 / 每时段人数上限 / 时段 / 排班表与确认）
// 接口（均为后端 backend/server.js 已核对的真实字段）：
//   GET  /api/config                    → { timeSlots:[{id,label,period}], days, maxPerSlot, startTime, scheduleStart, scheduleEnd, confirmed, members }
//   GET  /api/admin/start-time          → { startTime }
//   POST /api/admin/start-time          ← { startTime }        （null 表示清除限制）
//   POST /api/admin/settings            ← { maxPerSlot }       （1-10 的整数）
//   GET  /api/schedule-all              → { current:{ start, end, schedule }, maxPerSlot, confirmedPeriods, scheduleTime }
//   POST /api/admin/unassign            ← { name, day, slotId }
//   POST /api/admin/assign              ← { name, day, slotId }
//   GET  /api/admin/waitlist            → { waitlist:[{ name, day, slotId, time, status }] }
//   POST /api/admin/waitlist/approve    ← { name, day, slotId }
//   POST /api/admin/waitlist/reject     ← { name, day, slotId }
//   POST /api/admin/schedule-confirm    ← { scheduleStart, scheduleEnd }（YYYY-MM-DD）
// 说明：后端目前没有提供「修改时段文字（timeSlots）」的接口，该区块只做只读展示。

const { adminRequest, request, toast } = require('../../../utils/api')

const DEFAULT_DAYS = ['周一', '周二', '周三', '周四', '周五']
const DEFAULT_SLOTS = [
  { id: 'am1', label: '8:00-10:00', period: '上午' },
  { id: 'am2', label: '10:00-12:00', period: '上午' },
  { id: 'pm1', label: '14:30-16:00', period: '下午' },
  { id: 'pm2', label: '16:00-17:30', period: '下午' }
]

// 兼容嵌套格式 schedule[day][slotId] 与扁平格式 schedule['day|slotId']
function membersOf(schedule, day, slotId) {
  const out = []
  const dayData = schedule[day]
  if (dayData && typeof dayData === 'object' && Array.isArray(dayData[slotId])) {
    dayData[slotId].forEach(function (n) {
      if (out.indexOf(n) < 0) out.push(n)
    })
  }
  const flat = schedule[day + '|' + slotId]
  if (Array.isArray(flat)) {
    flat.forEach(function (n) {
      if (out.indexOf(n) < 0) out.push(n)
    })
  }
  return out
}

Page({
  data: {
    loading: false,
    saving: false,
    // 选班开启时间
    startTime: '',
    startTimeText: '未设置（成员随时可选班）',
    // v8.10.5：微信小程序的 picker 不支持 mode="datetime"（那是支付宝的写法），
    //   用无效的 mode 会导致 picker 根本不弹出、点击毫无反应。
    //   微信只有 mode="date" 和 mode="time"，所以拆成两个选择器。
    startDateDraft: '',
    startClockDraft: '',
    // 人数上限
    maxPerSlot: 1,
    maxPerSlotInput: '1',
    // 时段（只读）
    slots: [],
    days: [],
    // 排班表
    matrix: [],
    assignedCount: 0,
    confirmed: false,
    scheduleStart: '',
    scheduleEnd: '',
    // 手动安排成员
    members: [],
    memberIndex: 0,
    memberText: '暂无成员',
    assignDayIndex: 0,
    assignDayText: '暂无日期',
    assignSlotIndex: 0,
    assignSlotText: '暂无时段',
    // 历史排班（已归档的周期，v8.10.5）
    historyPeriods: [],
    // v8.10.6：开启新一轮排班的确认层
    newRoundVisible: false,
    archiving: false,
    // 候补名单
    waitlist: []
  },

  onShow() {
    this.loadAll()
  },

  onPullDownRefresh() {
    const self = this
    this.loadAll().then(function () {
      wx.stopPullDownRefresh()
    }, function () {
      wx.stopPullDownRefresh()
    })
  },

  loadAll() {
    const self = this
    this.setData({ loading: true })
    return Promise.all([
      request('/config'),
      request('/schedule-all'),
      adminRequest('/admin/waitlist')
    ]).then(function (res) {
      const cfg = (res && res[0]) || {}
      const all = (res && res[1]) || {}
      const wlRes = (res && res[2]) || {}
      const current = all.current || {}
      const schedule = current.schedule || {}
      const days = (cfg.days && cfg.days.length) ? cfg.days : DEFAULT_DAYS
      const slots = (cfg.timeSlots && cfg.timeSlots.length) ? cfg.timeSlots : DEFAULT_SLOTS

      const slotViews = slots.map(function (s) {
        return {
          id: s.id,
          label: s.label || s.id,
          period: s.period || ''
        }
      })

      const matrix = []
      let assignedCount = 0
      days.forEach(function (day) {
        const cells = slotViews.map(function (slot) {
          const names = membersOf(schedule, day, slot.id)
          assignedCount += names.length
          const members = names.map(function (n) {
            return { name: n }
          })
          return {
            key: day + '|' + slot.id,
            day: day,
            slotId: slot.id,
            label: slot.label,
            members: members,
            count: members.length
          }
        })
        matrix.push({ day: day, cells: cells })
      })

      const startTime = cfg.startTime || ''
      const scheduleStart = cfg.scheduleStart || ''
      const scheduleEnd = cfg.scheduleEnd || ''
      const maxPerSlot = cfg.maxPerSlot || all.maxPerSlot || 1

      // 历史排班（已归档的周期）
      const rawPeriods = all.confirmedPeriods || []
      const historyPeriods = rawPeriods.map(function (p) {
        const s = p.schedule || {}
        let slots = 0
        Object.keys(s).forEach(function (day) {
          const d = s[day]
          if (d && typeof d === 'object') {
            Object.keys(d).forEach(function (k) {
              if (Array.isArray(d[k])) slots += d[k].length
            })
          }
        })
        return {
          key: (p.start || '') + '_' + (p.end || ''),
          start: p.start ? String(p.start).slice(0, 10) : '',
          end: p.end ? String(p.end).slice(0, 10) : '',
          slots: slots
        }
      }).reverse()

      const members = cfg.members || []
      const memberIndex = self.data.memberIndex < members.length ? self.data.memberIndex : 0
      const assignDayIndex = self.data.assignDayIndex < days.length ? self.data.assignDayIndex : 0
      const assignSlotIndex = self.data.assignSlotIndex < slotViews.length ? self.data.assignSlotIndex : 0

      // 候补名单（后端返回 { waitlist:[{name,day,slotId,time,status}] }）
      const rawWaitlist = wlRes.waitlist || []
      const waitlist = rawWaitlist.map(function (w) {
        const slotView = slotViews.filter(function (s) { return s.id === (w.slotId || w.slot) })[0]
        return {
          key: (w.name || '') + '|' + (w.day || '') + '|' + (w.slotId || w.slot || ''),
          name: w.name || '',
          day: w.day || '',
          slotId: w.slotId || w.slot || '',
          slotLabel: slotView ? slotView.label : (w.slotId || w.slot || ''),
          status: w.status || 'pending',
          statusText: w.status === 'approved' ? '已批准' : (w.status === 'rejected' ? '已拒绝' : '待处理')
        }
      })

      self.setData({
        slots: slotViews,
        days: days,
        matrix: matrix,
        assignedCount: assignedCount,
        maxPerSlot: maxPerSlot,
        maxPerSlotInput: String(maxPerSlot),
        startTime: startTime,
        startTimeText: startTime ? String(startTime).slice(0, 16).replace('T', ' ') : '未设置（成员随时可选班）',
        startDateDraft: startTime ? String(startTime).slice(0, 10) : '',
        startClockDraft: startTime ? String(startTime).slice(11, 16) : '',
        historyPeriods: historyPeriods,
        confirmed: !!cfg.confirmed,
        scheduleStart: scheduleStart ? String(scheduleStart).slice(0, 10) : '',
        scheduleEnd: scheduleEnd ? String(scheduleEnd).slice(0, 10) : '',
        members: members,
        memberIndex: memberIndex,
        memberText: members.length ? members[memberIndex] : '暂无成员',
        assignDayIndex: assignDayIndex,
        assignDayText: days.length ? days[assignDayIndex] : '暂无日期',
        assignSlotIndex: assignSlotIndex,
        assignSlotText: slotViews.length ? slotViews[assignSlotIndex].label : '暂无时段',
        waitlist: waitlist
      })
    }).catch(function (e) {
      toast((e && e.message) || '加载失败')
    }).then(function () {
      self.setData({ loading: false })
    })
  },

  // ========== 选班开启时间 ==========
  // v8.10.5：拆成「日期」+「时刻」两个选择器
  //   微信小程序 picker 的 mode 只有 selector / multiSelector / time / date / region，
  //   没有 datetime —— 用 mode="datetime" 会导致选择器不弹出、点击毫无反应。
  onStartDateChange(e) {
    this.setData({ startDateDraft: e.detail.value })
  },
  onStartClockChange(e) {
    this.setData({ startClockDraft: e.detail.value })
  },

  saveStartTime() {
    const date = (this.data.startDateDraft || '').trim()
    const clock = (this.data.startClockDraft || '').trim()
    if (!date) return toast('请选择选班开始日期')
    const payload = date + 'T' + (clock || '00:00')
    const self = this
    this.setData({ saving: true })
    adminRequest('/admin/start-time', {
      method: 'POST',
      data: { startTime: payload }
    }).then(function (res) {
      if (res && res.ok) {
        toast('选班开始时间已保存', 'success')
        return self.loadAll()
      }
      toast((res && res.msg) || '保存失败')
    }).catch(function (e) {
      toast((e && e.message) || '保存失败')
    }).then(function () {
      self.setData({ saving: false })
    })
  },

  clearStartTime() {
    const self = this
    wx.showModal({
      title: '清除开始时间',
      content: '清除后成员将随时可以选班，确定继续吗？',
      confirmText: '清除',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ saving: true })
        adminRequest('/admin/start-time', {
          method: 'POST',
          data: { startTime: null }
        }).then(function (r) {
          if (r && r.ok) {
            toast('已清除选班开始时间', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '操作失败')
        }).catch(function (e) {
          toast((e && e.message) || '操作失败')
        }).then(function () {
          self.setData({ saving: false })
        })
      }
    })
  },

  // ========== 每时段人数上限 ==========
  onMaxPerSlotInput(e) {
    this.setData({ maxPerSlotInput: e.detail.value })
  },

  saveMaxPerSlot() {
    const n = parseInt(this.data.maxPerSlotInput, 10)
    if (isNaN(n) || n < 1 || n > 10) return toast('人数上限必须是 1-10 的整数')
    const self = this
    this.setData({ saving: true })
    adminRequest('/admin/settings', {
      method: 'POST',
      data: { maxPerSlot: n }
    }).then(function (res) {
      if (res && res.ok) {
        toast((res && res.msg) || ('已保存：每班最多 ' + n + ' 人'), 'success')
        return self.loadAll()
      }
      toast((res && res.msg) || '保存失败')
    }).catch(function (e) {
      toast((e && e.message) || '保存失败')
    }).then(function () {
      self.setData({ saving: false })
    })
  },

  // ========== 排班表：移除成员 ==========
  onRemoveMember(e) {
    const ds = e.currentTarget.dataset
    const name = ds.name
    const day = ds.day
    const slotId = ds.slot
    if (!name || !day || !slotId) return
    const self = this
    wx.showModal({
      title: '移除排班',
      content: '确定把「' + name + '」从 ' + day + ' 这个班次移除吗？',
      confirmText: '移除',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ saving: true })
        adminRequest('/admin/unassign', {
          method: 'POST',
          data: { name: name, day: day, slotId: slotId }
        }).then(function (r) {
          if (r && r.ok) {
            toast('已移除 ' + name + ' 的班次', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '移除失败')
        }).catch(function (err) {
          toast((err && err.message) || '移除失败')
        }).then(function () {
          self.setData({ saving: false })
        })
      }
    })
  },

  // ========== 手动安排成员 ==========
  onAssignMemberChange(e) {
    const idx = parseInt(e.detail.value, 10) || 0
    const members = this.data.members || []
    this.setData({
      memberIndex: idx,
      memberText: members.length ? members[idx] : '暂无成员'
    })
  },

  onAssignDayChange(e) {
    const idx = parseInt(e.detail.value, 10) || 0
    const days = this.data.days || []
    this.setData({
      assignDayIndex: idx,
      assignDayText: days.length ? days[idx] : '暂无日期'
    })
  },

  onAssignSlotChange(e) {
    const idx = parseInt(e.detail.value, 10) || 0
    const slots = this.data.slots || []
    this.setData({
      assignSlotIndex: idx,
      assignSlotText: slots.length ? slots[idx].label : '暂无时段'
    })
  },

  assignMember() {
    const members = this.data.members || []
    const slots = this.data.slots || []
    const days = this.data.days || []
    if (!members.length) return toast('暂无成员名单')
    if (!slots.length || !days.length) return toast('暂无时段或日期')
    const name = members[this.data.memberIndex]
    const day = days[this.data.assignDayIndex]
    const slot = slots[this.data.assignSlotIndex]
    if (!name || !day || !slot) return toast('请选择成员、日期和时段')
    const self = this
    wx.showModal({
      title: '手动安排',
      content: '确定把「' + name + '」安排到 ' + day + ' ' + slot.label + ' 吗？',
      confirmText: '安排',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ saving: true })
        adminRequest('/admin/assign', {
          method: 'POST',
          data: { name: name, day: day, slotId: slot.id }
        }).then(function (r) {
          if (r && r.ok) {
            toast('已安排 ' + name + ' 的班次', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '安排失败')
        }).catch(function (err) {
          toast((err && err.message) || '安排失败')
        }).then(function () {
          self.setData({ saving: false })
        })
      }
    })
  },

  // ========== 候补名单审核 ==========
  reviewWaitlist(e) {
    const ds = e.currentTarget.dataset
    const name = ds.name
    const day = ds.day
    const slotId = ds.slot
    const action = ds.action
    if (!name || !day || !slotId || !action) return
    const self = this
    const isApprove = action === 'approve'
    wx.showModal({
      title: isApprove ? '批准候补' : '拒绝候补',
      content: isApprove
        ? '批准后「' + name + '」会直接进入 ' + day + ' 这个班次，确定吗？'
        : '确定拒绝「' + name + '」的候补申请吗？',
      confirmText: isApprove ? '批准' : '拒绝',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ saving: true })
        adminRequest('/admin/waitlist/' + (isApprove ? 'approve' : 'reject'), {
          method: 'POST',
          data: { name: name, day: day, slotId: slotId }
        }).then(function (r) {
          if (r && r.ok) {
            toast(isApprove ? '已批准候补' : '已拒绝候补', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '操作失败')
        }).catch(function (err) {
          toast((err && err.message) || '操作失败')
        }).then(function () {
          self.setData({ saving: false })
        })
      }
    })
  },

  // ========== 排班周期与确认 ==========
  onScheduleStartChange(e) {
    this.setData({ scheduleStart: e.detail.value })
  },

  onScheduleEndChange(e) {
    this.setData({ scheduleEnd: e.detail.value })
  },

  confirmSchedule() {
    const start = this.data.scheduleStart
    const end = this.data.scheduleEnd
    if (!start || !end) return toast('请选择排班开始与结束日期')
    if (start > end) return toast('结束日期不能早于开始日期')
    const self = this
    wx.showModal({
      title: '确认排班生效',
      content: '确认后本轮排班即生效并归档，成员将不能再选班。确定确认吗？',
      confirmText: '确认生效',
      cancelText: '再看看',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ saving: true })
        adminRequest('/admin/schedule-confirm', {
          method: 'POST',
          data: { scheduleStart: start, scheduleEnd: end }
        }).then(function (r) {
          if (r && r.ok) {
            toast('排班已确认生效', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '确认失败')
        }).catch(function (e) {
          toast((e && e.message) || '确认失败')
        }).then(function () {
          self.setData({ saving: false })
        })
      }
    })
  },

  // v8.10.6：确认层需要阻止冒泡
  noop() {},

  // ========== 开启新一轮排班（v8.10.5） ==========
  // 对应网页端的「开始新一轮排班」：把当前排班归档到历史，然后清空草稿，
  // 成员即可重新选班。之前小程序端没有这个入口，只能上网页端操作。
  //
  // v8.10.6：原来用 wx.showModal 做二次确认，但真机上点了按钮没反应，
  //   改成页面内自绘确认层 —— 点一下立刻能看到弹层，反馈明确。
  startNewRound() {
    this.setData({ newRoundVisible: true })
  },
  cancelNewRound() {
    this.setData({ newRoundVisible: false })
  },
  confirmNewRound() {
    const self = this
    this.setData({ newRoundVisible: false, archiving: true })
    adminRequest('/admin/schedule-archive', {
      method: 'POST',
      data: {}
    }).then(function (r) {
      if (r && r.ok) {
        toast('已开启新一轮排班，成员可以重新选班了', 'success')
        return self.loadAll()
      }
      toast((r && r.msg) || '操作失败')
    }).catch(function (e) {
      toast((e && e.message) || '操作失败')
    }).then(function () {
      self.setData({ archiving: false })
    })
  }
})
