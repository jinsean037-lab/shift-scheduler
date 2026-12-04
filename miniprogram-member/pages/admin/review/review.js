// 管理员端：补报 / 补签退审核
// 接口（后端 backend/server.js 已核对的真实字段）：
//   GET  /api/overtime                  → { ok, list:[{ id,name,date,hours,content,status,source,createdAt }] }（不带 name 即全部）
//   POST /api/admin/overtime/approve    ← { id, action:'approve'|'reject' }
//   POST /api/admin/overtime/reopen     ← { id }
//   GET  /api/supp-checkouts            → { ok, list:[{ id,name,date,time,reason,status,createdAt,comment }] }（需管理员 token）
//   PUT  /api/supp-checkout/:id/review  ← { action:'approve'|'reject', comment }

const { adminRequest, request, toast } = require('../../../utils/api')

const OT_STATUS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '未通过'
}

const SUPP_STATUS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '未通过'
}

Page({
  data: {
    tab: 'overtime',
    loading: false,
    busyId: '',
    // 统计
    pendingOt: 0,
    pendingSupp: 0,
    pendingTotal: 0,
    // 补报
    overtimes: [],
    // 补签退
    suppCheckouts: []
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

  onTabChange(e) {
    this.setData({ tab: e.currentTarget.dataset.tab })
  },

  loadAll() {
    const self = this
    this.setData({ loading: true })
    return Promise.all([
      request('/overtime'),
      adminRequest('/supp-checkouts')
    ]).then(function (res) {
      const otRes = res[0] || {}
      const suppRes = res[1] || {}
      // v8.10.6：只显示「待审核」的
      // 已处理的（通过 / 未通过 / 已撤回）请到网页端查看或操作撤回，
      // 小程序端只承担「处理待办」这一件事，列表清爽很多。
      const rawOt = (otRes.list || []).filter(function (o) {
        return (o.status || 'pending') === 'pending'
      })
      const rawSupp = (suppRes.list || []).filter(function (c) {
        return (c.status || 'pending') === 'pending'
      })

      const overtimes = rawOt.map(function (o) {
        const status = o.status || 'pending'
        return {
          id: o.id,
          name: o.name || '',
          date: o.date || '',
          dateLabel: String(o.date || '').slice(0, 10),
          hours: Number(o.hours) || 0,
          content: o.content || '',
          status: status,
          statusText: OT_STATUS[status] || status,
          isAuto: o.source === 'auto_checkout_overtime',
          createdAt: o.createdAt ? String(o.createdAt).slice(0, 16).replace('T', ' ') : ''
        }
      })

      const suppCheckouts = rawSupp.map(function (c) {
        const status = c.status || 'pending'
        return {
          id: c.id,
          name: c.name || '',
          date: c.date || '',
          dateLabel: String(c.date || '').slice(0, 10),
          time: c.time || '',
          reason: c.reason || '',
          comment: c.comment || '',
          commentDraft: '',
          status: status,
          statusText: SUPP_STATUS[status] || status,
          createdAt: c.createdAt ? String(c.createdAt).slice(0, 16).replace('T', ' ') : ''
        }
      })

      const pendingOt = overtimes.filter(function (o) { return o.status === 'pending' }).length
      const pendingSupp = suppCheckouts.filter(function (c) { return c.status === 'pending' }).length

      self.setData({
        overtimes: overtimes,
        suppCheckouts: suppCheckouts,
        pendingOt: pendingOt,
        pendingSupp: pendingSupp,
        pendingTotal: pendingOt + pendingSupp
      })
    }).catch(function (e) {
      toast((e && e.message) || '加载失败')
    }).then(function () {
      self.setData({ loading: false })
    })
  },

  // ========== 工作补报审核 ==========
  reviewOvertime(e) {
    const ds = e.currentTarget.dataset
    const id = ds.id
    const action = ds.action
    if (!id || !action) return
    const self = this
    const isApprove = action === 'approve'
    wx.showModal({
      title: isApprove ? '通过补报' : '拒绝补报',
      content: isApprove ? '通过后该补报会计入工时，确定通过吗？' : '确定拒绝这条补报申请吗？',
      confirmText: isApprove ? '通过' : '拒绝',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ busyId: id })
        adminRequest('/admin/overtime/approve', {
          method: 'POST',
          data: { id: id, action: action }
        }).then(function (r) {
          if (r && r.ok) {
            toast((r && r.msg) || (isApprove ? '已通过' : '已拒绝'), 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '操作失败')
        }).catch(function (err) {
          toast((err && err.message) || '操作失败')
        }).then(function () {
          self.setData({ busyId: '' })
        })
      }
    })
  },

  reopenOvertime(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    const self = this
    wx.showModal({
      title: '撤回重审',
      content: '撤回后这条补报会重新回到「待审核」，确定继续吗？',
      confirmText: '撤回',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ busyId: id })
        adminRequest('/admin/overtime/reopen', {
          method: 'POST',
          data: { id: id }
        }).then(function (r) {
          if (r && r.ok) {
            toast((r && r.msg) || '已撤回，可重新审核', 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '操作失败')
        }).catch(function (err) {
          toast((err && err.message) || '操作失败')
        }).then(function () {
          self.setData({ busyId: '' })
        })
      }
    })
  },

  // ========== 补签退审核 ==========
  onSuppCommentInput(e) {
    const id = e.currentTarget.dataset.id
    const value = e.detail.value
    const list = this.data.suppCheckouts.map(function (c) {
      if (c.id !== id) {
        return {
          id: c.id, name: c.name, date: c.date, dateLabel: c.dateLabel,
          time: c.time, reason: c.reason, comment: c.comment, commentDraft: c.commentDraft,
          status: c.status, statusText: c.statusText, createdAt: c.createdAt
        }
      }
      return {
        id: c.id, name: c.name, date: c.date, dateLabel: c.dateLabel,
        time: c.time, reason: c.reason, comment: c.comment, commentDraft: value,
        status: c.status, statusText: c.statusText, createdAt: c.createdAt
      }
    })
    this.setData({ suppCheckouts: list })
  },

  reviewSuppCheckout(e) {
    const ds = e.currentTarget.dataset
    const id = ds.id
    const action = ds.action
    if (!id || !action) return
    const self = this
    const isApprove = action === 'approve'
    const list = this.data.suppCheckouts || []
    const target = list.filter(function (c) { return c.id === id })[0]
    const comment = target ? String(target.commentDraft || '').trim() : ''
    wx.showModal({
      title: isApprove ? '通过补签退' : '拒绝补签退',
      content: isApprove
        ? '通过后会补录一条该日期的签退记录，确定通过吗？'
        : '确定拒绝这条补签退申请吗？',
      confirmText: isApprove ? '通过' : '拒绝',
      cancelText: '取消',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ busyId: id })
        adminRequest('/supp-checkout/' + encodeURIComponent(id) + '/review', {
          method: 'PUT',
          data: { action: action, comment: comment }
        }).then(function (r) {
          if (r && r.ok) {
            toast((r && r.msg) || (isApprove ? '已通过' : '已拒绝'), 'success')
            return self.loadAll()
          }
          toast((r && r.msg) || '操作失败')
        }).catch(function (err) {
          toast((err && err.message) || '操作失败')
        }).then(function () {
          self.setData({ busyId: '' })
        })
      }
    })
  }
})
