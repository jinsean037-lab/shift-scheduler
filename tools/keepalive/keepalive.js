/**
 * Render 保活脚本（免费实例防休眠）
 * ------------------------------------------------------------------
 * 作用：每 10 分钟向线上 /api/health 发一次 GET 请求。
 *       Render 免费实例在「15 分钟没有入站 HTTP 请求」时会休眠，
 *       外部请求是唯一能阻止休眠的方式（Render 自带的健康检查不算）。
 *
 * 用法：
 *   node tools/keepalive/keepalive.js            # 前台常驻运行
 *   node tools/keepalive/keepalive.js --once     # 只打一次，检查是否已在线
 *
 * 说明：
 *   - 走 Windows 计划任务常驻即可（见 keepalive-task.bat）
 *   - 需要你的电脑保持开机且不睡眠
 *   - 更好的方案是用 cron-job.org / UptimeRobot 做云端保活，电脑关了也不影响
 */

const https = require('https')
const http = require('http')

const TARGET = process.env.KEEPALIVE_URL || 'https://shift-scheduler-93l6.onrender.com/api/health'
const INTERVAL_MIN = Number(process.env.KEEPALIVE_INTERVAL_MIN || 10)
const ONCE = process.argv.includes('--once')

function ping() {
  return new Promise((resolve) => {
    const started = Date.now()
    let url
    try {
      url = new URL(TARGET)
    } catch (e) {
      console.log('[keepalive] URL 无效: ' + TARGET)
      resolve(false)
      return
    }
    const client = url.protocol === 'http:' ? http : https
    const req = client.get(
      TARGET,
      { timeout: 30000, headers: { 'User-Agent': 'shift-scheduler-keepalive/1.0' } },
      (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => {
          const ms = Date.now() - started
          const ok = res.statusCode >= 200 && res.statusCode < 400
          console.log(
            '[keepalive] ' + new Date().toISOString() + '  status=' + res.statusCode +
            '  ' + ms + 'ms  ' + (ok ? '在线' : '异常') + '  ' + body.slice(0, 120)
          )
          resolve(ok)
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      console.log('[keepalive] ' + new Date().toISOString() + '  请求超时（实例可能正在冷启动唤醒）')
      resolve(false)
    })
    req.on('error', (err) => {
      console.log('[keepalive] ' + new Date().toISOString() + '  请求失败: ' + err.message)
      resolve(false)
    })
  })
}

async function main() {
  if (ONCE) {
    const ok = await ping()
    process.exit(ok ? 0 : 1)
  }
  console.log('[keepalive] 保活已启动: ' + TARGET + '  间隔 ' + INTERVAL_MIN + ' 分钟')
  console.log('[keepalive] Ctrl+C 退出')
  await ping()
  setInterval(ping, INTERVAL_MIN * 60 * 1000)
}

main()
