// 学院教务系统 · 课室占用看板（v8.11.2）
// ------------------------------------------------------------------
// 为什么要单独一个文件：
//   课室占用数据在教务系统上（http://202.116.92.49/LookKSInfo），
//   只在校内网可访问，而且：
//     - 网页端：浏览器直接 fetch 会被 CORS 拦，iframe 又会被「混合内容」拦；
//     - 小程序端：web-view 的业务域名要 ICP 备案，IP + http 都不符合要求。
//   所以最终采用最省事、也最稳的做法：**直接把教务系统原看板的链接给同学**，
//   在谁的设备上打开就在谁的校园网环境里访问。
//
// 小程序不能直接打开外部网页（web-view 受备案限制），所以这里的做法是：
//   复制链接 → 同学粘贴到微信/浏览器打开。
const KS_BOARD_URL = 'http://202.116.92.49/LookKSInfo'

// 复制看板链接，并提示同学去浏览器打开
function copyKsBoardLink() {
  wx.setClipboardData({
    data: KS_BOARD_URL,
    success() {
      wx.showToast({
        title: '链接已复制，粘贴到浏览器打开',
        icon: 'none',
        duration: 2600
      })
    },
    fail() {
      wx.showModal({
        title: '教务系统课室看板',
        content: '复制失败，请手动打开浏览器输入：\n' + KS_BOARD_URL,
        showCancel: false
      })
    }
  })
}

module.exports = { KS_BOARD_URL, copyKsBoardLink }
