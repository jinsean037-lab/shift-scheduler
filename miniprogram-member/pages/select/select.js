// v8.8 选班页：直观网格选班 + 两阶段确认（防误触）
const { request, requireUser, toast } = require('../../utils/api')

Page({
  data: {
    loading: true,
    selectOpen: false,
    reason: '',
    startTimeText: '',
    maxPerSlot: 1,
    myCount: 0,
    myWaitlistCount: 0,
    days: [],
    // 待确认的格子（两阶段确认：先点选，再点底部确认）
    pickedKey: '',
    pickedLabel: '',
    pickedDay: '',
    pickedSlot: '',
    submitting: false,
    waitlistRows: []
  },

  onShow() {
    this.load()
  },

  async load() {
    const user = requireUser()
    if (!user) return
    this.setData({ loading: true })
    try {
      const data = await request('/member/select-status?name=' + encodeURIComponent(user.name))
      if (!data || !data.ok) {
        this.setData({ loading: false, selectOpen: false, reason: (data && data.msg) || '加载失败' })
        return
      }
      const max = data.maxPerSlot || 1
      const mySlots = data.mySlots || []
      const myWaitlist = data.myWaitlist || []
      const schedule = data.schedule || {}
      const timeSlots = data.timeSlots || []
      const dayList = data.days || []

      const days = []
      dayList.forEach(day => {
        const dayData = schedule[day] || {}
        const slots = timeSlots.map(ts => {
          const list = dayData[ts.id] || []
          const key = day + '|' + ts.id
          const mine = mySlots.indexOf(key) >= 0
          const waitlisted = myWaitlist.some(w => w.day === day && w.slotId === ts.id)
          const full = list.length >= max
          let state = 'free'
          if (mine) state = 'mine'
          else if (waitlisted) state = 'waitlisted'
          else if (full) state = 'full'
          return {
            key: key,
            slotId: ts.id,
            label: ts.label,
            period: ts.period || '',
            count: list.length,
            max: max,
            mine: mine,
            full: full,
            waitlisted: waitlisted,
            state: state,
            stateText: state === 'mine' ? '已选' : (state === 'waitlisted' ? '候补中' : (state === 'full' ? '已满' : '可选')),
            members: list
          }
        })
        days.push({ day: day, slots: slots })
      })

      const waitlistRows = myWaitlist.map(w => {
        const ts = timeSlots.find(t => t.id === w.slotId)
        return {
          key: w.day + '|' + w.slotId,
          day: w.day,
          slotId: w.slotId,
          label: ts ? ts.label : w.slotId,
          time: w.time || ''
        }
      })

      this.setData({
        loading: false,
        selectOpen: !!data.selectOpen,
        reason: data.reason || '',
        startTimeText: data.startTime || '',
        maxPerSlot: max,
        myCount: mySlots.length,
        myWaitlistCount: waitlistRows.length,
        days: days,
        waitlistRows: waitlistRows
      })
    } catch (e) {
      this.setData({ loading: false })
      toast(e.message || '加载失败')
    }
  },

  // 点击格子：只做「选中」，不提交，避免误触
  onPick(e) {
    if (!this.data.selectOpen) {
      toast(this.data.reason || '当前不可选班')
      return
    }
    const key = e.currentTarget.dataset.key
    const day = e.currentTarget.dataset.day
    const slot = e.currentTarget.dataset.slot
    const label = e.currentTarget.dataset.label
    const state = e.currentTarget.dataset.state

    if (state === 'mine') {
      toast('你已选该时段，如需调整请联系管理员')
      return
    }
    if (state === 'waitlisted') {
      toast('该时段已在候补名单中')
      return
    }
    if (state === 'full') {
      this.confirmWaitlist(day, slot, label)
      return
    }

    if (this.data.pickedKey === key) {
      this.setData({ pickedKey: '', pickedLabel: '', pickedDay: '', pickedSlot: '' })
      return
    }
    this.setData({ pickedKey: key, pickedLabel: label, pickedDay: day, pickedSlot: slot })
  },

  // 已满时段 → 二次确认后加入候补
  confirmWaitlist(day, slot, label) {
    const self = this
    wx.showModal({
      title: '申请候补',
      content: '「' + day + ' ' + label + '」已满，是否加入候补名单？有空位时按申请先后自动补上。',
      confirmText: '加入候补',
      cancelText: '再想想',
      success(res) {
        if (!res.confirm) return
        self.doWaitlist(day, slot)
      }
    })
  },

  async doWaitlist(day, slot) {
    const user = requireUser()
    if (!user) return
    try {
      const res = await request('/waitlist', { method: 'POST', data: { name: user.name, day: day, slotId: slot } })
      toast(res && res.ok ? '已加入候补' : ((res && res.msg) || '申请失败'))
      if (res && res.ok) this.load()
    } catch (e) {
      toast(e.message || '申请失败')
    }
  },

  cancelWaitlist(e) {
    const key = e.currentTarget.dataset.key
    const day = e.currentTarget.dataset.day
    const slot = e.currentTarget.dataset.slot
    const self = this
    wx.showModal({
      title: '退出候补',
      content: '确定退出「' + day + '」的候补名单吗？',
      confirmText: '退出',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return
        self.doCancelWaitlist(day, slot)
      }
    })
  },

  async doCancelWaitlist(day, slot) {
    const user = requireUser()
    if (!user) return
    try {
      await request('/waitlist/cancel', { method: 'POST', data: { name: user.name, day: day, slotId: slot } })
      toast('已退出候补')
      this.load()
    } catch (e) {
      toast(e.message || '操作失败')
    }
  },

  // 底部确认条：真正提交
  confirmPick() {
    const day = this.data.pickedDay
    const slot = this.data.pickedSlot
    if (!day || !slot) return
    const user = requireUser()
    if (!user) return
    this.setData({ submitting: true })
    request('/select', { method: 'POST', data: { name: user.name, day: day, slotId: slot } })
      .then(res => {
        if (res && res.ok) {
          toast(res.action === 'none' ? '你已选该时段' : '选班成功', 'success')
          this.setData({ pickedKey: '', pickedLabel: '', pickedDay: '', pickedSlot: '' })
          this.load()
        } else {
          toast((res && res.msg) || '选班失败')
          this.load()
        }
      })
      .catch(e => {
        toast(e.message || '选班失败')
      })
      .then(() => {
        this.setData({ submitting: false })
      })
  },

  clearPick() {
    this.setData({ pickedKey: '', pickedLabel: '', pickedDay: '', pickedSlot: '' })
  }
})
