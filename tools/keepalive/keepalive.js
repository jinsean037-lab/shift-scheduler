/**
 * Render 保活脚本（v8.11.2）
 * ------------------------------------------------------------------
 * 作用：定期向线上 /api/health 发 GET 请求，防止 Render 免费实例 spin-down。
 *       Render 免费实例「15 分钟没有入站 HTTP 请求」就休眠，唤醒要 ~50 秒。
 *
 * ★ 为什么必须有重试（v8.11.2 修的关键 bug）
 * ------------------------------------------------------------------
 * Render 冷启动期间，**连接会被直接 reset，而不是挂起**：
 *   - 实测第 1 次：TLS 握手前被断开（15.7s）
 *   - 实测第 2/3/4 次：21 秒左右连接被重置、错误信息为空
 *   - 等待更久后单发一次：成功，且 /api/health 返回 uptime=9
 * 也就是说：单发一次失败 ≠ 实例没醒，只是这次握手没赶上。
 * 老版本脚本单发一次就判失败，等下一个 10 分钟周期 —— 这就是「保活失效」的体感来源。
 * 现在改成：失败后等 8 秒重试，最多 5 次。
 *
 * 用法：
 *   node tools/keepalive/keepalive.js            # 前台常驻，每 10 分钟保活一轮
 *   node tools/keepalive/keepalive.js --once     # 保活一轮就退出（计划任务用这个）
 *
 * 环境变量：
 *   KEEPALIVE_URL         目标地址（默认线上 /api/health）
 *   KEEPALIVE_INTERVAL_MIN 周期分钟数（默认 10）
 *   KEEPALIVE_TRIES       单轮最多尝试次数（默认 5）
 *   KEEPALIVE_RETRY_GAP_MS 重试间隔毫秒（默认 8000）
 *
 * 日志：tools/keepalive/keepalive.log（只留最近 200 行）
 */

const https = require('https')
const http = require('http')
const fs = require('fs')
const path = require('path')

const TARGET = process.env.KEEPALIVE_URL || 'https://shift-scheduler-93l6.onrender.com/api/health'
const INTERVAL_MIN = Number(process.env.KEEPALIVE_INTERVAL_MIN || 10)
const TRIES = Number(process.env.KEEPALIVE_TRIES || 5)
const RETRY_GAP_MS = Number(process.env.KEEPALIVE_RETRY_GAP_MS || 8000)
const ONCE = process.argv.includes('--once')
const LOG_FILE = path.join(__dirname, 'keepalive.log')

function log(line) {
  const ts = new Date().toISOString()
  const text = '[' + ts + '] ' + line
  console.log(text)
  try {
    // 第一次写文件时加 UTF-8 BOM —— 否则 PowerShell 的 Get-Content 会按系统 ANSI
    // 代码页读，中文全变乱码（记事本 / VSCode 则正常）。
    if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '\uFEFF', 'utf8')
    fs.appendFileSync(LOG_FILE, text + '\n', 'utf8')
    // 只留最近 200 行，避免日志无限膨胀
    const raw = fs.readFileSync(LOG_FILE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    if (raw.length > 200) fs.writeFileSync(LOG_FILE, '\uFEFF' + raw.slice(raw.length - 200).join('\n'), 'utf8')
  } catch (e) { /* 日志写失败不影响主流程 */ }
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

function pingOnce() {
  return new Promise(function (resolve) {
    const started = Date.now()
    let url
    try {
      url = new URL(TARGET)
    } catch (e) {
      log('URL 无效: ' + TARGET)
      resolve(false)
      return
    }
    const client = url.protocol === 'http:' ? http : https
    const req = client.get(
      TARGET,
      { timeout: 60000, headers: { 'User-Agent': 'shift-scheduler-keepalive/1.2' } },
      (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => {
          const ms = Date.now() - started
          const ok = res.statusCode >= 200 && res.statusCode < 400
          log('status=' + res.statusCode + '  ' + ms + 'ms  ' + (ok ? '在线' : '异常') + '  ' + body.slice(0, 160))
          resolve(ok)
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      log('请求超时（实例可能正在冷启动唤醒）')
      resolve(false)
    })
    req.on('error', (err) => {
      log('请求失败: ' + (err && err.message ? err.message : '(连接被重置，错误信息为空)') +
          '  ' + (Date.now() - started) + 'ms')
      resolve(false)
    })
  })
}

// 一轮保活：失败后重试。冷启动期间连接会被 reset，重试才能真正把实例叫醒。
async function pingRound() {
  for (let i = 1; i <= TRIES; i++) {
    const ok = await pingOnce()
    if (ok) {
      if (i > 1) log('第 ' + i + ' 次尝试成功，实例已唤醒')
      return true
    }
    if (i < TRIES) {
      log('第 ' + i + ' 次失败，' + Math.round(RETRY_GAP_MS / 1000) + ' 秒后重试（冷启动期间连接会被重置，属正常现象）')
      await sleep(RETRY_GAP_MS)
    }
  }
  log('本轮 ' + TRIES + ' 次尝试全部失败')
  return false
}

async function main() {
  if (ONCE) {
    const ok = await pingRound()
    process.exit(ok ? 0 : 1)
  }
  log('保活已启动: ' + TARGET + '  周期 ' + INTERVAL_MIN + ' 分钟  单轮最多 ' + TRIES + ' 次尝试')
  log('Ctrl+C 退出')
  await pingRound()
  setInterval(function () { pingRound() }, INTERVAL_MIN * 60 * 1000)
}

main()
