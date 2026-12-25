const { request, requireUser, toast, slotLabel, getLocation, rateShift, deleteShiftRating, suppCheckout, reportOvertime } = require('../../utils/api')
const subscribe = require('../../utils/subscribe')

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
    todayShifts: [],          // 逐班（评价用）
    todaySegments: [],        // v8.12.0 连续两班合并后的「值班段」（打卡用）
    monthly: { shiftCount: 0, totalHours: 0, totalPay: 0, year: '', month: '' },
    // v7.3 班次评价（v7.7 星级改 emoji 表达）
    ratingTarget: null,        // 可评价的班次 { date, day, slotId, slotLabel }
    ratingOptions: [],         // v8.12.0 今天各班次（评价仍按班次分开，可切换）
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
    submittingOt: false,
    // v8.10.6 签到 / 签退后弹窗询问是否开启对应的微信提醒
    remindVisible: false,
    remindKey: '',               // 当前询问的提醒项：missedCheckout 签退提醒 / missedCheckin 签到提醒
    remindTitle: '',
    remindDesc: '',
    remindLoading: false,
    subSettings: {},              // 当前的微信提醒设置（missedCheckin / missedCheckout 等）
    remindState: {},              // 服务端判定：哪些提醒的额度已用尽，需要重新授权
    alwaysState: {}               // 微信「总是保持」状态：已勾选且允许的提醒项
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
    this.loadSubSettings()
    this.loadRemindState()
    this.loadAlwaysState()
  },
  // v8.10.8：读微信的「总是保持」状态
  // 已勾选且允许 → 之后每次打卡都能静默补额度，提醒长期可用且不打扰用户
  async loadAlwaysState() {
    const cache = await subscribe.refreshAlwaysState()
    const state = {}
    const byKey = (cache && cache.byKey) || {}
    Object.keys(byKey).forEach(function (key) { state[key] = byKey[key] })
    this.setData({ alwaysState: state })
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
          statusText: s.statusText || '未签到',
          startMin: typeof s.startMin === 'number' ? s.startMin : -1,
          endMin: typeof s.endMin === 'number' ? s.endMin : -1
        }))
      // v8.12.0：连续两班合并成一段，只签到一次、只签退一次
      // （后端还没上线的旧版本没有 segments，这里按单班兜底，功能不受影响）
      const todaySegments = (data.segments || []).length
        ? data.segments.map(s => ({
            key: s.id || ((s.date || '') + '_' + (s.slotId || '')),
            day: s.day || '',
            date: s.date || '',
            slot: s.slotId || '',
            slots: s.slotIds || [],
            slotLabel: s.slotLabel || s.label || '',
            merged: !!s.merged,
            status: s.status || 'pending',
            statusText: s.statusText || '未签到',
            startMin: typeof s.startMin === 'number' ? s.startMin : -1,
            endMin: typeof s.endMin === 'number' ? s.endMin : -1
          }))
        : this.segmentsFromShifts(todayShifts)
      const btn = this.checkButtonState(todaySegments)
      this.setData({
        todayText: (data.date || '') + ' ' + (data.weekday || ''),
        todayShifts,
        todaySegments,
        checkState: btn.checkState,
        checkBtnImg: btn.checkBtnImg,
        checkHint: btn.checkHint
      })
    } catch (e) {
      toast(e.message || '加载失败')
    }
  },
  // v8.12.0：旧版后端没有 segments 时，把单班列表兜底成「值班段」列表
  segmentsFromShifts(shifts) {
    return (shifts || []).map(s => ({
      key: s.key,
      day: s.day,
      date: s.date,
      slot: s.slot,
      slots: [s.slot],
      slotLabel: s.slotLabel,
      merged: false,
      status: s.status,
      statusText: s.statusText,
      startMin: s.startMin,
      endMin: s.endMin
    }))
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

      // v8.12.0：评价目标改成「离自己最近的一次值班」
      //   今天有多班 → 按「离现在的时间距离」最近的一班；
      //   最近那班还没评价 → 优先评价它；全都评价过了 → 展示最近的那次（可重评）。
      //   两班连排时评价仍然按班次分开（下面的 ratingOptions 就是切换用的）。
      const todayShifts = (todayData.shifts || []).map(s => ({
        date: s.date || '',
        day: s.day || '',
        slotId: s.slotId || s.slot,
        slotLabel: s.slotLabel || slotLabel(s.slotId || s.slot),
        startMin: typeof s.startMin === 'number' ? s.startMin : -1,
        endMin: typeof s.endMin === 'number' ? s.endMin : -1
      }))
      const nowMin = this.nowMinutes()
      const ranked = todayShifts.map(s => {
        const item = Object.assign({}, s)
        item.dist = this.distanceToShift(s, nowMin)
        return item
      })
      ranked.sort((a, b) => a.dist - b.dist || (a.startMin < 0 ? 0 : a.startMin) - (b.startMin < 0 ? 0 : b.startMin))

      let target = null
      if (ranked.length) {
        const unrated = ranked.filter(s => !ratedSet[keyOf(s)])
        const picked = unrated.length ? unrated[0] : ranked[0]
        target = { date: picked.date, day: picked.day, slotId: picked.slotId, slotLabel: picked.slotLabel }
      } else {
        const unrated = candidates.filter(c => !ratedSet[keyOf(c)])
        if (unrated.length) target = unrated[unrated.length - 1]
        else if (candidates.length) target = candidates[candidates.length - 1]
        else if (myRatings.length) {
          const mine = myRatings[0]
          target = { date: mine.date, day: mine.day, slotId: mine.slotId, slotLabel: '' }
        }
      }

      const slotAverages = myData.slotAverages || {}
      this._myRatings = myRatings
      this._slotAverages = slotAverages
      // 今天每一班都做成可切换的选项（两班连排时评价依旧分开）
      const options = ranked.map(s => ({
        key: keyOf(s),
        date: s.date,
        day: s.day,
        slotId: s.slotId,
        slotLabel: s.slotLabel,
        rated: !!ratedSet[keyOf(s)],
        active: false
      }))
      if (target) {
        options.forEach(o => {
          if (o.date === target.date && o.slotId === target.slotId) o.active = true
        })
      }
      this.applyRatingTarget(target, myRatings, slotAverages, options)
    } catch (e) {
      console.error('loadRating', e)
    }
  },
  // v8.12.0：把评价目标套到界面上（我的等级 + 该时段平均分）
  applyRatingTarget(target, myRatings, slotAverages, options) {
    const list = myRatings || this._myRatings || []
    const averages = slotAverages || this._slotAverages || {}
    let myStars = 0
    if (target) {
      const hit = list.find(r => r.date === target.date && r.day === target.day && r.slotId === target.slotId)
      if (hit) myStars = hit.stars || 0
    }
    const agg = target ? averages[target.day + '|' + target.slotId] : null
    const myLv = busyLevel(myStars)
    const avgLv = busyLevel(agg ? agg.avg : 0)
    this.setData({
      ratingTarget: target,
      ratingOptions: options || this.data.ratingOptions || [],
      myStars: myStars,
      myEmoji: myLv.emoji,
      myLabel: myLv.label,
      myPig: myLv.img,
      slotAvg: agg ? agg.avg : null,
      slotCount: agg ? agg.count : 0,
      avgEmoji: agg ? avgLv.emoji : '',
      avgPig: agg ? avgLv.img : ''
    })
  },
  // v8.12.0：切换要评价的班次
  switchRatingTarget(e) {
    const slotId = e.currentTarget.dataset.slot
    const options = this.data.ratingOptions || []
    const hit = options.find(o => o.slotId === slotId)
    if (!hit) return
    const target = { date: hit.date, day: hit.day, slotId: hit.slotId, slotLabel: hit.slotLabel }
    const next = options.map(o => Object.assign({}, o, { active: o.slotId === slotId }))
    this.applyRatingTarget(target, this._myRatings, this._slotAverages, next)
  },
  // v8.12.0：当前时间（分钟）
  nowMinutes() {
    const d = new Date()
    return d.getHours() * 60 + d.getMinutes()
  },
  // v8.12.0：班次与「现在」的时间距离（0 = 正在进行）
  distanceToShift(shift, nowMin) {
    const st = shift.startMin
    const en = shift.endMin
    if (st < 0 || en < 0) return 9999
    if (nowMin >= st && nowMin <= en) return 0
    if (nowMin < st) return st - nowMin
    return nowMin - en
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

  // ========== v8.10.6 签到 / 签退后询问开启微信提醒 ==========
  // 背景：微信「一次性订阅消息」额度用一次少一次，需要在打卡时顺手重新授权。
  //       用户签到后 → 问要不要开「签退提醒」；签退后 → 问要不要开「签到提醒」。
  // 注意：wx.requestSubscribeMessage 必须写在用户点击事件的同步回调里，
  //      一旦中间有 await / setTimeout 就会丢失手势上下文，所以这里用页面内自绘弹层
  //      （不用 wx.showModal），且 requestSubscribeMessage 直接在 bindtap 里调用。
  REMIND_META: {
    missedCheckout: {
      title: '开启签退提醒？',
      desc: '下班时用微信提醒你签退，不用担心忘记打卡。',
      titleReauth: '签退提醒需要重新授权',
      descReauth: '上一次的微信提醒额度已经用完了，重新授权后到点才会收到提醒。'
    },
    missedCheckin: {
      title: '开启签到提醒？',
      desc: '上班时段开始前用微信提醒你签到，别漏打卡。',
      titleReauth: '签到提醒需要重新授权',
      descReauth: '上一次的微信提醒额度已经用完了，重新授权后到点才会收到提醒。'
    }
  },
  // 打卡成功后询问（延迟一点，等庆祝动画放完再弹，避免两层遮罩打架）
  scheduleRemind(key) {
    if (this._remindTimer) clearTimeout(this._remindTimer)
    this._remindTimer = setTimeout(() => {
      this._remindTimer = null
      // 弹之前先拉一次最新状态：额度可能刚刚在服务端被标记为用尽
      this.loadRemindState().then(() => this.askRemind(key))
    }, 2800)
  },
  onUnload() {
    if (this._remindTimer) { clearTimeout(this._remindTimer); this._remindTimer = null }
    if (this._celebrateTimer) clearTimeout(this._celebrateTimer)
  },
  // 读取当前提醒设置（用于判断是否已开启过）
  async loadSubSettings() {
    const user = requireUser()
    if (!user) return
    try {
      const data = await request('/member/wechat-subscription?name=' + encodeURIComponent(user.name))
      const s = (data && data.settings) || {}
      this.setData({ subSettings: s })
    } catch (e) {
      console.error('loadSubSettings', e)
    }
  },
  // v8.10.7：读服务端判定 —— 提醒额度是否已用尽
  // 只有额度真的用尽（微信返回 43101）才需要提示用户重新授权，
  // 否则提醒照常发出去，不打扰用户。
  async loadRemindState() {
    const user = requireUser()
    if (!user) return
    try {
      const data = await request('/member/wechat-reminder-state?name=' + encodeURIComponent(user.name))
      this.setData({ remindState: (data && data.needReauth) || {} })
    } catch (e) {
      console.error('loadRemindState', e)
    }
  },
  // 打卡成功后询问
  // v8.10.8 规则（在 v8.10.7 基础上加了「总是保持」这一档）：
  //   ① 已勾「总是保持以上选择」→ 额度会在打卡时自动补上，永远不用再问 → 不弹
  //   ② 服务端说额度已用尽且没勾「总是保持」→ 必须提示重新授权（否则提醒就停了）
  //   ③ 从来没开启过这个提醒 → 提示一次让他开启
  //   ④ 其余情况（已开启且额度充足）→ 绝对不弹
  askRemind(key) {
    const meta = this.REMIND_META[key]
    if (!meta) return
    // ① 已勾「总是保持」→ 静默补额度机制在跑，不打扰
    if ((this.data.alwaysState || {})[key] === 'accept') return
    const declinedKey = 'remindDeclined_' + key
    try {
      if (wx.getStorageSync(declinedKey) === todayStr()) return
    } catch (e) { /* ignore */ }
    const state = this.data.remindState || {}
    const sub = this.data.subSettings || {}
    const needReauth = state[key] === true
    const everEnabled = sub[key] !== false
    // ④ 已开启 + 额度充足 → 不打扰
    if (!needReauth && everEnabled) return
    // ② 需要重新授权 → 换个说法，让用户知道为什么要点
    const title = needReauth ? meta.titleReauth : meta.title
    const desc = needReauth ? meta.descReauth : meta.desc
    this.setData({
      remindVisible: true,
      remindKey: key,
      remindTitle: title,
      remindDesc: desc
    })
  },
  // 点遮罩 = 单纯收起（不记录「今天已拒绝」，下次打卡还会问）
  closeRemind() {
    if (this.data.remindLoading) return
    this.setData({ remindVisible: false, remindKey: '' })
  },
  // 「暂不开启」
  onRemindSkip() {
    const key = this.data.remindKey
    if (key) {
      try { wx.setStorageSync('remindDeclined_' + key, todayStr()) } catch (e) { /* ignore */ }
    }
    this.setData({ remindVisible: false, remindKey: '' })
    toast('可在「我的 → 消息提醒」里随时开启')
  },
  // 「开启提醒」—— 必须同步调用 wx.requestSubscribeMessage
  onRemindEnable() {
    if (this.data.remindLoading) return
    const key = this.data.remindKey
    const meta = this.REMIND_META[key]
    if (!key || !meta) return
    const app = (function () { try { return getApp() || null } catch (e) { return null } })()
    const allIds = (app && app.globalData && app.globalData.subscribeTemplateIds) || {}
    const templateId = allIds[key]
    if (!templateId) {
      this.setData({ remindVisible: false, remindKey: '' })
      toast('模板 ID 尚未配置')
      return
    }
    // 关键：wx.requestSubscribeMessage 必须在用户手势的同步回调里调用，
    //      前面不能有 await / Promise / setTimeout，否则微信会报
    //      「requestSubscribeMessage:fail can only be invoked by user tap action」。
    //      setData 是同步的（只更新数据，不 await），不影响手势上下文。
    this.setData({ remindLoading: true })
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: (res) => {
        this.setData({ remindVisible: false, remindKey: '', remindLoading: false })
        // v8.10.8：把授权结果记进本地缓存（用户可能刚勾了「总是保持」）
        subscribe.applySubscribeResult(res)
        const r = res[templateId]
        if (r === 'accept') {
          this.saveSubSetting(key, true, res, [key])
          // 引导用户勾「总是保持以上选择，不再询问」—— 勾了之后系统每次打卡都会
          // 自动补额度，提醒能长期送达且不再打扰。这是解决「额度用一次少一次」的关键。
          wx.showModal({
            title: '提醒已开启',
            content: '建议在微信弹窗左下角勾选「总是保持以上选择，不再询问」。\n勾选后每次打卡系统会自动补上提醒额度，到点照样能收到通知，也不会再弹窗打扰你。',
            confirmText: '知道了',
            showCancel: false
          })
        } else if (r === 'ban') {
          // 被「禁止」= 用户在微信里关了这类消息，关掉服务端开关
          this.saveSubSetting(key, false, res)
          toast('订阅已被关闭，请到「设置 → 订阅消息」里恢复')
        } else if (r === 'reject') {
          // 只是这一次没点同意，不改服务端开关，避免提醒被永久关掉
          this.saveSubSetting(key, null, res)
          toast('未同意本次订阅，这次不会推送提醒')
        } else {
          this.saveSubSetting(key, null, res)
          toast('未完成授权，提醒未开启')
        }
      },
      fail: (err) => {
        this.setData({ remindVisible: false, remindKey: '', remindLoading: false })
        const msg = (err && err.errMsg) || ''
        if (msg.indexOf('refuse') >= 0) {
          toast('订阅授权额度已用尽，需重新授权')
        } else if (msg.indexOf('ban') >= 0) {
          toast('订阅已被关闭，请到「设置 → 订阅消息」里恢复')
        } else {
          toast('授权未完成：' + (msg || '请稍后重试'))
        }
      }
    })
  },
  // 保存提醒开关到服务器（后端 normalize 会覆盖式写入，所以先取回现有设置再合并）
  // on 传 null 表示不改这个开关，只更新 subscribeResult
  // granted 传本轮新授权成功的提醒项，后端会清掉对应的「额度用尽」标记
  async saveSubSetting(key, on, subscribeResult, granted) {
    const user = requireUser()
    if (!user) return
    try {
      const cur = await request('/member/wechat-subscription?name=' + encodeURIComponent(user.name))
      const base = (cur && cur.settings) || {}
      const merged = Object.assign({}, base)
      if (on !== null && on !== undefined) merged[key] = on
      merged.subscribeResult = Object.assign({}, base.subscribeResult || {}, subscribeResult || {})
      // v8.10.8：把「已勾总是保持」的模板上报 —— 后端据此不再提示该成员重新授权
      const alwaysAllow = Object.assign({}, base.alwaysAllow || {})
      const always = this.data.alwaysState || {}
      Object.keys(always).forEach(function (k) {
        if (always[k] === 'accept') alwaysAllow[k] = true
      })
      await request('/member/wechat-subscription', {
        method: 'PUT',
        data: { name: user.name, settings: merged, granted: granted || [], alwaysAllow: alwaysAllow }
      })
      if (on !== null && on !== undefined) {
        const next = Object.assign({}, this.data.subSettings || {})
        next[key] = on
        this.setData({ subSettings: next })
      }
      // 授权成功 → 额度已补上，本地也不用再提示重新授权了
      if (Array.isArray(granted) && granted.length) {
        const st = Object.assign({}, this.data.remindState || {})
        granted.forEach(function (k) { st[k] = false })
        this.setData({ remindState: st })
      }
    } catch (e) {
      console.error('saveSubSetting', e)
      toast('提醒设置保存失败：' + ((e && e.message) || '请稍后重试'))
    }
  },

  // ========== v7.9 签到 / 签退成功的小猪庆祝动画 ==========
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
  //
  // v8.10.8：这里同时承担「静默补额度」的职责。
  //   用户一旦在授权弹窗里勾了「总是保持以上选择，不再询问」，
  //   之后每次调 wx.requestSubscribeMessage 都不再弹面板、默认按「允许」处理，
  //   每调一次自动 +1 条额度 —— 于是提醒可以长期稳定送达，且完全不打扰用户。
  //   补哪条额度：签到时补「签到提醒」（missedCheckin），
  //   签退时补「签退提醒」（missedCheckout）—— 1:1 刚好对上消耗。
  //
  // ⚠️ requestSubscribeMessage 必须在用户手势的同步调用栈里调用，
  //    所以这里必须在任何 await 之前发起。
  onRoundTap() {
    if (this.data.checkingIn || this.data.checkingOut) return
    const state = this.data.checkState
    if (state === 'pending') {
      this.topUpQuota('missedCheckin')
      return this.checkin()
    }
    if (state === 'in_progress') {
      this.topUpQuota('missedCheckout')
      return this.checkout()
    }
    if (state === 'completed') return toast('今天的打卡已经完成啦')
    toast('今天没有排班哦')
  },

  // 静默补一条订阅额度（只对已勾「总是保持」且允许的模板生效）
  // 必须在用户手势的同步栈里调用 —— 不要加 await
  topUpQuota(key) {
    const self = this
    subscribe.requestTopUp([key], function (accepted) {
      if (!accepted.length) return
      // 只有服务端说「额度用尽」时才需要通知后端清标记 —— 其余情况不必写库
      const state = self.data.remindState || {}
      if (state[key] === true) {
        self.saveSubSetting(key, null, null, accepted)
      }
    })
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
      if (data.ok) {
        this.showCelebrate('checkin')
        // 签到后询问是否开启「签退提醒」（等庆祝动画过去再弹）
        this.scheduleRemind('missedCheckout')
      }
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
      if (data.ok) {
        this.showCelebrate('checkout')
        // 签退后询问是否开启「签到提醒」
        this.scheduleRemind('missedCheckin')
      }
      this.loadToday()
    } catch (e) {
      toast(e.message || '签退失败')
    } finally {
      this.setData({ checkingOut: false })
    }
  }
})
