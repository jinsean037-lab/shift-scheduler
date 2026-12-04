// v8.10.9 密码与安全页（从「我的」页进入的二级页）
//
// 两个功能，语义完全不同，界面上必须分清楚：
//   ① 修改密码：知道原密码 → 自助改。走 POST /api/change-password
//   ② 重置密码：忘了原密码 → 只能「申请」，由管理员核验后重置。
//      走 POST /api/member/password-reset-request
//
// 为什么不做成「忘了密码直接重置」：
//   这个系统没有邮箱验证码、没有短信验证码，凭什么证明你是你？
//   如果允许只填姓名就重置，任何人都能改掉别人的密码（撞库成本极低）。
//   所以走「申请 + 管理员处理」，这也是网页端已有的做法（网页端只有管理员能重置）。
const { request, requireUser, toast } = require('../../utils/api')

Page({
  data: {
    // 修改密码
    oldPassword: '',
    newPassword: '',
    confirmPassword: '',
    changing: false,
    // 重置密码申请
    resetNote: '',
    requesting: false,
    requestSent: false
  },

  onLoad() {
    this.loadRequestStatus()
  },

  // v8.10.9：进来时先看有没有待处理的申请，已提交过就别重复提交
  async loadRequestStatus() {
    const user = requireUser()
    if (!user) return
    try {
      const res = await request('/member/password-reset-request/status?name=' + encodeURIComponent(user.name))
      if (res && res.ok) {
        this.setData({ requestSent: !!res.pending })
      }
    } catch (e) {
      // 这个接口查不到不影响主流程，安静处理
    }
  },

  onOldPasswordInput(e) {
    this.setData({ oldPassword: e.detail.value })
  },
  onNewPasswordInput(e) {
    this.setData({ newPassword: e.detail.value })
  },
  onConfirmPasswordInput(e) {
    this.setData({ confirmPassword: e.detail.value })
  },
  onResetNoteInput(e) {
    this.setData({ resetNote: e.detail.value })
  },

  // 修改密码
  async changePassword() {
    const user = requireUser()
    if (!user) return
    const oldPwd = String(this.data.oldPassword || '').trim()
    const newPwd = String(this.data.newPassword || '').trim()
    const confirmPwd = String(this.data.confirmPassword || '').trim()
    if (!oldPwd) return toast('请输入原密码')
    if (newPwd.length < 6) return toast('新密码至少6位')
    if (newPwd !== confirmPwd) return toast('两次输入的新密码不一致')

    this.setData({ changing: true })
    try {
      const res = await request('/change-password', {
        method: 'POST',
        data: { name: user.name, oldPassword: oldPwd, newPassword: newPwd }
      })
      if (res && res.ok) {
        toast('密码修改成功', 'success')
        this.setData({ oldPassword: '', newPassword: '', confirmPassword: '' })
      } else {
        toast((res && res.msg) || '修改失败')
      }
    } catch (e) {
      toast(e.message || '修改失败')
    } finally {
      this.setData({ changing: false })
    }
  },

  // 提交重置申请
  async submitResetRequest() {
    const user = requireUser()
    if (!user) return
    this.setData({ requesting: true })
    try {
      const res = await request('/member/password-reset-request', {
        method: 'POST',
        data: { name: user.name, note: this.data.resetNote }
      })
      if (res && res.ok) {
        toast((res && res.msg) || '已提交', 'success')
        this.setData({ requestSent: true, resetNote: '' })
      } else {
        toast((res && res.msg) || '提交失败')
      }
    } catch (e) {
      toast(e.message || '提交失败')
    } finally {
      this.setData({ requesting: false })
    }
  }
})
