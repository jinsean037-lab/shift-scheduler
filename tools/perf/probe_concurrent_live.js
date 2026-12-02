// 线上并发探测：模拟小程序进页面时并发发多个请求
const https = require('https')
const BASE = process.env.PROBE_BASE || 'https://shift-scheduler-93l6.onrender.com'
const N = encodeURIComponent('施金')

const PATHS = [
  '/api/member/select-status?name=' + N,
  '/api/member/today-status?name=' + N,
  '/api/member/monthly-stats?name=' + N,
  '/api/member/week-schedule?name=' + N,
  '/api/my-shifts?name=' + N,
  '/api/member/my-ratings?name=' + N,
  '/api/worktime-claim/status'
]

function req(p) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const r = https.get(BASE + p, { timeout: 40000 }, (res) => {
      let b = ''
      res.on('data', c => { b += c })
      res.on('end', () => resolve({ p, status: res.statusCode, ms: Date.now() - t0, body: b }))
    })
    r.on('error', e => resolve({ p, status: 'ERR', ms: Date.now() - t0, body: e.message }))
    r.on('timeout', () => { r.destroy(); resolve({ p, status: 'TIMEOUT', ms: Date.now() - t0, body: '' }) })
  })
}

async function main() {
  console.log('目标: ' + BASE + '\n')
  let bad = 0
  for (let round = 1; round <= 4; round++) {
    const rs = await Promise.all(PATHS.map(p => req(p)))
    const fails = rs.filter(x => x.status !== 200)
    console.log('--- 第 ' + round + ' 轮并发 ---')
    rs.forEach(r => {
      const mark = r.status === 200 ? ' ' : '<< 失败'
      if (r.status !== 200) bad++
      console.log('  ' + String(r.status).padEnd(8) + String(r.ms).padStart(6) + 'ms  ' + r.p + '  ' + mark)
    })
    if (fails.length) {
      console.log('  首个错误响应: ' + fails[0].body.slice(0, 160))
    }
    await new Promise(r => setTimeout(r, 2500))   // 越过 2 秒 TTL，强制重新查库
  }
  console.log('\n失败请求总数: ' + bad + (bad ? '  → 线上仍在跑有 bug 的版本' : '  → 线上已修复'))
}
main()
