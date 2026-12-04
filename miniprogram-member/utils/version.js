// 小程序端版本信息
// 用途：在「我的」页显示当前运行的版本号与构建时间。
// 排查线上问题时，第一件事就是确认用户跑的到底是哪一份代码 ——
// 小程序有多个环境（开发者工具预览 / 体验版 / 线上版），
// 版本号能立刻区分「代码没更新」还是「代码更新了但数据不对」。
const VERSION = 'v8.10.6'
const BUILD_TIME = '2026-12-04 18:40'
// 这里不放 commit hash：commit 里包含本文件，自引用会每次提交都对不上。
// 真正的提交号用 git log 查（分支 v6.0）。
const GIT = 'branch v6.0'

module.exports = { VERSION, BUILD_TIME, GIT }
