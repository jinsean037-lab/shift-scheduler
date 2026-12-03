const { request, requireUser, toast, slotLabel, getLocation, rateShift, deleteShiftRating, suppCheckout, reportOvertime } = require('../../utils/api')

function currentUserName() {
  const u = requireUser()
  return u ? u.name : ''
}

// 本地日期 YYYY-MM-DD（国内设备即北京时间）
function todayStr() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

// v7.7 忙碌程度五档（emoji 表达）
const BUSY_LEVELS = [
  { value: 1, emoji: '😌', label: '轻松', img: '/assets/pig/busy-1.png' },
  { value: 2, emoji: '😊', label: '比较轻松', img: '/assets/pig/busy-2.png' },
  { value: 3, emoji: '😐', label: '一般', img: '/assets/pig/busy-3.png' },
  { value: 4, emoji: '😫', label: '有点忙', img: '/assets/pig/busy-4.png' },
  { value: 5, emoji: '🤯', label: '忙到飞起', img: '/assets/pig/busy-5.png' }
]

function busyLevel(v) {
  const n = Math.round(Number(v) || 0)
  if (!n) return { value: 0, emoji: '—', label: '未评价', img: '' }
  return BUSY_LEVELS[Math.min(Math.max(n, 1), 5) - 1]
}

// 彩带：每次随机生成一堆小色片
const CONFETTI_COLORS = ['#F9A8B4', '#FDE68A', '#BFDBFE', '#BBF7D0', '#DDD6FE', '#FBCFE8', '#FED7AA']
function buildConfetti(count) {
  const arr = []
  for (let i = 0; i < (count || 20); i++) {
    arr.push({
      id: 'cf' + i,
      left: Math.round(Math.random() * 660) + 20,
      color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
      delay: (Math.random() * 1.8).toFixed(2),
      dur: (2.2 + Math.random() * 1.4).toFixed(2)
    })
  }
  return arr
}

Page({
  data: {
    userName: '',
    todayText: '',
    todayShifts: [],
    monthly: { shiftCount: 0, totalHours: 0, totalPay: 0, year: '', month: '' },
    // v7.3 班次评价（v7.7 星级改 emoji 表达）
    ratingTarget: null,        // 可评价的班次 { date, day, slotId, slotLabel }
    myStars: 0,                // 我已选的等级（1-5）
    myEmoji: '',               // 当前等级的 emoji
    myLabel: '',               // 当前等级的文案
    slotAvg: null,             // 该时段历史平均等级
    slotCount: 0,              // 该时段评价人数
    avgEmoji: '',              // 平均等级对应的 emoji
    busyLevels: BUSY_LEVELS,   // 五档 emoji
    myPig: '',                  // 当前等级的小猪图
    avgPig: '',                 // 平均等级的小猪图
    checkingIn: false,
    checkingOut: false,
    // v8.0 签到 / 签退合并成一个大圆钮
    checkState: 'none',        // none 无排班 / pending 待签到 / in_progress 值班中 / completed 已签退
    checkBtnImg: '/assets/pig/btn-sign-in.png',
    checkHint: '',
    // v7.9 签到 / 签退成功庆祝
    celebrate: { visible: false, img: '', title: '', sub: '' },
    confetti: [],
    // v7.6 补签退申请
    suppVisible: false,
    suppDate: '',
    suppTime: '17:30',
    suppReason: '',
    submittingSupp: false,
    // v7.6 工作补报（v8.10.4 恢复）
    // 背景：v8.4 重做「工时申报」页时，打卡页的「工作补报」按钮被换成了
    //       跳转到申报页的入口，文案也变成了「工时申报」——
    //       但「工作补报」和「工时申报」是两件事：
    //         工作补报 = 老师额外安排的额外工作时间，单次申请，走管理员审核
    //         工时申报 = 月度工时汇总申报，走 worktime-claim 流程
    //       所以这里恢复原来的补报弹窗；月度申报从底部导航「申报」进。
    otVisible: false,
    otDate: '',
    otHours: '',
    otContent: '',
    submittingOt: false
  },
  onShow() {
    const user = requireUser()
    if (!user) return
    this.setData({
      userName: user.name,
      todayText: new Date().toLocaleDateString()
    })
    this.loadToday()
    this.loadMonthlyStats()
    this.loadRating()
  },
  onPullDownRefresh() {
    this.loadToday().finally(() => wx.stopPullDownRefresh())
  },
  async loadToday() {
    const user = requireUser()
    if (!user) return
    try {
      const data = await request('/member/today-status?name=' + encodeURIComponent(user.name))
      const todayShifts = (data.shifts || []).map(s => ({
          key: (s.date || s.day) + '_' + (s.slotId || s.slot),
          day: s.day,
          date: s.date || '',
          slot: s.slotId || s.slot,
          slotLabel: s.slotLabel || slotLabel(s.slotId || s.slot),
          status: s.status || 'pending',
          statusText: s.statusText || '未签到'
        }))
      const btn = this.checkButtonState(todayShifts)
      this.setData({
        todayText: (data.date || '') + ' ' + (data.weekday || ''),
        todayShifts,
        checkState: btn.checkState,
        checkBtnImg: btn.checkBtnImg,
        checkHint: btn.checkHint
      })
    } catch (e) {
      toast(e.message || '加载失败')
    }
  },
  // v8.0：由今日班次状态算出大圆钮的样子（签到 ↔ 签退 共用一个位置）
  checkButtonState(shifts) {
    let state = 'none'
    if (shifts && shifts.length) {
      if (shifts.some(s => s.status === 'in_progress')) state = 'in_progress'
      else if (shifts.some(s => s.status === 'pending')) state = 'pending'
      else state = 'completed'
    }
    const hints = {
      none: '今天没有排班哦',
      pending: '上班打卡 · 签到后按钮自动变成签退',
      in_progress: '已签到 · 下班记得点签退',
      completed: '今天的打卡已经完成啦'
    }
    return {
      checkState: state,
      checkBtnImg: (state === 'in_progress' || state === 'completed')
        ? '/assets/pig/btn-sign-out.png'
        : '/assets/pig/btn-sign-in.png',
      checkHint: hints[state]
    }
  },
  // v7.2：本月值班次数（含补报）/ 总工时 / 预计薪酬
  async loadMonthlyStats() {
    const user = requireUser()
    if (!user) return
    try {
      const data = await request('/member/monthly-stats?name=' + encodeURIComponent(user.name))
      if (!data || !data.ok) return
      this.setData({
        monthly: {
          shiftCount: data.shiftCount || 0,
          totalHours: data.totalHours || 0,
          totalPay: data.totalPay || 0,
          year: data.year || '',
          month: data.month || ''
        }
      })
    } catch (e) {
      console.error('loadMonthlyStats', e)
    }
  },
  // v7.3：加载可评价的班次 + 我的评价 + 该时段平均等级（v7.7 星级改 emoji）
  async loadRating() {
    const user = requireUser()
    if (!user) return
    try {
      const [todayData, myData, weekData] = await Promise.all([
        request('/member/today-status?name=' + encodeURIComponent(user.name)),
        request('/member/my-ratings?name=' + encodeURIComponent(user.name)),
        request('/member/week-schedule?name=' + encodeURIComponent(user.name))
      ])
      const myRatings = myData.ratings || []
      const keyOf = t => t.date + '|' + t.day + '|' + t.slotId
      const ratedSet = {}
      myRatings.forEach(r => { ratedSet[keyOf(r)] = true })

      // 候选班次：本周我实际值过的班次（含换班/代班后的生效名单）
      const candidates = []
      const weekDays = weekData.days || []
      weekDays.forEach(d => {
        (d.slots || []).forEach(sl => {
          if ((sl.members || []).indexOf(user.name) >= 0) {
            candidates.push({ date: d.date, day: d.weekday, slotId: sl.slotId, slotLabel: sl.label || '' })
          }
        })
      })
      candidates.sort((a, b) => String(a.date).localeCompare(String(b.date)))

      // 优先级：今天的第一班 → 本周最近的未评价班次 → 本周最近的班次 → 最近一条历史评价
      const todayShifts = todayData.shifts || []
      let target = null
      if (todayShifts.length) {
        const s0 = todayShifts[0]
        target = { date: s0.date || '', day: s0.day || '', slotId: s0.slotId || s0.slot, slotLabel: s0.slotLabel || '' }
      } else {
        const unrated = candidates.filter(c => !ratedSet[keyOf(c)])
        if (unrated.length) target = unrated[unrated.length - 1]
        else if (candidates.length) target = candidates[candidates.length - 1]
        else if (myRatings.length) {
          const mine = myRatings[0]
          target = { date: mine.date, day: mine.day, slotId: mine.slotId, slotLabel: '' }
        }
      }
      let myStars = 0
      if (target) {
        const hit = myRatings.find(r => keyOf(r) === keyOf(target))
        if (hit) myStars = hit.stars || 0
      }
      const slotAverages = myData.slotAverages || {}
      const agg = target ? slotAverages[target.day + '|' + target.slotId] : null
      const myLv = busyLevel(myStars)
      const avgLv = busyLevel(agg ? agg.avg : 0)
      this.setData({
        ratingTarget: target,
        myStars: myStars,
        myEmoji: myLv.emoji,
        myLabel: myLv.label,
        myPig: myLv.img,
        slotAvg: agg ? agg.avg : null,
        slotCount: agg ? agg.count : 0,
        avgEmoji: agg ? avgLv.emoji : '',
        avgPig: agg ? avgLv.img : ''
      })
    } catch (e) {
      console.error('loadRating', e)
    }
  },
  // v7.5：重评 —— 清除当前这条评价，回到未评价状态后可重新打分
  async reRate() {
    const target = this.data.ratingTarget
    if (!target) return
    if (!this.data.myStars) { toast('还没有评价，先点表情打分'); return }
    try {
      const data = await deleteShiftRating({
        name: currentUserName(),
        date: target.date,
        day: target.day,
        slotId: target.slotId
      })
      if (data && data.ok) {
        const avgLv = busyLevel(data.slotAvg)
        this.setData({
          myStars: 0,
          myEmoji: '',
          myLabel: '',
          myPig: '',
          slotAvg: data.slotAvg,
          slotCount: data.slotCount,
          avgEmoji: data.slotAvg ? avgLv.emoji : '',
          avgPig: data.slotAvg ? avgLv.img : ''
        })
        toast(data.msg || '已清除，可重新评价')
      } else {
        toast((data && data.msg) || '清除失败')
      }
    } catch (e) {
      toast(e.message || '清除失败')
    }
  },
  // v7.7：点表情即时提交评价（1-5 级）
  async pickStar(e) {
    const stars = Number(e.currentTarget.dataset.stars)
    const target = this.data.ratingTarget
    if (!target || !stars) return
    this.setData({ myStars: stars })
    try {
      const data = await rateShift({
        name: currentUserName(),
        date: target.date,
        day: target.day,
        slotId: target.slotId,
        stars: stars
      })
      if (data && data.ok) {
        const lv = busyLevel(stars)
        const avgLv = busyLevel(data.slotAvg)
        this.setData({
          myEmoji: lv.emoji,
          myLabel: lv.label,
          myPig: lv.img,
          slotAvg: data.slotAvg,
          slotCount: data.slotCount,
          avgEmoji: data.slotAvg ? avgLv.emoji : '',
          avgPig: data.slotAvg ? avgLv.img : ''
        })
        toast(data.msg || '评价成功', 'success')
      } else {
        toast((data && data.msg) || '评价失败')
      }
    } catch (e) {
      toast(e.message || '评价失败')
    }
  },
  // ========== v7.6 补签退（忘记签退时申请，规则与网页端一致） ==========
  noop() {},
  openSuppForm() {
    this.setData({ suppVisible: true, suppDate: todayStr(), suppTime: '17:30', suppReason: '' })
  },
  closeSuppForm() {
    this.setData({ suppVisible: false })
  },
  onSuppDateChange(e) {
    this.setData({ suppDate: e.detail.value })
  },
  onSuppTimeChange(e) {
    this.setData({ suppTime: e.detail.value })
  },
  onSuppReasonInput(e) {
    this.setData({ suppReason: e.detail.value })
  },
  async submitSupp() {
    const user = requireUser()
    if (!user) return
    const { suppDate, suppTime, suppReason } = this.data
    if (!suppDate) return toast('请选择签到日期')
    if (!suppTime) return toast('请选择补签退时间')
    this.setData({ submittingSupp: true })
    try {
      const data = await suppCheckout({
        name: user.name,
        date: suppDate,
        time: suppTime,
        reason: suppReason
      })
      if (data && data.ok) {
        this.setData({ suppVisible: false })
        toast(data.msg || '补签退申请已提交，等待管理员审核', 'success')
        this.loadToday()
      } else {
        toast((data && data.msg) || '提交失败')
      }
    } catch (e) {
      toast(e.message || '提交失败')
    } finally {
      this.setData({ submittingSupp: false })
    }
  },

  // ========== v7.6 工作补报（v8.10.4 恢复） ==========
  openOtForm() {
    this.setData({ otVisible: true, otDate: todayStr(), otHours: '', otContent: '' })
  },
  closeOtForm() {
    this.setData({ otVisible: false })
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
    const { otDate, otHours, otContent } = this.data
    if (!otDate) return toast('请选择日期')
    const h = parseFloat(otHours)
    if (!h || h <= 0) return toast('请填写有效的工作时长')
    if (h > 24) return toast('工作时长不能超过 24 小时')
    if (!otContent || !otContent.trim()) return toast('请填写工作内容')
    this.setData({ submittingOt: true })
    try {
      const data = await reportOvertime({
        name: user.name,
        date: otDate,
        hours: h,
        content: otContent.trim()
      })
      if (data && data.ok) {
        this.setData({ otVisible: false })
        toast(data.msg || '补报申请已提交，等待管理员审核', 'success')
        // 补报会计入本月工时，顺手刷新一下统计
        this.loadMonthlyStats()
      } else {
        toast((data && data.msg) || '提交失败')
      }
    } catch (e) {
      toast(e.message || '提交失败')
    } finally {
      this.setData({ submittingOt: false })
    }
  },

  // ========== v8.3 工时申报：已独立成页，这里只做跳转 ==========
  goOvertime() {
    wx.reLaunch({ url: '/pages/overtime/overtime' })
  },

  // v7.9：签到 / 签退成功的小猪庆祝动画
  showCelebrate(type) {
    const cfg = type === 'checkout'
      ? { img: '/assets/pig/cheer-thanks.png', title: '辛苦啦！', sub: '今天也辛苦啦，记得好好休息' }
      : { img: '/assets/pig/cheer-go.png', title: '加油！', sub: '新的值班开始啦，打起精神～' }
    this.setData({
      celebrate: { visible: true, img: cfg.img, title: cfg.title, sub: cfg.sub },
      confetti: buildConfetti(20)
    })
    if (this._celebrateTimer) clearTimeout(this._celebrateTimer)
    this._celebrateTimer = setTimeout(() => {
      this.setData({ celebrate: { visible: false, img: '', title: '', sub: '' } })
    }, 2600)
  },

  // v8.0：大圆钮点击 —— 按当前状态决定签到还是签退
  async onRoundTap() {
    if (this.data.checkingIn || this.data.checkingOut) return
    const state = this.data.checkState
    if (state === 'pending') return this.checkin()
    if (state === 'in_progress') return this.checkout()
    if (state === 'completed') return toast('今天的打卡已经完成啦')
    toast('今天没有排班哦')
  },

  async checkin() {
    const user = requireUser()
    if (!user) return
    this.setData({ checkingIn: true })
    try {
      const loc = await getLocation()
      const data = await request('/checkin', {
        method: 'POST',
        data: { name: user.name, lat: loc.latitude, lng: loc.longitude }
      })
      toast(data.msg || (data.ok ? '签到成功' : '签到失败'), data.ok ? 'success' : 'none')
      if (data.ok) this.showCelebrate('checkin')
      this.loadToday()
    } catch (e) {
      toast(e.message || '签到失败')
    } finally {
      this.setData({ checkingIn: false })
    }
  },
  async checkout() {
    const user = requireUser()
    if (!user) return
    this.setData({ checkingOut: true })
    try {
      const loc = await getLocation()
      const data = await request('/checkout', {
        method: 'POST',
        data: { name: user.name, lat: loc.latitude, lng: loc.longitude }
      })
      if (data.ok && data.autoOvertime) {
        wx.showModal({
          title: '已自动申请补报',
          content: data.msg || '超出标准班次的工时已按加班自动提交补报申请',
          showCancel: false
        })
      } else {
        toast(data.msg || (data.ok ? '签退成功' : '签退失败'), data.ok ? 'success' : 'none')
      }
      if (data.ok) this.showCelebrate('checkout')
      this.loadToday()
    } catch (e) {
      toast(e.message || '签退失败')
    } finally {
      this.setData({ checkingOut: false })
    }
  }
})
