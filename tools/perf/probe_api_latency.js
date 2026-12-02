/**
 * 线上接口耗时自测
 * ------------------------------------------------------------------
 * 用途：push 部署后，量一下线上各接口的真实耗时，确认优化是否生效。
 *
 * 用法：
 *   node tools/perf/probe_api_latency.js
 *
 * 关注三个数：
 *   1. /api/health 连打 5 次 —— 应该稳定在几百毫秒（说明服务是热的）
 *   2. 业务接口单次耗时 —— 优化后应该在 100ms 上下（原来 500~1700ms）
 *   3. 并发 3 个业务请求的总耗时 —— 应该接近单个请求的耗时
 */

const https = require('https')

const BASE = process.env.PROBE_BASE || 'https://shift-scheduler-93l6.onrender.com'

function get(path, method = 'GET') {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const req = https.request(BASE + path, { method, timeout: 30000 }, (res) => {
      let n = 0
      res.on('data', (c) => { n += c.length })
      res.on('end', () => resolve({ path, status: res.statusCode, ms: Date.now() - t0, bytes: n }))
    })
    req.on('error', (e) => resolve({ path, status: 'ERR', ms: Date.now() - t0, bytes: 0, err: e.message }))
    req.on('timeout', () => { req.destroy(); resolve({ path, status: 'TIMEOUT', ms: Date.now() - t0, bytes: 0 }) })
  })
}

async function main() {
  const name = encodeURIComponent(process.env.PROBE_NAME || '施金')
  const paths = [
    '/api/health',
    '/api/config',
    '/api/member/today-status?name=' + name,
    '/api/member/monthly-stats?name=' + name,
    '/api/member/week-schedule?name=' + name,
    '/api/member/my-ratings?name=' + name,
    '/api/my-shifts?name=' + name,
    '/api/member/select-status?name=' + name
  ]

  console.log('目标: ' + BASE)
  console.log('\n--- 单次测量（顺序） ---')
  for (const p of paths) {
    const r = await get(p)
    console.log(String(r.status).padEnd(8), String(r.ms).padStart(6) + 'ms', String(r.bytes).padStart(7) + 'B', p)
  }

  console.log('\n--- /api/health 连续 5 次 ---')
  for (let i = 0; i < 5; i++) {
    const r = await get('/api/health')
    console.log(String(r.status).padEnd(8), String(r.ms).padStart(6) + 'ms', 'health#' + (i + 1))
  }

  console.log('\n--- 并发 3 个业务请求（模拟页面 onShow） ---')
  const t0 = Date.now()
  const rs = await Promise.all([
    get('/api/member/today-status?name=' + name),
    get('/api/member/monthly-stats?name=' + name),
    get('/api/member/my-ratings?name=' + name)
  ])
  rs.forEach(r => console.log(String(r.status).padEnd(8), String(r.ms).padStart(6) + 'ms', r.path))
  console.log('并发总耗时: ' + (Date.now() - t0) + 'ms')
}

main()
