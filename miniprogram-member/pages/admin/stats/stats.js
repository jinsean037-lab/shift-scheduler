const { adminRequest, toast } = require('../../../utils/api')

// 管理员端 · 月度值班统计
// GET /api/admin/monthly-shifts?year=&month=
// 返回（已核对后端 backend/server.js）：
//   { ok, year, month,
//     period: { start, end, source },          // source: 'month' 自然月 | 'schedule' 排班周期交集
//     scheduleInfo: { scheduleStart, scheduleEnd, isConfirmed },
//     today,
//     totals: { total, completed, inProgress, missed, pending, totalHours, totalPay },
//     members: [ { name,
//                  shifts: [ { date, weekday, slotId, slotLabel, status } ],
//                  stats: { total, completed, inProgress, missed, pending, totalHours, totalPay, workDays } } ] }
// 注意：shift 里没有 day 字段，星期字段是 weekday；也没有 day 字段的 stats.workDays 才是值班天数。

const STATUS_TEXT = {
  completed: '已完成',
  supp_completed: '补签退',
  in_progress: '值班中',
  missed: '缺勤',
  today: '今天未打卡',
  pending: '未开始'
}

const STATUS_CLASS = {
  completed: 'ok',
  supp_completed: 'supp',
  in_progress: 'warn',
  missed: 'bad',
  today: 'warn',
  pending: 'none'
}

// 北京时间的今天
function beijingNow() {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  return { year: bj.getUTCFullYear(), month: bj.getUTCMonth() + 1 }
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10
}

Page({
  data: {
    year: 0,
    month: 0,
    monthLabel: '',
    periodText: '',
    today: '',
    loading: false,
    totals: {
      total: 0,
      completed: 0,
      inProgress: 0,
      missed: 0,
      pending: 0,
      totalHours: 0,
      totalPay: 0
    },
    members: []
  },

  onLoad() {
    const now = beijingNow()
    this.setData({
      year: now.year,
      month: now.month,
      monthLabel: now.year + ' 年 ' + now.month + ' 月'
    })
    return this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  prevMonth() {
    this.shiftMonth(-1)
  },

  nextMonth() {
    this.shiftMonth(1)
  },

  shiftMonth(delta) {
    let year = this.data.year
    let month = this.data.month + delta
    if (month < 1) {
      month = 12
      year = year - 1
    } else if (month > 12) {
      month = 1
      year = year + 1
    }
    this.setData({
      year: year,
      month: month,
      monthLabel: year + ' 年 ' + month + ' 月'
    })
    this.load()
  },

  toggleMember(e) {
    const index = e.currentTarget.dataset.index
    const members = this.data.members.slice()
    const item = members[index]
    if (!item) return
    const expanded = !item.expanded
    const next = {
      name: item.name,
      expanded: expanded,
      total: item.total,
      completed: item.completed,
      inProgress: item.inProgress,
      missed: item.missed,
      pending: item.pending,
      totalHours: item.totalHours,
      totalPay: item.totalPay,
      workDays: item.workDays,
      shifts: item.shifts
    }
    members[index] = next
    this.setData({ members: members })
  },

  async load() {
    const year = this.data.year
    const month = this.data.month
    if (!year || !month) return
    this.setData({ loading: true })
    try {
      const res = await adminRequest('/admin/monthly-shifts?year=' + year + '&month=' + month)
      const rawTotals = res.totals || {}
      const totals = {
        total: rawTotals.total || 0,
        completed: rawTotals.completed || 0,
        inProgress: rawTotals.inProgress || 0,
        missed: rawTotals.missed || 0,
        pending: rawTotals.pending || 0,
        totalHours: round1(rawTotals.totalHours),
        totalPay: round1(rawTotals.totalPay)
      }

      const rawMembers = res.members || []
      const members = []
      rawMembers.forEach(m => {
        const st = m.stats || {}
        const shifts = []
        const rawShifts = m.shifts || []
        rawShifts.forEach(s => {
          shifts.push({
            key: (s.date || '') + '-' + (s.slotId || ''),
            date: s.date || '',
            dateLabel: (s.date || '').slice(5).replace('-', '/'),
            weekday: s.weekday || '',
            slotLabel: s.slotLabel || s.slotId || '',
            status: s.status || 'pending',
            statusText: STATUS_TEXT[s.status] || s.status || '',
            statusClass: STATUS_CLASS[s.status] || 'none'
          })
        })
        members.push({
          name: m.name || '',
          expanded: false,
          total: st.total || 0,
          completed: st.completed || 0,
          inProgress: st.inProgress || 0,
          missed: st.missed || 0,
          pending: st.pending || 0,
          totalHours: round1(st.totalHours),
          totalPay: round1(st.totalPay),
          workDays: st.workDays || 0,
          shifts: shifts
        })
      })

      const period = res.period || {}
      let periodText = ''
      if (period.start && period.end) {
        periodText = '统计范围 ' + period.start + ' 至 ' + period.end
        if (period.source === 'schedule') periodText = periodText + '（按已确认排班周期）'
      }

      this.setData({
        totals: totals,
        members: members,
        periodText: periodText,
        today: res.today || ''
      })
    } catch (err) {
      toast((err && err.message) || '加载失败')
    }
    this.setData({ loading: false })
  }
})
