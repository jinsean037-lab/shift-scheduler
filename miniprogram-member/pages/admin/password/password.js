// v8.10.9 管理员端：成员密码管理
// 接口：
//   GET  /api/admin/password-reset-requests → { ok, list:[{ name, note, status, requestedAt, resolvedAt }] }
//   POST /api/admin/reset-password          ← { name, newPassword }
//   GET  /api/admin/members                 → { members:[...], adminMembers:[...] }
//
// 用途：成员在「我的 → 密码与安全」里提交「忘记密码」重置申请后，
//       管理员在这里看到申请，核验身份后生成新密码重置，并把新密码告知本人。
//
// v8.10.9 注意两点：
//   ① wx.showModal 在真机上会静默失败（v8.10.6 已踩过），
//      所以重置确认用页面内自绘的确认层，不用系统弹窗。
//   ② 成员列表接口返回的是 { members, adminMembers }，没有 ok 字段。
const { adminRequest, toast } = require('../../../utils/api')

function randomPwd() {
  // 8 位纯数字，与网页端重置密码的规则一致（成员习惯就是数字密码）
  return String(Math.floor(10000000 + Math.random() * 90000000))
}

function fmtTime(iso) {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (isNaN(t)) return String(iso).slice(0, 16).replace('T', ' ')
  const d = new Date(t + 8 * 3600 * 1000)
  const p = function (n) { return (n < 10 ? '0' : '') + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
}

Page({
  data: {
    loading: false,
    // 重置申请
    requests: [],
    pendingCount: 0,
    // 成员列表（手动重置用）
    members: [],
    memberIndex: 0,
    memberText: '',
    // 手动重置
    newPwd: randomPwd(),
    resetting: false,
    // 重置结果（要让管理员抄给成员）
    resultName: '',
    resultPwd: '',
    resultVisible: false,
    // 页面内确认层（代替 wx.showModal）
    confirmVisible: false,
    confirmName: '',
    confirmPwd: ''
  },

  onShow() {
    this.loadAll()
  },

  onPullDownRefresh() {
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
      adminRequest('/admin/password-reset-requests'),
      adminRequest('/admin/members')
    ]).then(function (res) {
      const rq = (res && res[0]) || {}
      const mb = (res && res[1]) || {}
      const list = rq.list || []
      const requests = list.map(function (r, i) {
        return {
          key: (r.name || '') + '-' + (r.requestedAt || i),
          name: r.name,
          note: r.note || '',
          status: r.status,
          statusText: r.status === 'pending' ? '待处理' : '已处理',
          pending: r.status === 'pending',
          time: fmtTime(r.requestedAt)
        }
      })
      const members = mb.members || []
      // 注意：这里必须用 self，不能用 this —— 回调是普通 function，this 不是页面实例
      const cur = String(self.data.memberText || '')
      let idx = members.indexOf(cur)
      if (idx < 0) idx = 0
      self.setData({
        requests: requests,
        pendingCount: requests.filter(function (r) { return r.pending }).length,
        members: members,
        memberIndex: idx,
        memberText: members.length ? members[idx] : '暂无成员'
      })
    }).catch(function (e) {
      toast(e.message || '加载失败')
    }).then(function () {
      self.setData({ loading: false })
    })
  },

  onMemberChange(e) {
    const idx = Number(e.detail.value) || 0
    const name = this.data.members[idx] || ''
    this.setData({ memberIndex: idx, memberText: name })
  },

  onNewPwdInput(e) {
    this.setData({ newPwd: e.detail.value })
  },

  regenPwd() {
    this.setData({ newPwd: randomPwd() })
  },

  // 处理某条重置申请：生成新密码 → 弹出页面内确认层
  handleRequest(e) {
    const name = e.currentTarget.dataset.name
    if (!name) return
    this.setData({
      confirmVisible: true,
      confirmName: name,
      confirmPwd: randomPwd()
    })
  },

  // 手动重置某个成员：校验后弹确认层
  resetMember() {
    const name = this.data.memberText
    if (!name || name === '暂无成员') return toast('请先选择成员')
    const pwd = String(this.data.newPwd || '').trim()
    if (pwd.length < 6) return toast('新密码至少6位')
    this.setData({
      confirmVisible: true,
      confirmName: name,
      confirmPwd: pwd
    })
  },

  cancelConfirm() {
    this.setData({ confirmVisible: false })
  },

  // 确认层里的空白区域点击时不要关闭弹层
  noop() {},

  // 确认执行重置
  confirmReset() {
    const name = this.data.confirmName
    const pwd = String(this.data.confirmPwd || '').trim()
    this.setData({ confirmVisible: false })
    if (!name || !pwd) return
    this.doReset(name, pwd)
  },

  doReset(name, pwd) {
    const self = this
    this.setData({ resetting: true })
    adminRequest('/admin/reset-password', {
      method: 'POST',
      data: { name: name, newPassword: pwd }
    }).then(function (r) {
      if (r && r.ok) {
        self.setData({
          resultName: name,
          resultPwd: pwd,
          resultVisible: true
        })
        toast('已重置 ' + name + ' 的密码', 'success')
        return self.loadAll()
      }
      toast((r && r.msg) || '重置失败')
    }).catch(function (e) {
      toast(e.message || '重置失败')
    }).then(function () {
      self.setData({ resetting: false })
    })
  },

  copyPwd() {
    const pwd = this.data.resultPwd
    if (!pwd) return
    wx.setClipboardData({
      data: pwd,
      success: function () { toast('新密码已复制') },
      fail: function () { toast('复制失败，请手动记录') }
    })
  },

  closeResult() {
    this.setData({ resultVisible: false })
  }
})
