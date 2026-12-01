const { request, requireUser, toast } = require('../../utils/api')

// v8.4 工时申报页（对齐网页端 worktime-claim 流程）
// 数据来源：
//   GET  /api/worktime-claim/status     本月申报是否开放
//   GET  /api/worktime-claim/my-data    工时明细 + 每日状态 + 例会
//   GET  /api/meetings                  当月例会定义 + 已勾选状态
//   GET  /api/overtime?name=            我的补报（含待审核）
//   GET  /api/supp-checkouts/mine?name= 我的补签退（含待审核）
//   POST /api/worktime-claim/submit     提交（勾选例会 + 确认工时）

const STATUS_TEXT = {
  completed: '已打卡',
  incomplete: '未签退',
  overtime: '补报',
  'overtime-pending': '补报待审',
  absent: '缺勤',
  none: '无排班'
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10
}

function weekdayOf(dateStr) {
  if (!dateStr) return ''
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const d = new Date(dateStr + 'T12:00:00+08:00')
  if (isNaN(d.getTime())) return ''
  return names[d.getDay()]
}

Page({
  data: {
    isOpen: false,
    year: 0,
    month: 0,
    monthLabel: '',
    submitted: false,
    submittedAt: '',
    meetingConfirmed: false,
    meetingSubmittedAt: '',
    // 个人信息完整性（银行账号 / 学号 / 联系电话 为必填）
    profileMissing: [],
    profileMissingText: '',
    // 汇总
    totalHours: 0,
    totalPay: 0,
    workDays: 0,
    checkinCount: 0,
    overtimeHours: 0,
    meetingHours: 0,
    // 每日明细
    days: [],
    // 例会
    meetings: [],
    attendedMap: {},
    meetingSelected: 0,
    meetingSelectedHours: 0,
    // 待处理
    pendingOvertimes: [],
    pendingSuppCheckouts: [],
    // 补报表单
    otFormVisible: false,
    otDate: '',
    otHours: '',
    otContent: '',
    submittingOt: false
  },
  onShow() {
    const user = requireUser()
    if (!user) return
    this.userName = user.name
    this.loadAll()
  },
  onPullDownRefresh() {
    this.loadAll().finally(() => wx.stopPullDownRefresh())
  },
  async loadAll() {
    const name = this.userName
    if (!name) return
    try {
      const statusRes = await request('/worktime-claim/status')
      const wtc = (statusRes && statusRes.workTimeClaim) || {}
      const isOpen = !!(wtc.isOpen && wtc.year && wtc.month)
      const year = wtc.year || new Date().getFullYear()
      const month = wtc.month || (new Date().getMonth() + 1)
      this.setData({
        isOpen,
        year,
        month,
        monthLabel: year + ' 年 ' + month + ' 月'
      })

      const tasks = [
        request('/worktime-claim/my-data?name=' + encodeURIComponent(name)),
        request('/meetings?year=' + year + '&month=' + month + '&name=' + encodeURIComponent(name)),
        request('/overtime?name=' + encodeURIComponent(name)),
        request('/supp-checkouts/mine?name=' + encodeURIComponent(name)),
        request('/member/profile?name=' + encodeURIComponent(name))
      ]
      const [mine, mtg, ot, supp, profileRes] = await Promise.all(tasks)

      // ---- 工时明细 ----
      const wd = (mine && mine.workData) || {}
      const daily = wd.daily || []
      const days = []
      let checkinCount = 0
      let overtimeHours = 0
      daily.forEach(d => {
        if (d.status === 'none') return
        const slots = d.checkinSlots || []
        checkinCount += slots.length
        const otH = (d.approvedOvertimes || []).reduce((s, o) => s + (Number(o.hours) || 0), 0)
        overtimeHours += otH
        const slotText = slots.map(s => (s.out ? s.in + '-' + s.out : s.in + '-未签退')).join('、')
        days.push({
          key: d.date,
          date: d.date,
          dateLabel: (d.date || '').slice(5).replace('-', '/'),
          weekday: d.weekday || weekdayOf(d.date),
          isToday: !!d.isToday,
          slotText: slotText,
          suppText: (d.checkinSlots || []).some(s => s.supp) ? '含补签退' : '',
          otText: otH > 0 ? '补报 ' + round1(otH) + 'h' : '',
          pendingOt: (d.pendingOvertimes || []).length,
          totalHours: round1(d.totalHours),
          status: d.status,
          statusText: STATUS_TEXT[d.status] || d.status
        })
      })

      // ---- 例会 ----
      const weeks = (mtg && mtg.weeks) || []
      const attended = (mtg && mtg.attended) || {}
      const meetings = weeks.map(m => ({
        week: m.week,
        date: m.date || '',
        dateLabel: (m.date || '').slice(5).replace('-', '/'),
        hours: Number(m.hours) || 0,
        attended: !!attended[m.week]
      }))
      const selected = meetings.filter(m => m.attended)
      const meetingSelectedHours = round1(selected.reduce((s, m) => s + m.hours, 0))

      // ---- 待处理 ----
      const pendingOvertimes = ((ot && ot.list) || [])
        .filter(o => o.status !== 'approved')
        .map(o => ({
          id: o.id,
          type: 'overtime',
          date: o.date || '',
          dateLabel: (o.date || '').slice(5).replace('-', '/'),
          title: '工作补报 ' + (Number(o.hours) || 0) + ' 小时',
          desc: o.content || '',
          status: o.status,
          statusText: o.status === 'pending' ? '待处理' : '未通过'
        }))
      const pendingSuppCheckouts = ((supp && supp.list) || [])
        .filter(c => c.status !== 'approved')
        .map(c => ({
          id: c.id,
          type: 'supp',
          date: c.date || '',
          dateLabel: (c.date || '').slice(5).replace('-', '/'),
          title: '补签退 ' + (c.time || ''),
          desc: c.reason || '',
          status: c.status,
          statusText: c.status === 'pending' ? '待处理' : '未通过'
        }))

      const submission = (mine && mine.submission) || null
      // 个人信息完整性检查（银行账号 / 学号 / 联系电话 必填）
      const prof = (profileRes && profileRes.profile) || {}
      const missing = []
      if (!String(prof.bankAccount || '').trim()) missing.push('银行账号')
      if (!String(prof.studentId || '').trim()) missing.push('学号')
      if (!String(prof.phone || '').trim()) missing.push('联系电话')
      this.setData({
        submitted: !!(submission && submission.submittedAt),
        submittedAt: (submission && submission.submittedAt) || '',
        meetingConfirmed: !!(submission && submission.meetingsSubmittedAt),
        meetingSubmittedAt: (submission && submission.meetingsSubmittedAt) || '',
        profileMissing: missing,
        profileMissingText: missing.join('、'),
        totalHours: round1(wd.totalHours),
        totalPay: wd.totalPay || 0,
        workDays: wd.workDays || 0,
        checkinCount,
        overtimeHours: round1(overtimeHours),
        meetingHours: meetingSelectedHours,
        days,
        meetings,
        attendedMap: attended,
        meetingSelected: selected.length,
        meetingSelectedHours,
        pendingOvertimes,
        pendingSuppCheckouts
      })
    } catch (e) {
      toast(e.message || '加载失败')
    }
  },
  toggleMeeting(e) {
    const week = e.currentTarget.dataset.week
    const attendedMap = Object.assign({}, this.data.attendedMap)
    if (attendedMap[week]) delete attendedMap[week]
    else attendedMap[week] = true
    const meetings = this.data.meetings.map(m => ({
      week: m.week,
      date: m.date,
      dateLabel: m.dateLabel,
      hours: m.hours,
      attended: !!attendedMap[m.week]
    }))
    const selected = meetings.filter(m => m.attended)
    this.setData({
      attendedMap,
      meetings,
      meetingSelected: selected.length,
      meetingSelectedHours: round1(selected.reduce((s, m) => s + m.hours, 0))
    })
  },
  // ========== 补报申请（老师额外安排的工作时间） ==========
  noop() {},
  openOtForm() {
    const d = new Date()
    const p = n => String(n).padStart(2, '0')
    this.setData({
      otFormVisible: true,
      otDate: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()),
      otHours: '',
      otContent: ''
    })
  },
  closeOtForm() {
    this.setData({ otFormVisible: false })
  },
  onOtDateChange(e) {
    this.setData({ otDate: e.detail.value })
  },
  onOtHoursInput(e) {
    this.setData({ otHours: e.detail.value })
  },
  onOtContentInput(e) {
    this.setData({ otContent: e.detail.value })
  },
  async submitOt() {
    const user = requireUser()
    if (!user) return
    const date = this.data.otDate
    const hours = parseFloat(this.data.otHours)
    const content = (this.data.otContent || '').trim()
    if (!date) return toast('请选择日期')
    if (!hours || hours <= 0) return toast('请填写有效的工作时长')
    if (hours > 24) return toast('工作时长不能超过 24 小时')
    if (!content) return toast('请填写工作内容')
    this.setData({ submittingOt: true })
    try {
      const data = await request('/overtime', {
        method: 'POST',
        data: { name: user.name, date: date, hours: hours, content: content }
      })
      if (data && data.ok) {
        this.setData({ otFormVisible: false })
        toast(data.msg || '提交成功，等待管理员审核', 'success')
        this.loadAll()
      } else {
        toast((data && data.msg) || '提交失败')
      }
    } catch (e) {
      toast(e.message || '提交失败')
    } finally {
      this.setData({ submittingOt: false })
    }
  },

  // 去「我的」完善个人信息
  goProfile() {
    wx.switchTab({ url: '/pages/profile/profile' })
  },

  // ========== 第一步：单独确认例会参与 ==========
  async confirmMeetings() {
    const user = requireUser()
    if (!user) return
    if (!this.data.isOpen) return toast('当前未开放工时申报')
    const meetingsAttended = {}
    Object.keys(this.data.attendedMap).forEach(k => {
      if (this.data.attendedMap[k]) meetingsAttended[k] = true
    })
    try {
      const data = await request('/worktime-claim/meetings', {
        method: 'POST',
        data: { name: user.name, meetingsAttended: meetingsAttended }
      })
      if (data && data.ok) {
        toast(data.msg || '例会参与已确认', 'success')
        this.loadAll()
      } else {
        toast((data && data.msg) || '确认失败')
      }
    } catch (e) {
      toast(e.message || '确认失败')
    }
  },

  // ========== 第二步：整体确认总工时 ==========
  async submitClaim() {
    const user = requireUser()
    if (!user) return
    const { isOpen, meetings, attendedMap } = this.data
    if (!isOpen) return toast('当前未开放工时申报')
    if (!this.data.meetingConfirmed) return toast('请先确认例会参与，再确认总工时')
    // 提交前必须先完善个人信息（银行账号 / 学号 / 联系电话）
    if (this.data.profileMissing && this.data.profileMissing.length) {
      wx.showModal({
        title: '请先完善个人信息',
        content: '还缺：' + this.data.profileMissingText + '。完善后才能提交工时申报。',
        confirmText: '去完善',
        cancelText: '再看看',
        success: res => {
          if (res.confirm) this.goProfile()
        }
      })
      return
    }
    const meetingsAttended = {}
    Object.keys(attendedMap).forEach(k => {
      if (attendedMap[k]) meetingsAttended[k] = true
    })
    try {
      const data = await request('/worktime-claim/submit', {
        method: 'POST',
        data: { name: user.name, meetingsAttended: meetingsAttended }
      })
      if (data && data.ok) {
        toast(data.msg || '申报提交成功', 'success')
        this.loadAll()
      } else if (data && data.needProfile) {
        wx.showModal({
          title: '请先完善个人信息',
          content: (data.missing && data.missing.length) ? ('还缺：' + data.missing.join('、')) : (data.msg || '请先完善个人信息'),
          confirmText: '去完善',
          cancelText: '再看看',
          success: res => {
            if (res.confirm) this.goProfile()
          }
        })
      } else {
        toast((data && data.msg) || '提交失败')
      }
    } catch (e) {
      toast(e.message || '提交失败')
    }
  }
})
