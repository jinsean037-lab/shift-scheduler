const express = require('express')
const path = require('path')
const crypto = require('crypto')
const dns = require('dns')
const { MongoClient } = require('mongodb')
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  WidthType, AlignmentType, HeadingLevel, BorderStyle, ShadingType
} = require('docx')
// v5.0 邮件模块
const nodemailer = require('nodemailer')
// v7.1 工时名单导出（xlsx）
const ExcelJS = require('exceljs')
// v8.11 课室占用看板抓取（岭南学院综合信息管理系统）
const ksBoard = require('./ks-board')

// ========== 工时名单导出配置（v7.1）============
// 模板文件：backend/templates/roster-template.xlsx
//   表头：姓名 | 学号 | 岗位类型 | 岗位名称 | 申报工时
//   第 2 行是模板示例行（红色字体 = 待填写占位），导出时复用为数据行样式
const ROSTER_TEMPLATE_PATH = path.join(__dirname, 'templates', 'roster-template.xlsx')
const ROSTER_POST_TYPE = '固定岗'
const ROSTER_POST_NAME = '学工部103学生助理'

// ========== SMTP 配置（v5.0）============
// 163 SMTP：smtp.163.com:465 (SSL)。授权码从环境变量读，本地默认值便于开发。
const SMTP_HOST   = process.env.SMTP_HOST   || 'smtp.163.com'
const SMTP_PORT   = parseInt(process.env.SMTP_PORT || '465', 10)
const SMTP_SECURE = process.env.SMTP_SECURE !== 'false'  // 默认 SSL
const SMTP_USER   = process.env.SMTP_USER   || ''
const SMTP_PASS   = process.env.SMTP_PASS   || ''
const SMTP_FROM_NAME = process.env.SMTP_FROM_NAME || '中山大学岭南学院学工办'
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || SMTP_FROM_NAME
const WECHAT_MINI_APPID = process.env.WECHAT_MINI_APPID || ''
const WECHAT_MINI_SECRET = process.env.WECHAT_MINI_SECRET || ''
const WECHAT_TEMPLATE_IDS = {
  shiftSwap: process.env.WECHAT_TEMPLATE_SHIFT_SWAP || 'sUpPazzV67bnvZAaeHMOYznai9GOZ_TRLL2dJYrfBuM',
  shiftSubstitute: process.env.WECHAT_TEMPLATE_SHIFT_SUBSTITUTE || '6hP43mHFnHj9yHLgClg8YMlDFW31YqTtBxYf7CUxkW8',
  missedCheckout: process.env.WECHAT_TEMPLATE_MISSED_CHECKOUT || 'tAPP0R-7ZnsS5NshiCLGfKEgpN6YXlguQBI494uo7_w',
  missedCheckin: process.env.WECHAT_TEMPLATE_MISSED_CHECKIN || 'Fq6xyq1ox9iIs8xo8LCbql9Ek-2wC_sZryVOrY3XWaI'
}
const WECHAT_MINIPROGRAM_STATE = process.env.WECHAT_MINIPROGRAM_STATE || 'trial'

let wechatAccessToken = ''
let wechatAccessTokenExpiresAt = 0

try {
  dns.setDefaultResultOrder('ipv4first')
} catch (_) {}

// ========== MongoDB 连接 ==========
const MONGO_URI = process.env.MONGO_URI || 'mongodb://1327446407_db_user:<db_password>@ac-1pkoj3t-shard-00-00.mdoh4fq.mongodb.net:27017,ac-1pkoj3t-shard-00-01.mdoh4fq.mongodb.net:27017,ac-1pkoj3t-shard-00-02.mdoh4fq.mongodb.net:27017/?ssl=true&replicaSet=atlas-fvozf6-shard-0&authSource=admin&appName=Cluster0'
const DB_NAME = 'shift-scheduler'
const COLLECTION_NAME = 'store'

let dbClient = null
let storeCollection = null

// v8.9 冷启动优化：先 listen 再连 MongoDB
// 原因：MongoDB Atlas 免费集群自身也会休眠（空闲后约 1 分钟不查询即冷启动，
//       重新唤醒要几秒~几十秒）。原来的写法「先 await connectMongo() 再 listen」
//       会让端口在这段时间完全没打开 —— Render 健康检查一直等到超时，
//       客户端才开始重试，用户就看到漫长的「服务唤醒中」。
// 现在：端口立刻可用（/api/health 能秒回），MongoDB 在后台连；
//       业务接口在数据库就绪前会等待 dbReady（见 readStore 的等待逻辑）。
let dbReady = false
let dbReadyPromise = null

function waitForDb() {
  if (dbReady) return Promise.resolve()
  if (dbReadyPromise) return dbReadyPromise
  return new Promise(resolve => { dbReadyPromise = resolve })
}

// ========== 默认成员数据（首次启动 / 数据库为空时使用）==========
const DEFAULT_MEMBERS = (process.env.DEFAULT_MEMBERS ||
  '赫敏然,吴卓泓,周子曦,施金,蔡心玥,冯一诺,刘锐曦,罗璐,周田,张新源,马衍茹,邹绪扬,熊卓然,方悠,黄畅锋,孙歌瑶,王梓豪,姚雅洁,陈宇涵,彭德东,王润橦').split(',')

const DEFAULT_PASSWORDS = {
  '赫敏然': '77893457', '吴卓泓': '85630183', '周子曦': '65103265', '施金': '81621329', '蔡心玥': '85481151',
  '冯一诺': '88137988', '刘锐曦': '82034008', '罗璐': '76813401', '周田': '65989126', '张新源': '58175831',
  '马衍茹': '91998599', '邹绪扬': '29822335', '熊卓然': '85197554', '方悠': '58101585', '黄畅锋': '15470436',
  '孙歌瑶': '81680381', '王梓豪': '49907581', '姚雅洁': '35122532', '陈宇涵': '07342267', '彭德东': '62375667',
  '王润橦': '11176906'
}

// 默认 store 结构
function defaultStore() {
  return {
    timeSlots: [
      { id: 'am1', label: '8:00-10:00', period: '上午' },
      { id: 'am2', label: '10:00-12:00', period: '上午' },
      { id: 'pm1', label: '14:30-16:00', period: '下午' },
      { id: 'pm2', label: '16:00-17:30', period: '下午' }
    ],
    days: ['周一', '周二', '周三', '周四', '周五'],
    maxPerSlot: 1,
    startTime: null,
    scheduleStart: null,
    scheduleEnd: null,
    members: [...DEFAULT_MEMBERS],
    passwords: { ...DEFAULT_PASSWORDS },
    schedule: {},
    scheduleTime: {},
    waitlist: [],
    cancelRequests: [],
    shiftSwapRequests: [],
    shiftSwapOverrides: [],
    checkins: [],
    overtimes: [],
    confirmedPeriods: [],
    // 工时申报
    workTimeClaim: {
      year: null,
      month: null,
      isOpen: false,
      submissions: {} // { '王梓豪': { name, bankAccount, department, studentId, dorm, phone, totalHours, totalPay, submittedAt, meetingsAttended } }
    },
    // 2026-07-02 新增：每周例会定义（按月键存储）
    // { '2026-07': { weeks: [{ week: 1, date: '2026-07-08', hours: 0.5 }, ...] } }
    // hours=0 表示本次例会无工时但仍然显示在成员勾选列表里
    meetings: {},
    // v5.0 邮件模块
    emailLogs: [],        // { at, to, subject, status, error?, messageId? } 最新 200 条
    // 成员邮箱字段：旧数据从 {name:'xxx', password:'yyy'} 升级后会读 members[name].email
    // 值班搭子留言
    partnerMessages: [],
    suppCheckouts: [],
    memberEmails: {},
    passwordResetRequests: [],   // v8.10.9 成员「忘记密码」重置申请
    memberProfiles: {},
    wechatSubscriptions: {},
    adminMembers: [],
    holidaySettings: {
      noShiftDates: ['2026-09-25'],
      workdayOverrides: {
        '2026-09-20': '周五'
      }
    },
    wechatReminderLogs: []
  }
}

function normalizeMaxPerSlot(value, fallback = 1) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const intValue = Math.floor(n)
  if (intValue < 1 || intValue > 10) return fallback
  return intValue
}

// ========== MongoDB 操作 ==========

async function connectMongo() {
  // 如果 URI 是占位符，跳过 MongoDB
  if (MONGO_URI.includes('<db_password>')) {
    console.log('[mongo] URI 为占位符，跳过 MongoDB');
    return false;
  }
  if (dbClient) return true
  try {
    console.log('[mongo] 正在连接...')
    dbClient = new MongoClient(MONGO_URI)
    await dbClient.connect()
    const db = dbClient.db(DB_NAME)
    storeCollection = db.collection(COLLECTION_NAME)

    // 确保有一条文档存在
    const existing = await storeCollection.findOne({})
    if (!existing) {
      const initial = defaultStore()
      initial._id = 'singleton'
      await storeCollection.insertOne(initial)
      console.log('[mongo] 已创建初始数据')
    }

    console.log('[mongo] 连接成功 ')
    return true
  } catch (e) {
    console.error('[mongo] 连接失败:', e.message)
    dbClient = null
    storeCollection = null
    return false
  }
}

// v8.10 store 内存缓存
// 背景：100 个接口里有 97 处 readStore()，每次都现场查一次 MongoDB。
//      Atlas 免费集群的网络往返 + defaultStore() 的大对象拷贝叠加，
//      单接口 500~1700ms，切一次页面就等好几秒。
// 做法：
//   1) TTL 短缓存（2 秒）—— 同一页面并发的一堆请求只查一次库
//   2) single-flight —— 缓存未命中且有多个并发请求时，共享同一次查询
//   3) 写后立即刷新缓存 —— 任何 writeStore 都会让缓存变成最新值
//   4) 返回深拷贝 —— 防止调用方就地修改对象污染缓存
const STORE_CACHE_TTL = 2000
let storeCache = null
let storeCacheAt = 0
let storeLoadPromise = null

// 可测试性钩子（仅测试用，默认关闭）：
// 让 store 读取人为变慢，用来模拟 MongoDB 的网络往返。
// 没有它的话，本地文件存储模式下第一个请求会在微任务里就把缓存填好，
// 后续并发请求全都命中缓存分支，single-flight 分支永远测不到 ——
// 而线上（Mongo 模式）第一个请求要等几百毫秒，并发请求必然走进 single-flight。
const STORE_READ_DELAY = Number(process.env.STORE_READ_DELAY_MS || 0)

function cloneStore(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch (e) {
    return Object.assign({}, value)
  }
}

function cacheStore(value) {
  storeCache = value
  storeCacheAt = Date.now()
}

// v8.10：写入后的缓存处理。
// 注意：writeStore(data) 里的 data 大多数时候是「部分字段」，
//      后端用的是 $set（顶层字段整体替换），不是整体覆盖。
//      所以缓存必须做「顶层字段合并」，绝不能整体替换 ——
//      否则一次 writeStore({ schedule }) 就会把缓存里的其他字段全冲掉，
//      读出来会变成「排班表空的、成员没了」。
//
// 缓存已经过期时直接丢弃缓存，让下一次 readStore 重新查库（保证拿到库的权威值）。
function mergeCache(patch) {
  if (!storeCache || (Date.now() - storeCacheAt) >= STORE_CACHE_TTL) {
    storeCache = null
    storeCacheAt = 0
    return
  }
  Object.assign(storeCache, patch)
  storeCacheAt = Date.now()
}

async function readStore() {
  // v8.9：数据库还没连好时必须等，否则会读到 defaultStore() 的空数据
  //（表现为「排班表空的」「成员没了」）。冷启动时业务接口最多多等几秒，
  //  但 /api/health 不走这里，可以秒回。
  if (!dbReady) {
    await waitForDb()
  }

  // 命中短缓存
  if (storeCache && (Date.now() - storeCacheAt) < STORE_CACHE_TTL) {
    return cloneStore(storeCache)
  }

  // 缓存未命中但已有查询在飞 —— 复用它，别再打一次库
  if (storeLoadPromise) {
    try {
      // v8.10.3：注意这里必须取 .data
      // storeLoadPromise resolve 的是 { ok, data } 包装对象，
      // 直接 clone 整个包装对象会得到 { ok:true, data:{...} } 这种错结构，
      // 于是 store.schedule / store.checkins 全是 undefined，
      // 并发请求时接口直接 500（小程序并发发多个请求必现）。
      const loaded = await storeLoadPromise
      if (!loaded || !loaded.ok) return defaultStore()
      return cloneStore(loaded.data)
    } catch (e) {
      return defaultStore()
    }
  }

  storeLoadPromise = (async () => {
    // 测试钩子：模拟 MongoDB 的网络往返，让并发场景能复现 single-flight 分支
    if (STORE_READ_DELAY > 0) {
      await new Promise(r => setTimeout(r, STORE_READ_DELAY))
    }
    // 文件存储模式
    if (useFileFallback) {
      if (!localStore) {
        loadFromFile()
      }
      // 合并默认值，确保所有字段存在（scheduleTime, waitlist, cancelRequests 等）
      return { ok: true, data: Object.assign(defaultStore(), localStore || {}) }
    }
    if (!storeCollection) return { ok: false }
    try {
      const doc = await storeCollection.findOne({ _id: 'singleton' })
      // v8.10：查不到数据 / 查询失败都不进缓存 —— 否则会缓存一份空数据，
      // 表现为「排班表空的」「成员没了」，而且要等 TTL 过期才恢复
      if (!doc) return { ok: false }
      const result = defaultStore()
      Object.assign(result, doc)
      result.passwords = { ...DEFAULT_PASSWORDS, ...(result.passwords || {}) }
      delete result._id
      return { ok: true, data: result }
    } catch (e) {
      console.error('[mongo] readStore 失败:', e.message)
      return { ok: false }
    }
  })()

  try {
    const loaded = await storeLoadPromise
    if (!loaded.ok) return defaultStore()
    cacheStore(loaded.data)
    return cloneStore(loaded.data)
  } catch (e) {
    return defaultStore()
  } finally {
    storeLoadPromise = null
  }
}

async function writeStore(data) {
  // v8.9：数据库未就绪时先等，否则 storeCollection 还是 null，写入会被静默丢弃
  if (!dbReady) {
    await waitForDb()
  }

  // 文件存储模式
  if (useFileFallback && localStore) {
    Object.assign(localStore, data);
    saveToFile();
    cacheStore(Object.assign(defaultStore(), localStore))
    return;
  }
  if (!storeCollection) return;
  try {
    await storeCollection.updateOne(
      { _id: 'singleton' },
      { $set: data }
    )
    // v8.10：写完把这次改的字段合并进缓存（顶层字段整体替换，和 $set 语义一致）
    mergeCache(data)
  } catch (e) {
    console.error('[mongo] writeStore 失败:', e.message)
  }
}


// ========== 文件持久化（MongoDB 不可用时的 fallback）==========
const fs = require('fs');
const STORE_FILE = require('path').join(__dirname, 'data', 'store.json');
let useFileFallback = false;
let localStore = null;

function loadFromFile() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      localStore = JSON.parse(raw);
      // 合并 DEFAULT_MEMBERS
      if (localStore.members && Array.isArray(localStore.members)) {
        DEFAULT_MEMBERS.forEach(m => {
          if (!localStore.members.includes(m)) localStore.members.push(m);
        });
      }
      console.log('[file] 已从', STORE_FILE, '加载数据');
    } else {
      localStore = getDefaultStore();
      saveToFile();
    }
  } catch (e) {
    console.error('[file] loadFromFile 失败:', e.message);
    localStore = getDefaultStore();
  }
}

function saveToFile() {
  try {
    const dir = require('path').dirname(STORE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(localStore, null, 2), 'utf8');
  } catch (e) {
    console.error('[file] saveToFile 失败:', e.message);
  }
}

function getDefaultStore() {
  return {
    startTime: null,
    scheduleStart: null,
    scheduleEnd: null,
    maxPerSlot: 1,
    schedule: {
      '周一': { am1:[], am2:[], pm1:[], pm2:[] },
      '周二': { am1:[], am2:[], pm1:[], pm2:[] },
      '周三': { am1:[], am2:[], pm1:[], pm2:[] },
      '周四': { am1:[], am2:[], pm1:[], pm2:[] },
      '周五': { am1:[], am2:[], pm1:[], pm2:[] }
    },
    passwords: {},
    members: [...DEFAULT_MEMBERS]
  };
}

function ensureMembers() {
  if (!localStore) localStore = getDefaultStore();
  if (!localStore.members) localStore.members = [...DEFAULT_MEMBERS];
  DEFAULT_MEMBERS.forEach(m => {
    if (!localStore.members.includes(m)) localStore.members.push(m);
  });
  // 自动生成默认密码
  if (!localStore.passwords) localStore.passwords = {};
  localStore.members.forEach(m => {
    if (!localStore.passwords[m]) localStore.passwords[m] = String(Math.floor(10000000 + Math.random()*90000000));
  });
  saveToFile();
}


// ========== Express 应用 ==========
const app = express()
const PORT = process.env.PORT || 3000
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'
const adminSessions = new Map()
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000

app.use(express.json())
app.use(express.static(path.join(__dirname, 'public')))

// ========== 网页端打卡维护窗口（v7.4，2026-11-27 ~ 2026-12-04）============
// 网页端签到/签退暂时停用，引导成员改用微信小程序打卡；到 end 日期自动恢复。
const WEB_CHECKIN_MAINTENANCE = {
  start: '2026-11-27',
  end: '2026-12-04',
  notice: '网页端打卡维护中（12 月 4 日恢复），请前往微信小程序打卡',
  // 维护期内网页端一起停用的功能（小程序端照常可用）
  features: {
    checkin: true,       // 上班签到 / 下班签退 / 撤回签退
    suppCheckout: true,  // 申请补签退
    overtime: true       // 工作补报
  }
}

function isWebCheckinMaintenance() {
  const today = getBeijingDateString()
  return today >= WEB_CHECKIN_MAINTENANCE.start && today < WEB_CHECKIN_MAINTENANCE.end
}

// 只有网页端（带 source=web / X-Client: web）会被拦，小程序端不受影响
function isWebClientRequest(req) {
  const body = req.body || {}
  if (body.source === 'web' || body.client === 'web') return true
  const h = req.get('X-Client') || ''
  return String(h).toLowerCase() === 'web'
}

// 判断某个网页端功能当前是否被维护期拦下
function isWebFeatureBlocked(req, feature) {
  if (!isWebCheckinMaintenance()) return false
  if (!WEB_CHECKIN_MAINTENANCE.features[feature]) return false
  return isWebClientRequest(req)
}

// 网页端查询维护状态（公开接口，供前端显示提示卡片）
app.get('/api/web-maintenance', (req, res) => {
  res.json({
    ok: true,
    maintenance: isWebCheckinMaintenance(),
    start: WEB_CHECKIN_MAINTENANCE.start,
    end: WEB_CHECKIN_MAINTENANCE.end,
    notice: WEB_CHECKIN_MAINTENANCE.notice,
    features: WEB_CHECKIN_MAINTENANCE.features,
    qr: '/wechat-mini-qr.png'
  })
})

// 健康检查：故意不碰数据库，纯内存响应。
// 用途：① Render 健康检查 ② 外部保活 ping（防免费实例休眠）
//       ③ 小程序冷启动预热 —— 冷启动时先打这个接口，容器一起来就能立刻返回
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({
    ok: true,
    time: new Date().toISOString(),
    version: 'v8.12.0',
    db: dbClient ? 'mongo' : (useFileFallback ? 'file' : 'connecting'),
    uptime: Math.round(process.uptime())
  })
})

function createAdminToken() {
  const token = crypto.randomBytes(32).toString('hex')
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS)
  return token
}

function isValidAdminToken(token) {
  if (!token) return false
  const expiresAt = adminSessions.get(token)
  if (!expiresAt) return false
  if (Date.now() > expiresAt) {
    adminSessions.delete(token)
    return false
  }
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS)
  return true
}

function requireAdmin(req, res, next) {
  const token = req.get('X-Admin-Token') || req.query.adminToken || req.query.token
  if (isValidAdminToken(token)) return next()
  return res.status(401).json({ ok: false, msg: '管理员登录已失效，请重新登录' })
}

app.use((req, res, next) => {
  if (req.path === '/api/admin/login') return next()
  if (req.path.startsWith('/api/admin/')) return requireAdmin(req, res, next)
  if (req.method === 'GET' && req.path === '/api/supp-checkouts') return requireAdmin(req, res, next)
  if (req.method === 'PUT' && req.path.startsWith('/api/supp-checkout/')) return requireAdmin(req, res, next)
  return next()
})

// ========== 检查是否在排班开始时间前 ==========
function isBeforeStartTime(store) {
  if (!store.startTime) return false
  const startDate = new Date(store.startTime)
  const nowBeijingMs = Date.now() + 8 * 60 * 60 * 1000
  return nowBeijingMs < startDate.getTime()
}

// ========== API 路由 ==========

// 获取配置
app.get('/api/config', async (req, res) => {
  try {
    const store = await readStore()
    res.json({
      timeSlots: store.timeSlots,
      days: store.days,
      maxPerSlot: normalizeMaxPerSlot(store.maxPerSlot),
      startTime: store.startTime,
      scheduleStart: store.scheduleStart,
      scheduleEnd: store.scheduleEnd,
      confirmed: !!(store.scheduleStart && store.scheduleEnd),
      members: store.members
    })
  } catch (e) {
    console.error('[worktime-claim/my-data] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：获取开始时间设置
app.get('/api/admin/start-time', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ startTime: store.startTime })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：设置开始时间
app.post('/api/admin/start-time', async (req, res) => {
  try {
    const { startTime } = req.body
    const store = await readStore()
    store.startTime = startTime || null
    await writeStore({ startTime: store.startTime })
    res.json({ ok: true, startTime: store.startTime })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 排班确认（设置起止时间，归档当前排班）
app.post('/api/admin/schedule-confirm', async (req, res) => {
  try {
    const { scheduleStart, scheduleEnd } = req.body
    const store = await readStore()
    
    // 归档当前排班到历史（去重：相同起止日期不再重复追加）
    if (store.schedule && Object.keys(store.schedule).length > 0) {
      const effStart = scheduleStart || store.scheduleStart || new Date().toISOString().slice(0, 10)
      const effEnd   = scheduleEnd   || store.scheduleEnd   || new Date().toISOString().slice(0, 10)
      if (!store.confirmedPeriods) store.confirmedPeriods = []
      const alreadyExists = store.confirmedPeriods.some(p => p.start === effStart && p.end === effEnd)
      if (!alreadyExists) {
        store.confirmedPeriods.push({
          start: effStart,
          end: effEnd,
          schedule: JSON.parse(JSON.stringify(store.schedule)),
          confirmedAt: new Date().toISOString()
        })
      }
    }
    
    // 设置新的排班周期
    store.scheduleStart = scheduleStart || null
    store.scheduleEnd = scheduleEnd || null
    // 确认后保留当前排班数据（前端通过 scheduleStart/scheduleEnd 判断是否为已确认状态）
    // 不清空 schedule，用于管理员和助理在前端查看已确认的排班表
    
    await writeStore(store)
    res.json({ ok: true, scheduleStart: store.scheduleStart, scheduleEnd: store.scheduleEnd, confirmedPeriods: store.confirmedPeriods })

    // v5.0：给所有有邮箱的成员发"排班已开启"通知（后台异步，不阻塞响应）
    if (store.memberEmails && Object.keys(store.memberEmails).length > 0) {
      const tpl = buildScheduleConfirmEmail(store, scheduleStart, scheduleEnd)
      Object.values(store.memberEmails).forEach((email) => {
        if (!email) return
        sendEmail({ to: email, subject: tpl.subject, html: tpl.html, text: tpl.text })
          .catch(err => console.warn('[email] schedule-confirm 邮件发送失败:', err))
      })
    }
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：开始新一轮排班（归档当前+清空草稿）
app.post('/api/admin/schedule-archive', async (req, res) => {
  try {
    const store = await readStore()
    // 归档当前排班（去重：相同起止日期不再重复追加）
    if (store.schedule && Object.keys(store.schedule).length > 0) {
      const effStart = store.scheduleStart || new Date().toISOString().slice(0, 10)
      const effEnd   = store.scheduleEnd   || new Date().toISOString().slice(0, 10)
      if (!store.confirmedPeriods) store.confirmedPeriods = []
      const alreadyExists = store.confirmedPeriods.some(p => p.start === effStart && p.end === effEnd)
      if (!alreadyExists) {
        store.confirmedPeriods.push({
          start: effStart,
          end: effEnd,
          schedule: JSON.parse(JSON.stringify(store.schedule)),
          confirmedAt: new Date().toISOString()
        })
      }
    }
    // 清空草稿
    store.schedule = {}
    store.scheduleTime = {}
    store.waitlist = []
    store.cancelRequests = []
    store.shiftSwapRequests = []
    store.shiftSwapOverrides = []
    store.shiftSubstituteRequests = []
    store.shiftSubstituteOverrides = []
    store.scheduleStart = null
    store.scheduleEnd = null
    // v8.10.9：同时清掉「选班开始时间」限制。
    // startTime 是针对上一轮排班设的开关；不清的话，新一轮仍然被锁着，
    // 成员端 /member/select-status 返回 selectOpen=false，导航栏的「选班」入口就不出现。
    store.startTime = null
    await writeStore(store)
    res.json({ ok: true, selectOpen: true, startTime: null })
  } catch (e) {
    console.error('archive error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 登录验证（姓名+密码）
app.post('/api/login', async (req, res) => {
  try {
    const { name, password } = req.body
    if (!name || !name.trim()) return res.json({ ok: false, msg: '请输入姓名' })
    if (!password || !password.trim()) return res.json({ ok: false, msg: '请输入密码' })
    const store = await readStore()
    const trimmed = name.trim()
    if (!store.members.includes(trimmed)) {
      return res.json({ ok: false, msg: '姓名不在名单中，请联系管理员添加' })
    }
    if (store.passwords[trimmed] !== password.trim()) {
      return res.json({ ok: false, msg: '密码错误' })
    }
    const isAdmin = (store.adminMembers || []).includes(trimmed)
    res.json({ ok: true, name: trimmed, isAdmin, memberAdmin: isAdmin, adminToken: isAdmin ? createAdminToken() : '' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 获取完整排班表
app.get('/api/schedule', async (req, res) => {
  try {
    const store = await readStore()
    // 统一转换为嵌套格式 { '周一':{am1:[...],am2:[...]}, ... }
    const raw = store.schedule || {}
    const days = ['周一','周二','周三','周四','周五']
    const slotIds = ['am1','am2','pm1','pm2']
    const schedule = {}
    for (const d of days) {
      schedule[d] = {}
      for (const s of slotIds) {
        // 优先读嵌套格式
        if (raw[d] && Array.isArray(raw[d][s])) {
          schedule[d][s] = raw[d][s]
        } else {
          // 兼容扁平格式
          const flatKey = `${d}|${s}`
          schedule[d][s] = Array.isArray(raw[flatKey]) ? raw[flatKey] : []
        }
      }
    }
    res.json({
      timeSlots: store.timeSlots || defaultStore().timeSlots,
      days: store.days || defaultStore().days,
      maxPerSlot: normalizeMaxPerSlot(store.maxPerSlot),
      schedule,
      members: store.members,
      waitlist: store.waitlist || [],
      cancelRequests: store.cancelRequests || [],
      scheduleStart: store.scheduleStart,
      scheduleEnd: store.scheduleEnd,
      startTime: store.startTime
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 选择时段
app.post('/api/select', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const slot = slotId || req.body.slot
    if (!name || !day || !slot) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    // 已确认的排班表不允许再选班（定格锁定）
    if (store.scheduleStart && store.scheduleEnd) {
      return res.json({ ok: false, msg: '当前排班表已确认生效，暂不可修改。请联系管理员重置后排班。' })
    }
    if (isBeforeStartTime(store)) {
      return res.json({ ok: false, msg: '排班尚未开始，请等待管理员设置开始时间' })
    }
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '用户不存在' })
    // 统一使用嵌套格式
    if (!store.schedule[day]) store.schedule[day] = {}
    if (!store.schedule[day][slot]) store.schedule[day][slot] = []
    const list = store.schedule[day][slot]
    if (list.includes(name)) return res.json({ ok: true, action: 'none', schedule: store.schedule, msg: '已选择该时段' })
    const maxPerSlot = normalizeMaxPerSlot(store.maxPerSlot)
    if (list.length >= maxPerSlot) {
      return res.json({ ok: false, msg: `该时段已满（${maxPerSlot}/${maxPerSlot}），可申请候补` })
    }
    list.push(name)
    store.scheduleTime[`${day}|${slot}|${name}`] = Date.now()
    await writeStore({ schedule: store.schedule, scheduleTime: store.scheduleTime })
    res.json({ ok: true, action: 'added', schedule: store.schedule })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 自动候补填补
function autoFillFromWaitlist(store, day, slotId) {
  // 兼容嵌套格式和扁平格式
  let list = null
  if (store.schedule[day] && Array.isArray(store.schedule[day][slotId])) {
    list = store.schedule[day][slotId]
  } else if (Array.isArray(store.schedule[`${day}|${slotId}`])) {
    list = store.schedule[`${day}|${slotId}`]
  }
  if (!list) return null
  const pending = store.waitlist
    .filter(w => w.day === day && w.slotId === slotId && (!w.status || w.status === 'pending'))
    .sort((a, b) => (a.time||'').localeCompare(b.time||''))
  if (pending.length > 0 && !list.includes(pending[0].name)) {
    list.push(pending[0].name)
    const key = `${day}|${slotId}`
    store.scheduleTime[`${key}|${pending[0].name}`] = Date.now()
    pending[0].status = 'auto-approved'
    return pending[0].name
  }
  return null
}

function isScheduleActive(store) {
  if (!store.scheduleStart || !store.scheduleEnd) return false
  const today = getBeijingDateString()
  const start = String(store.scheduleStart).slice(0, 10)
  const end = String(store.scheduleEnd).slice(0, 10)
  return today >= start && today <= end
}

function getScheduleList(store, day, slotId) {
  if (!store.schedule) store.schedule = {}
  if (store.schedule[day] && Array.isArray(store.schedule[day][slotId])) {
    return store.schedule[day][slotId]
  }
  const flatKey = `${day}|${slotId}`
  if (Array.isArray(store.schedule[flatKey])) {
    return store.schedule[flatKey]
  }
  return null
}

function getShiftSwapList(store) {
  if (!Array.isArray(store.shiftSwapRequests)) store.shiftSwapRequests = []
  return store.shiftSwapRequests
}

function getShiftSwapOverrides(store) {
  if (!Array.isArray(store.shiftSwapOverrides)) store.shiftSwapOverrides = []
  return store.shiftSwapOverrides
}

// v5.3：代班（substitute）— 单向 A → B
function getShiftSubstituteList(store) {
  if (!Array.isArray(store.shiftSubstituteRequests)) store.shiftSubstituteRequests = []
  return store.shiftSubstituteRequests
}
function getShiftSubstituteOverrides(store) {
  if (!Array.isArray(store.shiftSubstituteOverrides)) store.shiftSubstituteOverrides = []
  return store.shiftSubstituteOverrides
}

function generateMemberPassword() {
  return String(Math.floor(10000000 + Math.random() * 90000000))
}

function addMemberToStore(store, rawName, rawPassword) {
  const name = String(rawName || '').trim()
  if (!name) return { ok: false, msg: '请输入姓名' }
  if (!store.members) store.members = []
  if (!store.passwords) store.passwords = {}
  if (!store.memberEmails) store.memberEmails = {}
  if (!store.memberProfiles) store.memberProfiles = {}
  if (store.members.includes(name)) return { ok: false, msg: '该成员已存在' }
  const password = String(rawPassword || '').trim() || generateMemberPassword()
  if (password.length < 6) return { ok: false, msg: '初始密码至少6位' }
  store.members.push(name)
  store.passwords[name] = password
  store.memberEmails[name] = store.memberEmails[name] || ''
  store.memberProfiles[name] = store.memberProfiles[name] || {}
  return { ok: true, name, password }
}

function removeMemberFromNestedSchedule(store, name) {
  if (!store.schedule || typeof store.schedule !== 'object') return
  for (const day of Object.keys(store.schedule)) {
    const dayData = store.schedule[day]
    if (Array.isArray(dayData)) {
      store.schedule[day] = dayData.filter(n => n !== name)
      if (store.schedule[day].length === 0) delete store.schedule[day]
      continue
    }
    if (!dayData || typeof dayData !== 'object') continue
    for (const slotId of Object.keys(dayData)) {
      if (!Array.isArray(dayData[slotId])) continue
      dayData[slotId] = dayData[slotId].filter(n => n !== name)
      if (dayData[slotId].length === 0) delete dayData[slotId]
    }
  }
}

function removeMemberRelatedData(store, name) {
  removeMemberFromNestedSchedule(store, name)
  if (store.scheduleTime) {
    for (const key of Object.keys(store.scheduleTime)) {
      if (key.endsWith(`|${name}`)) delete store.scheduleTime[key]
    }
  }
  store.waitlist = (store.waitlist || []).filter(w => w.name !== name)
  store.cancelRequests = (store.cancelRequests || []).filter(r => r.name !== name)
  store.shiftSwapRequests = (store.shiftSwapRequests || []).filter(r => r.from !== name && r.to !== name)
  store.shiftSwapOverrides = (store.shiftSwapOverrides || []).filter(r => r.from !== name && r.to !== name)
  store.shiftSubstituteRequests = (store.shiftSubstituteRequests || []).filter(r => r.from !== name && r.to !== name)
  store.shiftSubstituteOverrides = (store.shiftSubstituteOverrides || []).filter(r => r.from !== name && r.to !== name)
  store.partnerMessages = (store.partnerMessages || []).filter(m => m.from !== name && m.to !== name)
  store.adminMembers = (store.adminMembers || []).filter(n => n !== name)
  if (store.passwords) delete store.passwords[name]
  if (store.memberEmails) delete store.memberEmails[name]
  if (store.memberProfiles) delete store.memberProfiles[name]
}
function publicShiftSubstitute(item) {
  return {
    id: item.id,
    from: item.from,
    to: item.to,
    date: item.date,
    day: item.day,
    slotId: item.slotId,
    reason: item.reason || '',
    status: item.status,
    createdAt: item.createdAt,
    reviewedAt: item.reviewedAt || null
  }
}

function dateToWeekday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00+08:00`)
  return ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()]
}

function normalizeHolidaySettings(input = {}) {
  const validDays = new Set(['周一', '周二', '周三', '周四', '周五'])
  const noShiftDates = Array.isArray(input.noShiftDates)
    ? [...new Set(input.noShiftDates.map(d => String(d || '').slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))]
    : []
  const workdayOverrides = {}
  const rawOverrides = input.workdayOverrides && typeof input.workdayOverrides === 'object' ? input.workdayOverrides : {}
  Object.keys(rawOverrides).forEach(date => {
    const d = String(date || '').slice(0, 10)
    const day = rawOverrides[date]
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && validDays.has(day)) workdayOverrides[d] = day
  })
  return { noShiftDates, workdayOverrides }
}

function getHolidaySettings(store) {
  return normalizeHolidaySettings((store && store.holidaySettings) || defaultStore().holidaySettings)
}

function getScheduleDateNotice(store, dateStr) {
  const day = String(dateStr || '').slice(0, 10)
  const settings = getHolidaySettings(store)
  if (settings.noShiftDates.includes(day)) return { type: 'holiday', text: '今日休假，无需值班' }
  if (settings.workdayOverrides[day]) return { type: 'makeup', text: `今日调休，按${settings.workdayOverrides[day]}排班` }
  return { type: 'normal', text: '' }
}

function getScheduleWeekday(dateStr, store) {
  if (!dateStr) return null
  const day = String(dateStr).slice(0, 10)
  const settings = getHolidaySettings(store)
  if (settings.noShiftDates.includes(day)) return null
  return settings.workdayOverrides[day] || dateToWeekday(day)
}

function getBeijingDateString() {
  const now = new Date()
  const beijingMs = now.getTime() + 8 * 3600 * 1000
  return new Date(beijingMs).toISOString().slice(0, 10)
}

// 2026-07-02 新增：返回 Beijing 时间的 "YYYY-MM-DD HH:MM:SS" 字符串（用于 submittedAt 等展示字段）
function getBeijingDateTimeString(date) {
  const d = date instanceof Date ? date : new Date()
  const beijingMs = d.getTime() + 8 * 3600 * 1000
  const bj = new Date(beijingMs)
  return bj.toISOString().slice(0, 19).replace('T', ' ')
}

function isDateInSchedulePeriod(store, dateStr) {
  if (!store.scheduleStart || !store.scheduleEnd || !dateStr) return false
  const start = String(store.scheduleStart).slice(0, 10)
  const end = String(store.scheduleEnd).slice(0, 10)
  return dateStr >= start && dateStr <= end
}

function isScheduledDateInPeriod(store, dateStr) {
  return isDateInSchedulePeriod(store, dateStr) && !!getScheduleWeekday(dateStr, store)
}

function cloneScheduleList(store, day, slotId) {
  const list = getScheduleList(store, day, slotId)
  return Array.isArray(list) ? [...list] : []
}

function getEffectiveSlotMembers(store, dateStr, day, slotId) {
  let members = cloneScheduleList(store, day, slotId)
  // 1) 换班 overrides（双向互换 A 班 ↔ B 班）
  const swapOverrides = getShiftSwapOverrides(store).filter(o => o.status === 'approved')
  for (const item of swapOverrides) {
    if (item.fromDate === dateStr && item.fromDay === day && item.fromSlotId === slotId) {
      members = members.map(n => n === item.from ? item.to : n)
    }
    if (item.toDate === dateStr && item.toDay === day && item.toSlotId === slotId) {
      members = members.map(n => n === item.to ? item.from : n)
    }
  }
  // 2) 代班 overrides（单向 A → B）：A 委托 B 替班
  const subOverrides = getShiftSubstituteOverrides(store).filter(o => o.status === 'approved')
  for (const item of subOverrides) {
    if (item.date === dateStr && item.day === day && item.slotId === slotId) {
      members = members.map(n => n === item.from ? item.to : n)
    }
  }
  return members
}

function getShiftSourceForMember(store, dateStr, day, slotId, name) {
  const baseMembers = cloneScheduleList(store, day, slotId)
  const swapOverrides = getShiftSwapOverrides(store).filter(o => o.status === 'approved')
  for (const item of swapOverrides) {
    if (item.fromDate === dateStr && item.fromDay === day && item.fromSlotId === slotId && item.to === name) {
      return { type: 'swap', label: '换班', from: item.from, to: item.to }
    }
    if (item.toDate === dateStr && item.toDay === day && item.toSlotId === slotId && item.from === name) {
      return { type: 'swap', label: '换班', from: item.to, to: item.from }
    }
  }
  const subOverrides = getShiftSubstituteOverrides(store).filter(o => o.status === 'approved')
  for (const item of subOverrides) {
    if (item.date === dateStr && item.day === day && item.slotId === slotId && item.to === name) {
      return { type: 'substitute', label: '代班', from: item.from, to: item.to }
    }
  }
  if (!baseMembers.includes(name)) return { type: 'adjusted', label: '调班' }
  return { type: 'normal', label: '原排班' }
}

function listDatesForWeekday(startDate, endDate, weekday) {
  const result = []
  if (!startDate || !endDate || !weekday) return result
  let current = new Date(`${startDate}T12:00:00+08:00`)
  const end = new Date(`${endDate}T12:00:00+08:00`)
  while (current <= end) {
    const dateStr = current.toISOString().slice(0, 10)
    if (dateToWeekday(dateStr) === weekday) result.push(dateStr)
    current.setDate(current.getDate() + 1)
  }
  return result
}

function listScheduleDatesForWeekday(store, startDate, endDate, weekday) {
  const result = []
  if (!startDate || !endDate || !weekday) return result
  let current = new Date(`${startDate}T12:00:00+08:00`)
  const end = new Date(`${endDate}T12:00:00+08:00`)
  while (current <= end) {
    const dateStr = current.toISOString().slice(0, 10)
    if (getScheduleWeekday(dateStr, store) === weekday) result.push(dateStr)
    current.setDate(current.getDate() + 1)
  }
  return result
}

function getEffectiveShiftsForMember(store, name) {
  const shifts = []
  const start = store.scheduleStart ? String(store.scheduleStart).slice(0, 10) : null
  const end = store.scheduleEnd ? String(store.scheduleEnd).slice(0, 10) : null
  const sched = store.schedule || {}
  if (!start || !end) return shifts
  for (const day of ['周一','周二','周三','周四','周五']) {
    const dayData = sched[day]
    if (!dayData || typeof dayData !== 'object') continue
    for (const date of listScheduleDatesForWeekday(store, start, end, day)) {
      for (const slotId of Object.keys(dayData)) {
        const members = getEffectiveSlotMembers(store, date, day, slotId)
        if (members.includes(name)) {
          const slotInfo = (store.timeSlots || defaultStore().timeSlots).find(t => t.id === slotId)
          const source = getShiftSourceForMember(store, date, day, slotId, name)
          shifts.push({ day, date, slot: slotId, slotId, slotLabel: slotInfo ? slotInfo.label : slotId, source })
        }
      }
    }
  }
  shifts.sort((a, b) => (a.date + a.slot).localeCompare(b.date + b.slot))
  return shifts
}

function addDaysString(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00+08:00`)
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

function getWeekStartMonday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00+08:00`)
  const day = d.getDay()
  const offset = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + offset)
  return d.toISOString().slice(0, 10)
}

function buildMemberWeekSchedule(store, baseDate) {
  const today = baseDate || getBeijingDateString()
  const weekStart = getWeekStartMonday(today)
  const slots = store.timeSlots || defaultStore().timeSlots
  const slotIds = slots.map(s => s.id)
  const slotRatingAvg = aggregateSlotRatings(store)   // v7.3 各时段平均星级（选班参考）
  const days = []
  for (let i = 0; i < 5; i++) {
    const date = addDaysString(weekStart, i)
    const weekday = getScheduleWeekday(date, store)
    const daySlots = []
    if (weekday && isDateInSchedulePeriod(store, date)) {
      for (const slotId of slotIds) {
        const slotMembers = getEffectiveSlotMembers(store, date, weekday, slotId)
        if (slotMembers.length) {
          const slotInfo = slots.find(s => s.id === slotId)
          daySlots.push({
            slotId,
            label: slotInfo ? slotInfo.label : slotId,
            period: slotInfo ? slotInfo.period : '',
            members: slotMembers,
            avgRating: slotRatingAvg[weekday + '|' + slotId]
              ? slotRatingAvg[weekday + '|' + slotId].avg
              : null,
            avgRatingCount: slotRatingAvg[weekday + '|' + slotId]
              ? slotRatingAvg[weekday + '|' + slotId].count
              : 0
          })
        }
      }
    }
    days.push({
      date,
      weekday,
      shortDate: date.slice(5).replace('-', '/'),
      isToday: date === today,
      slots: daySlots
    })
  }
  return { weekStart, weekEnd: addDaysString(weekStart, 4), days }
}

function publicShiftSwap(item) {
  return {
    id: item.id,
    from: item.from,
    to: item.to,
    fromDate: item.fromDate || null,
    toDate: item.toDate || null,
    fromDay: item.fromDay || item.day,
    fromSlotId: item.fromSlotId || item.slotId,
    toDay: item.toDay || item.day,
    toSlotId: item.toSlotId || item.slotId,
    status: item.status,
    reason: item.reason || '',
    createdAt: item.createdAt,
    reviewedAt: item.reviewedAt || null
  }
}

function getSlotLabel(store, slotId) {
  const slot = (store.timeSlots || defaultStore().timeSlots).find(t => t.id === slotId)
  return slot ? slot.label : slotId
}

function truncateWechatValue(value, max = 20) {
  return String(value || '').trim().slice(0, max) || '请查看详情'
}

function formatWechatDate(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (!m) return truncateWechatValue(dateStr, 20)
  return `${m[1]}年${Number(m[2])}月${Number(m[3])}日`
}

function normalizeWechatSubscriptionSettings(input, current = {}) {
  return {
    ...current,
    beforeShift: !!input.beforeShift,
    missedCheckin: !!input.missedCheckin,
    missedCheckout: !!input.missedCheckout,
    shiftSwap: !!input.shiftSwap,
    shiftSubstitute: !!input.shiftSubstitute,
    exchangeNotice: !!input.exchangeNotice,
    worktimeNotice: !!input.worktimeNotice,
    subscribeResult: input.subscribeResult && typeof input.subscribeResult === 'object' ? input.subscribeResult : {},
    // v8.10.8：勾了「总是保持以上选择」的模板（额度会在打卡时自动补上）
    alwaysAllow: current.alwaysAllow && typeof current.alwaysAllow === 'object' ? current.alwaysAllow : {},
    updatedAt: new Date().toISOString()
  }
}

// 成员：发起换班申请。仅允许在已确认排班的生效期内，将自己的一个班次和对方的一个班次互换。
app.post('/api/shift-swap/request', async (req, res) => {
  try {
    const { from, to, reason } = req.body
    const fromDay = req.body.fromDay || req.body.day
    const fromSlotId = req.body.fromSlotId || req.body.slotId
    const fromDate = req.body.fromDate
    const toDay = req.body.toDay
    const toSlotId = req.body.toSlotId
    const toDate = req.body.toDate
    if (!from || !to || !fromDay || !fromSlotId || !fromDate || !toDay || !toSlotId || !toDate) return res.json({ ok: false, msg: '参数缺失' })
    if (from === to) return res.json({ ok: false, msg: '不能和自己换班' })
    if (fromDate === toDate && fromDay === toDay && fromSlotId === toSlotId) return res.json({ ok: false, msg: '不能选择同一个班次互换' })
    const store = await readStore()
    if (!isScheduleActive(store)) return res.json({ ok: false, msg: '当前不在排班表生效期间，暂不能换班' })
    if (!isScheduledDateInPeriod(store, fromDate) || !isScheduledDateInPeriod(store, toDate)) return res.json({ ok: false, msg: '换班日期不在当前排班生效周期内' })
    if (getScheduleWeekday(fromDate, store) !== fromDay || getScheduleWeekday(toDate, store) !== toDay) return res.json({ ok: false, msg: '换班日期与周几不匹配' })
    if (!store.members.includes(from) || !store.members.includes(to)) return res.json({ ok: false, msg: '成员不存在' })
    const fromList = getEffectiveSlotMembers(store, fromDate, fromDay, fromSlotId)
    const toList = getEffectiveSlotMembers(store, toDate, toDay, toSlotId)
    if (!fromList || !fromList.includes(from)) return res.json({ ok: false, msg: '你不在原班次中，无法发起换班' })
    if (!toList || !toList.includes(to)) return res.json({ ok: false, msg: '对方不在要互换的班次中' })
    if (fromList.includes(to) || toList.includes(from)) return res.json({ ok: false, msg: '双方已同时出现在相关班次中，无需互换' })
    const swaps = getShiftSwapList(store)
    const duplicate = swaps.find(s =>
      s.from === from &&
      s.to === to &&
      s.fromDate === fromDate &&
      (s.fromDay || s.day) === fromDay &&
      (s.fromSlotId || s.slotId) === fromSlotId &&
      s.toDate === toDate &&
      (s.toDay || s.day) === toDay &&
      (s.toSlotId || s.slotId) === toSlotId &&
      s.status === 'pending'
    )
    if (duplicate) return res.json({ ok: false, msg: '该换班申请已提交，等待对方确认' })
    const record = {
      id: `swap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      from,
      to,
      fromDate,
      fromDay,
      fromSlotId,
      toDate,
      toDay,
      toSlotId,
      reason: (reason || '').slice(0, 200),
      status: 'pending',
      createdAt: new Date().toISOString()
    }
    swaps.push(record)
    await writeStore({ shiftSwapRequests: swaps })
    logWechatSubscribeResult('换班申请提醒', to, sendWechatSubscribeMessage(store, to, 'shiftSwap', 'pages/exchange/exchange', {
      short_thing1: { value: truncateWechatValue(from) },
      time2: { value: formatWechatDate(fromDate) },
      short_thing4: { value: truncateWechatValue(to) },
      thing5: { value: truncateWechatValue(reason || `${fromDay} ${getSlotLabel(store, fromSlotId)}`) }
    }))
    res.json({ ok: true, msg: '换班申请已发送，等待对方确认', request: publicShiftSwap(record) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：查看与自己相关的换班申请
app.get('/api/shift-swaps', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: true, requests: [] })
    const store = await readStore()
    const requests = getShiftSwapList(store)
      .filter(s => s.from === name || s.to === name)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(publicShiftSwap)
    res.json({ ok: true, requests })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：同意或拒绝别人发给自己的换班申请。同意后立即互换两个具体班次，打卡按新名单生效。
app.post('/api/shift-swap/review', async (req, res) => {
  try {
    const { id, reviewer, action } = req.body
    if (!id || !reviewer || !action) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const swaps = getShiftSwapList(store)
    const item = swaps.find(s => s.id === id)
    if (!item) return res.json({ ok: false, msg: '申请不存在' })
    if (item.to !== reviewer) return res.json({ ok: false, msg: '只有被换班成员可以处理该申请' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已处理' })
    if (action !== 'approve' && action !== 'reject') return res.json({ ok: false, msg: '操作无效' })
    if (action === 'reject') {
      item.status = 'rejected'
      item.reviewedAt = new Date().toISOString()
      await writeStore({ shiftSwapRequests: swaps })
      return res.json({ ok: true, msg: '已拒绝换班申请', request: publicShiftSwap(item) })
    }
    if (!isScheduleActive(store)) return res.json({ ok: false, msg: '当前不在排班表生效期间，无法确认换班' })
    const fromDate = item.fromDate
    const fromDay = item.fromDay || item.day
    const fromSlotId = item.fromSlotId || item.slotId
    const toDate = item.toDate
    const toDay = item.toDay || item.day
    const toSlotId = item.toSlotId || item.slotId
    if (!fromDate || !toDate) return res.json({ ok: false, msg: '该申请缺少具体日期，请重新发起换班' })
    if (!isScheduledDateInPeriod(store, fromDate) || !isScheduledDateInPeriod(store, toDate)) return res.json({ ok: false, msg: '换班日期已不在当前排班生效周期内' })
    const fromList = getEffectiveSlotMembers(store, fromDate, fromDay, fromSlotId)
    const toList = getEffectiveSlotMembers(store, toDate, toDay, toSlotId)
    if (!fromList || !fromList.includes(item.from)) return res.json({ ok: false, msg: '发起人的原班次已变化，无法确认换班' })
    if (!toList || !toList.includes(item.to)) return res.json({ ok: false, msg: '你的原班次已变化，无法确认换班' })
    if (fromList.includes(item.to) || toList.includes(item.from)) return res.json({ ok: false, msg: '双方已同时出现在相关班次中，无需互换' })
    item.status = 'approved'
    item.reviewedAt = new Date().toISOString()
    const overrides = getShiftSwapOverrides(store)
    overrides.push({
      id: item.id,
      from: item.from,
      to: item.to,
      fromDate,
      fromDay,
      fromSlotId,
      toDate,
      toDay,
      toSlotId,
      status: 'approved',
      createdAt: item.createdAt,
      approvedAt: item.reviewedAt
    })
    await writeStore({ shiftSwapRequests: swaps, shiftSwapOverrides: overrides })
    res.json({ ok: true, msg: '换班成功，仅对所选日期生效', request: publicShiftSwap(item) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：撤回自己发出的待确认换班申请
app.post('/api/shift-swap/revoke', async (req, res) => {
  try {
    const { id, name } = req.body
    if (!id || !name) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const swaps = getShiftSwapList(store)
    const item = swaps.find(s => s.id === id)
    if (!item) return res.json({ ok: false, msg: '申请不存在' })
    if (item.from !== name) return res.json({ ok: false, msg: '只能撤回自己发起的申请' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已处理，无法撤回' })
    item.status = 'revoked'
    item.reviewedAt = new Date().toISOString()
    await writeStore({ shiftSwapRequests: swaps })
    res.json({ ok: true, msg: '已撤回换班申请', request: publicShiftSwap(item) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// ========== v5.3 代班（substitute）API ==========
// 成员发起代班：把自己的某一班次（具体日期）委托给另一成员。
// 与换班的区别：代班是单向 A → B，对方不需要给回。
// 对方接受后，effective slot members 会从 A 变为 B，打卡按新名单生效。

// 成员：发起代班申请
app.post('/api/shift-substitute/request', async (req, res) => {
  try {
    const { from, to, date, day, slotId, reason } = req.body
    if (!from || !to || !date || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    if (from === to) return res.json({ ok: false, msg: '不能委托给自己' })
    const store = await readStore()
    if (!isScheduledDateInPeriod(store, date)) return res.json({ ok: false, msg: '代班日期不在当前排班生效周期内' })
    if (getScheduleWeekday(date, store) !== day) return res.json({ ok: false, msg: '代班日期与周几不匹配' })
    if (!store.members.includes(from) || !store.members.includes(to)) return res.json({ ok: false, msg: '成员不存在' })
    // 检查发起人是否在该班次中（按 effective 算）
    const fromList = getEffectiveSlotMembers(store, date, day, slotId)
    if (!fromList.includes(from)) return res.json({ ok: false, msg: '你不在该班次中，无法发起代班' })
    // 检查对方是否已在该班次中
    if (fromList.includes(to)) return res.json({ ok: false, msg: '对方已在该班次中，无需代班' })
    // 检查是否已有 pending 代班申请
    const subs = getShiftSubstituteList(store)
    const dup = subs.find(s => s.from === from && s.to === to && s.date === date && s.day === day && s.slotId === slotId && s.status === 'pending')
    if (dup) return res.json({ ok: false, msg: '已存在待处理的代班申请' })
    const record = {
      id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      from, to, date, day, slotId,
      reason: reason || '',
      status: 'pending',
      createdAt: new Date().toISOString()
    }
    subs.push(record)
    await writeStore({ shiftSubstituteRequests: subs })
    logWechatSubscribeResult('替班通知', to, sendWechatSubscribeMessage(store, to, 'shiftSubstitute', 'pages/exchange/exchange', {
      thing2: { value: truncateWechatValue(from) },
      time4: { value: formatWechatDate(date) }
    }))
    res.json({ ok: true, msg: '代班申请已发送，等待对方确认', request: publicShiftSubstitute(record) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：接受/拒绝代班申请
app.post('/api/shift-substitute/review', async (req, res) => {
  try {
    const { id, reviewer, action } = req.body
    if (!id || !reviewer || !action) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const subs = getShiftSubstituteList(store)
    const item = subs.find(s => s.id === id)
    if (!item) return res.json({ ok: false, msg: '申请不存在' })
    if (item.to !== reviewer) return res.json({ ok: false, msg: '只有被委托成员可以处理该申请' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已处理' })
    if (action !== 'approve' && action !== 'reject') return res.json({ ok: false, msg: '操作无效' })
    if (action === 'reject') {
      item.status = 'rejected'
      item.reviewedAt = new Date().toISOString()
      await writeStore({ shiftSubstituteRequests: subs })
      return res.json({ ok: true, msg: '已拒绝代班申请', request: publicShiftSubstitute(item) })
    }
    // 接受前再次校验（避免对方在班次上发生变化）
    if (!isScheduledDateInPeriod(store, item.date)) return res.json({ ok: false, msg: '代班日期已不在当前排班生效周期内' })
    const fromList = getEffectiveSlotMembers(store, item.date, item.day, item.slotId)
    if (!fromList.includes(item.from)) return res.json({ ok: false, msg: '发起人已不在该班次中，无法代班' })
    if (fromList.includes(item.to)) return res.json({ ok: false, msg: '你已在该班次中，无需代班' })
    item.status = 'approved'
    item.reviewedAt = new Date().toISOString()
    const overrides = getShiftSubstituteOverrides(store)
    overrides.push({
      id: item.id,
      from: item.from,
      to: item.to,
      date: item.date,
      day: item.day,
      slotId: item.slotId,
      status: 'approved',
      createdAt: item.createdAt,
      approvedAt: item.reviewedAt
    })
    await writeStore({ shiftSubstituteRequests: subs, shiftSubstituteOverrides: overrides })
    res.json({ ok: true, msg: '代班成功，仅对所选日期生效', request: publicShiftSubstitute(item) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：撤回自己发出的待确认代班申请
app.post('/api/shift-substitute/revoke', async (req, res) => {
  try {
    const { id, name } = req.body
    if (!id || !name) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const subs = getShiftSubstituteList(store)
    const item = subs.find(s => s.id === id)
    if (!item) return res.json({ ok: false, msg: '申请不存在' })
    if (item.from !== name) return res.json({ ok: false, msg: '只能撤回自己发起的申请' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已处理，无法撤回' })
    item.status = 'revoked'
    item.reviewedAt = new Date().toISOString()
    await writeStore({ shiftSubstituteRequests: subs })
    res.json({ ok: true, msg: '已撤回代班申请', request: publicShiftSubstitute(item) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：查看与自己相关的代班申请（发出 + 收到）
app.get('/api/shift-substitutes', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: true, requests: [] })
    const store = await readStore()
    const subs = getShiftSubstituteList(store)
    const requests = subs
      .filter(s => s.from === name || s.to === name)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(publicShiftSubstitute)
    res.json({ ok: true, requests })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 检查是否可3分钟内直接取消（不需要原因）
app.post('/api/check-cancel-time', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    if (!name || !day || !slotId) return res.json({ canDirectCancel: false })
    const store = await readStore()
    let list = null
    let key = ''
    if (store.schedule[day] && Array.isArray(store.schedule[day][slotId])) {
      list = store.schedule[day][slotId]
      key = `${day}|${slotId}`
    }
    if (!list && Array.isArray(store.schedule[`${day}|${slotId}`])) {
      list = store.schedule[`${day}|${slotId}`]
      key = `${day}|${slotId}`
    }
    if (!list || !list.includes(name)) return res.json({ canDirectCancel: false })
    const entryTime = store.scheduleTime[`${key}|${name}`]
    if (entryTime) {
      const elapsed = Date.now() - entryTime
      return res.json({ canDirectCancel: elapsed <= 3 * 60 * 1000 })
    }
    return res.json({ canDirectCancel: false })
  } catch(e) { res.json({ canDirectCancel: false }) }
})

// 申请取消班次
app.post('/api/cancel-request', async (req, res) => {
  try {
    const { name, day, slotId, reason } = req.body
    if (!name || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    // 已确认的排班表不允许取消
    if (store.scheduleStart && store.scheduleEnd) {
      return res.json({ ok: false, msg: '当前排班表已确认生效，暂不可取消。请联系管理员。' })
    }
    // 兼容嵌套格式和扁平格式
    let list = null
    let key = ''
    // 嵌套格式: schedule[day][slotId]
    if (store.schedule[day] && Array.isArray(store.schedule[day][slotId])) {
      list = store.schedule[day][slotId]
      key = `${day}|${slotId}`
    }
    // 扁平格式: schedule[day|slotId]
    if (!list && Array.isArray(store.schedule[`${day}|${slotId}`])) {
      list = store.schedule[`${day}|${slotId}`]
      key = `${day}|${slotId}`
    }
    if (!list || !list.includes(name)) return res.json({ ok: false, msg: '你不在该班次中' })

    const exists = store.cancelRequests.find(r => r.name === name && r.day === day && r.slotId === slotId && r.status === 'pending')
    if (exists) return res.json({ ok: false, msg: '已提交取消申请' })

    const entryTime = store.scheduleTime[`${key}|${name}`]
    if (entryTime) {
      const elapsed = Date.now() - entryTime
      if (elapsed <= 3 * 60 * 1000) {
        // 3分钟内：直接取消 + 自动候补填补
        const idx = list.indexOf(name)
        if (idx >= 0) list.splice(idx, 1)
        if (list.length === 0) {
          // 兼容嵌套和扁平格式删除
          if (store.schedule[day] && store.schedule[day][slotId] !== undefined) {
            delete store.schedule[day][slotId]
          } else {
            delete store.schedule[key]
          }
        }
        delete store.scheduleTime[`${key}|${name}`]
        const filledBy = autoFillFromWaitlist(store, day, slotId)
        await writeStore({
          schedule: store.schedule,
          scheduleTime: store.scheduleTime,
          waitlist: store.waitlist,
          cancelRequests: store.cancelRequests
        })
        const msg = filledBy ? `已取消（3分钟内），空位已自动填补候补人员 ${filledBy}` : '已取消（3分钟内）'
        return res.json({ ok: true, action: 'auto-cancelled', msg })
      }
    }

    store.cancelRequests.push({ name, day, slotId, reason: reason || '', time: new Date().toISOString(), status: 'pending' })
    await writeStore({ cancelRequests: store.cancelRequests })
    res.json({ ok: true, action: 'applied', msg: '取消申请已提交，等待管理员审批' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 取消取消申请
app.post('/api/cancel-request/revoke', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    const idx = store.cancelRequests.findIndex(r => r.name === name && r.day === day && r.slotId === slotId)
    if (idx >= 0) store.cancelRequests.splice(idx, 1)
    await writeStore({ cancelRequests: store.cancelRequests })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 申请候补
app.post('/api/waitlist', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    if (!name || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    if (isBeforeStartTime(store)) return res.json({ ok: false, msg: '排班尚未开始，请等待管理员设置开始时间' })
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '用户不存在' })
    const exists = store.waitlist.find(w => w.name === name && w.day === day && w.slotId === slotId)
    if (exists) return res.json({ ok: false, msg: '已在候补名单中' })
    store.waitlist.push({ name, day, slotId, time: new Date().toISOString() })
    await writeStore({ waitlist: store.waitlist })
    res.json({ ok: true, msg: '候补申请已提交' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 取消候补
app.post('/api/waitlist/cancel', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    const idx = store.waitlist.findIndex(w => w.name === name && w.day === day && w.slotId === slotId)
    if (idx >= 0) store.waitlist.splice(idx, 1)
    await writeStore({ waitlist: store.waitlist })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员验证
app.post('/api/admin/login', async (req, res) => {
  try {
    const { password } = req.body
    if (password === ADMIN_PASSWORD) res.json({ ok: true, isAdmin: true, adminToken: createAdminToken(), name: '管理员' })
    else res.json({ ok: false, msg: '密码错误' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：添加成员
app.post('/api/admin/member', async (req, res) => {
  try {
    const { name, password } = req.body
    const store = await readStore()
    const added = addMemberToStore(store, name, password)
    if (!added.ok) return res.json(added)
    await writeStore({
      members: store.members,
      passwords: store.passwords,
      memberEmails: store.memberEmails,
      memberProfiles: store.memberProfiles
    })
    res.json({ ok: true, members: store.members, name: added.name, password: added.password })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.post('/api/admin/add-member', async (req, res) => {
  try {
    const store = await readStore()
    const added = addMemberToStore(store, req.body && req.body.name, req.body && req.body.password)
    if (!added.ok) return res.json(added)
    await writeStore({
      members: store.members,
      passwords: store.passwords,
      memberEmails: store.memberEmails,
      memberProfiles: store.memberProfiles
    })
    res.json({ ok: true, members: store.members, name: added.name, password: added.password })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：删除成员
app.post('/api/admin/member/remove', async (req, res) => {
  try {
    const { name } = req.body
    const store = await readStore()
    const idx = store.members.indexOf(name)
    if (idx < 0) return res.json({ ok: false, msg: '成员不存在' })
    store.members.splice(idx, 1)
    removeMemberRelatedData(store, name)
    store.adminMembers = (store.adminMembers || []).filter(n => n !== name)
    await writeStore({
      members: store.members,
      passwords: store.passwords,
      schedule: store.schedule,
      scheduleTime: store.scheduleTime,
      waitlist: store.waitlist,
      cancelRequests: store.cancelRequests,
      shiftSwapRequests: store.shiftSwapRequests,
      shiftSwapOverrides: store.shiftSwapOverrides,
      shiftSubstituteRequests: store.shiftSubstituteRequests,
      shiftSubstituteOverrides: store.shiftSubstituteOverrides,
      partnerMessages: store.partnerMessages,
      memberEmails: store.memberEmails,
      memberProfiles: store.memberProfiles,
      adminMembers: store.adminMembers
    })
    res.json({ ok: true, members: store.members, schedule: store.schedule })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.post('/api/admin/remove-member', async (req, res) => {
  try {
    const { name } = req.body
    const store = await readStore()
    const idx = store.members.indexOf(name)
    if (idx < 0) return res.json({ ok: false, msg: '成员不存在' })
    store.members.splice(idx, 1)
    removeMemberRelatedData(store, name)
    store.adminMembers = (store.adminMembers || []).filter(n => n !== name)
    await writeStore({
      members: store.members,
      passwords: store.passwords,
      schedule: store.schedule,
      scheduleTime: store.scheduleTime,
      waitlist: store.waitlist,
      cancelRequests: store.cancelRequests,
      shiftSwapRequests: store.shiftSwapRequests,
      shiftSwapOverrides: store.shiftSwapOverrides,
      shiftSubstituteRequests: store.shiftSubstituteRequests,
      shiftSubstituteOverrides: store.shiftSubstituteOverrides,
      partnerMessages: store.partnerMessages,
      memberEmails: store.memberEmails,
      memberProfiles: store.memberProfiles,
      adminMembers: store.adminMembers
    })
    res.json({ ok: true, members: store.members, schedule: store.schedule })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：重置排班（只清空当前草稿，不影响已确认的历史排班）
app.post('/api/admin/reset', async (req, res) => {
  try {
    const store = await readStore()
    store.schedule = {}
    store.scheduleTime = {}
    store.waitlist = []
    store.cancelRequests = []
    store.shiftSwapRequests = []
    store.shiftSwapOverrides = []
    store.shiftSubstituteRequests = []
    store.shiftSubstituteOverrides = []
    store.confirmedPeriods = []
    store.scheduleStart = null
    store.scheduleEnd = null
    await writeStore(store)
    res.json({ ok: true })
  } catch (e) {
    console.error('reset error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：获取所有成员
app.get('/api/admin/members', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ members: store.members, adminMembers: store.adminMembers || [] })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：设置哪些成员拥有后台管理权限
app.put('/api/admin/member-admins', async (req, res) => {
  try {
    const store = await readStore()
    const input = Array.isArray(req.body && req.body.adminMembers) ? req.body.adminMembers : []
    const memberSet = new Set(store.members || [])
    const adminMembers = [...new Set(input.map(n => String(n || '').trim()).filter(n => memberSet.has(n)))]
    store.adminMembers = adminMembers
    await writeStore({ adminMembers })
    res.json({ ok: true, adminMembers })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：获取候补名单
app.get('/api/admin/waitlist', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ waitlist: store.waitlist })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：获取取消申请
app.get('/api/admin/cancel-requests', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ cancelRequests: store.cancelRequests || [] })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：拒绝候补
app.post('/api/admin/waitlist/reject', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    const item = store.waitlist.find(w => w.name === name && w.day === day && w.slotId === slotId)
    if (item) item.status = 'rejected'
    await writeStore({ waitlist: store.waitlist })
    res.json({ ok: true, waitlist: store.waitlist })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 批准取消：移除当事人 + 候补填补
app.post('/api/admin/cancel/approve', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    // 嵌套格式: schedule[day][slotId]
    const daySchedule = store.schedule[day] || {}
    const list = daySchedule[slotId] || []
    const idx = list.indexOf(name)
    if (idx >= 0) {
      list.splice(idx, 1)
      if (list.length === 0) delete daySchedule[slotId]
      delete store.scheduleTime[`${day}|${slotId}|${name}`]
    }
    const item = store.cancelRequests.find(r => r.name === name && r.day === day && r.slotId === slotId)
    if (item) item.status = 'approved'
    const filledBy = autoFillFromWaitlist(store, day, slotId)
    await writeStore({
      schedule: store.schedule,
      scheduleTime: store.scheduleTime,
      cancelRequests: store.cancelRequests,
      waitlist: store.waitlist
    })
    const msg = filledBy ? `已批准取消，候补 ${filledBy} 已自动填入` : '已批准取消'
    res.json({ ok: true, schedule: store.schedule, cancelRequests: store.cancelRequests, filledBy })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：拒绝取消申请
app.post('/api/admin/cancel/reject', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    const item = store.cancelRequests.find(r => r.name === name && r.day === day && r.slotId === slotId)
    if (item) item.status = 'rejected'
    await writeStore({ cancelRequests: store.cancelRequests })
    res.json({ ok: true, cancelRequests: store.cancelRequests })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：为成员分配班次
app.post('/api/admin/assign', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    if (!name || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    // 使用嵌套格式（与前端 renderSchedule 一致）
    if (!store.schedule[day]) store.schedule[day] = {}
    if (!store.schedule[day][slotId]) store.schedule[day][slotId] = []
    const list = store.schedule[day][slotId]
    if (list.includes(name)) return res.json({ ok: false, msg: '该成员已在此班次' })
    if (list.length >= (store.maxPerSlot || 1)) return res.json({ ok: false, msg: `该时段已满（${list.length}/${store.maxPerSlot || 1}）` })
    list.push(name)
    store.scheduleTime[`${day}|${slotId}|${name}`] = Date.now()
    await writeStore({ schedule: store.schedule, scheduleTime: store.scheduleTime })
    res.json({ ok: true, schedule: store.schedule })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：移除成员班次
app.post('/api/admin/unassign', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    // 使用嵌套格式（与前端 renderSchedule 一致）
    if (!store.schedule[day] || !store.schedule[day][slotId]) return res.json({ ok: true })
    const list = store.schedule[day][slotId]
    const idx = list.indexOf(name)
    if (idx >= 0) {
      list.splice(idx, 1)
      if (list.length === 0) delete store.schedule[day][slotId]
    }
    await writeStore({ schedule: store.schedule })
    res.json({ ok: true, schedule: store.schedule })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：批准候补
app.post('/api/admin/waitlist/approve', async (req, res) => {
  try {
    const { name, day, slotId } = req.body
    const store = await readStore()
    // 使用嵌套格式
    if (!store.schedule[day]) store.schedule[day] = {}
    if (!store.schedule[day][slotId]) store.schedule[day][slotId] = []
    const list = store.schedule[day][slotId]
    if (list.length >= (store.maxPerSlot || 1)) return res.json({ ok: false, msg: `该时段已满（${list.length}/${store.maxPerSlot || 1}），无法继续添加` })
    if (!list.includes(name)) list.push(name)
    store.scheduleTime[`${day}|${slotId}|${name}`] = Date.now()
    const item = store.waitlist.find(w => w.name === name && w.day === day && w.slotId === slotId)
    if (item) item.status = 'approved'
    await writeStore({ schedule: store.schedule, scheduleTime: store.scheduleTime, waitlist: store.waitlist })
    res.json({ ok: true, schedule: store.schedule, waitlist: store.waitlist })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})


// ========== 密码管理 ==========

// v8.10.9：防暴力破解 —— 同一个名字连续输错原密码会被暂时锁住。
// （原密码是纯数字，接口又能区分「原密码错误」，不限制的话很容易被枚举）
const PWD_FAIL_LIMIT = 10
const PWD_FAIL_WINDOW_MS = 15 * 60 * 1000
const pwdFailLog = new Map()
function checkPwdFail(name) {
  const rec = pwdFailLog.get(name)
  if (!rec) return ''
  if (Date.now() - rec.firstAt > PWD_FAIL_WINDOW_MS) { pwdFailLog.delete(name); return '' }
  if (rec.count >= PWD_FAIL_LIMIT) return '原密码错误次数过多，请 15 分钟后再试'
  return ''
}
function notePwdFail(name) {
  const rec = pwdFailLog.get(name)
  if (!rec || Date.now() - rec.firstAt > PWD_FAIL_WINDOW_MS) {
    pwdFailLog.set(name, { count: 1, firstAt: Date.now() })
    return
  }
  rec.count += 1
}

// 成员修改自己的密码
app.post('/api/change-password', async (req, res) => {
  try {
    const { name, oldPassword, newPassword } = req.body
    if (!name || !oldPassword || !newPassword) return res.json({ ok: false, msg: '参数缺失' })
    // 姓名也要 trim：/api/login 比较密码时用的就是 trimmed 的姓名，两边必须一致
    const who = String(name).trim()
    // v8.10.9：密码按「去掉首尾空格」存储（登录时也是 trim 后比对的，两边必须一致）
    const oldPwd = String(oldPassword).trim()
    const newPwd = String(newPassword).trim()
    if (newPwd.length < 6) return res.json({ ok: false, msg: '新密码至少6位' })
    if (newPwd === oldPwd) return res.json({ ok: false, msg: '新密码不能与原密码相同' })
    const locked = checkPwdFail(who)
    if (locked) return res.json({ ok: false, msg: locked })
    const store = await readStore()
    if (!store.members.includes(who)) return res.json({ ok: false, msg: '成员不存在' })
    if (store.passwords[who] !== oldPwd) {
      notePwdFail(who)
      return res.json({ ok: false, msg: '原密码错误' })
    }
    pwdFailLog.delete(who)
    store.passwords[who] = newPwd
    await writeStore({ passwords: store.passwords })
    res.json({ ok: true, msg: '密码修改成功' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：查看所有成员密码
app.get('/api/admin/passwords', async (req, res) => {
  try {
    const store = await readStore()
    const passwords = {}
    ;(store.members || []).forEach(name => { passwords[name] = '********' })
    res.json({ passwords, members: store.members || [] })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：调整排班配置（v5.2：maxPerSlot 等可在线调）
app.post('/api/admin/settings', async (req, res) => {
  try {
    const store = await readStore()
    let changed = []
    const nextMaxPerSlot = req.body ? normalizeMaxPerSlot(req.body.maxPerSlot, null) : null
    if (nextMaxPerSlot) {
      store.maxPerSlot = nextMaxPerSlot
      changed.push('maxPerSlot')
    }
    if (changed.length === 0) return res.json({ ok: false, msg: '没有可应用的设置项（maxPerSlot 必须是 1-10 的整数）' })
    await writeStore({ maxPerSlot: store.maxPerSlot })
    res.json({ ok: true, maxPerSlot: store.maxPerSlot, changed, msg: `已更新：${changed.join(', ')}` })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：节假日与调休设置
app.get('/api/admin/holiday-settings', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ ok: true, settings: getHolidaySettings(store) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.put('/api/admin/holiday-settings', async (req, res) => {
  try {
    const store = await readStore()
    const settings = normalizeHolidaySettings((req.body && req.body.settings) || req.body || {})
    store.holidaySettings = settings
    await writeStore({ holidaySettings: settings })
    res.json({ ok: true, msg: '节假日调休设置已保存', settings })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：重置成员密码
app.post('/api/admin/reset-password', async (req, res) => {
  try {
    const { name, newPassword } = req.body
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const who = String(name).trim()
    const pwd = String(newPassword || '').trim()
    if (!pwd || pwd.length < 6) return res.json({ ok: false, msg: '新密码至少6位' })
    const store = await readStore()
    if (!store.members.includes(who)) return res.json({ ok: false, msg: '成员不存在' })
    store.passwords[who] = pwd
    // v8.10.9：若该成员提交过「忘记密码」重置申请，一并标记为已处理
    let requests = null
    if (Array.isArray(store.passwordResetRequests)) {
      requests = store.passwordResetRequests
      requests.forEach(r => {
        if (r && r.name === who && r.status === 'pending') {
          r.status = 'resolved'
          r.resolvedAt = new Date().toISOString()
        }
      })
    }
    const patch = { passwords: store.passwords }
    if (requests) patch.passwordResetRequests = requests
    await writeStore(patch)
    // v8.10.9：只回传被重置的那个人的新密码，不再把全体成员明文密码回给客户端
    res.json({ ok: true, name: who, password: pwd, msg: `已重置 ${who} 的密码` })

    // v5.0：给成员发密码重置邮件（如果有邮箱）
    const email = store.memberEmails && store.memberEmails[who]
    if (email) {
      const tpl = buildPasswordResetEmail(who, pwd)
      sendEmail({ to: email, subject: tpl.subject, html: tpl.html, text: tpl.text })
        .then(r => { if (!r.ok) console.warn('[email] reset-password 邮件发送失败:', r.error) })
    }
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：提交「忘记密码」重置申请
// 背景：自助重置必须有身份核验，否则任何人都能改别人密码。
//       所以成员端只能「申请」，由管理员在管理员端确认后重置。
app.post('/api/member/password-reset-request', async (req, res) => {
  try {
    const { name, note } = req.body || {}
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    if (!Array.isArray(store.passwordResetRequests)) store.passwordResetRequests = []
    // 同一个人重复提交只保留一条 pending
    const exist = store.passwordResetRequests.find(r => r && r.name === name && r.status === 'pending')
    if (exist) return res.json({ ok: true, msg: '你已提交过重置申请，请等待管理员处理' })
    store.passwordResetRequests.push({
      name: name,
      note: String(note || '').slice(0, 200),
      status: 'pending',
      requestedAt: new Date().toISOString()
    })
    await writeStore({ passwordResetRequests: store.passwordResetRequests })
    res.json({ ok: true, msg: '重置申请已提交，请联系管理员处理' })
  } catch (e) {
    console.error('[member/password-reset-request] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：查询自己的重置申请状态（有没有待处理的）
app.get('/api/member/password-reset-request/status', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少name参数' })
    const store = await readStore()
    const list = store.passwordResetRequests || []
    const mine = list.filter(r => r && r.name === name)
    const pending = mine.some(r => r.status === 'pending')
    const last = mine.length ? mine[mine.length - 1] : null
    res.json({ ok: true, pending: pending, last: last })
  } catch (e) {
    console.error('[member/password-reset-request/status] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：查看重置申请列表（待处理在前）
app.get('/api/admin/password-reset-requests', async (req, res) => {
  try {
    const store = await readStore()
    const list = (store.passwordResetRequests || []).slice().sort((a, b) => {
      const ap = a && a.status === 'pending' ? 0 : 1
      const bp = b && b.status === 'pending' ? 0 : 1
      return ap - bp
    })
    res.json({ ok: true, list: list })
  } catch (e) {
    console.error('[admin/password-reset-requests] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 获取所有排班数据（当前草稿 + 历史归档）
app.get('/api/schedule-all', async (req, res) => {
  try {
    const store = await readStore()
    res.json({
      current: {
        start: store.scheduleStart,
        end: store.scheduleEnd,
        schedule: store.schedule
      },
      maxPerSlot: normalizeMaxPerSlot(store.maxPerSlot),
      confirmedPeriods: store.confirmedPeriods || [],
      scheduleTime: store.scheduleTime
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})


// ========== 启动 ==========
// ========== 前端兼容路由（适配旧版前端 API 调用）==========

// 兼容: GET /api/my-shifts?name=xxx
app.get('/api/my-shifts', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ shifts: [], waitlist: [] })
    const store = await readStore()
    const shifts = getEffectiveShiftsForMember(store, name)
    // 优先嵌套格式: { '周一':{am1:[...],am2:[...]}, ... }
    const sched = store.schedule || {}
    if (shifts.length === 0) {
      for (const day of ['周一','周二','周三','周四','周五']) {
        const dayData = sched[day]
        if (dayData && typeof dayData === 'object') {
          for (const slotId of ['am1','am2','pm1','pm2']) {
            if (Array.isArray(dayData[slotId]) && dayData[slotId].includes(name)) {
              const slotInfo = (store.timeSlots || defaultStore().timeSlots).find(t => t.id === slotId)
              shifts.push({ day, slot: slotId, slotLabel: slotInfo ? slotInfo.label : slotId })
            }
          }
        }
      }
      // 兼容扁平格式: { '周一|am1':[...] }
      for (const key of Object.keys(sched)) {
        if (key.includes('|')) {
          const [day, slotId] = key.split('|')
          const names = sched[key]
          if (Array.isArray(names) && names.includes(name) && !shifts.find(s => s.day === day && s.slot === slotId)) {
            const slotInfo = (store.timeSlots || defaultStore().timeSlots).find(t => t.id === slotId)
            shifts.push({ day, slot: slotId, slotLabel: slotInfo ? slotInfo.label : slotId })
          }
        }
      }
    }
    const wl = (store.waitlist || []).filter(w => w.name === name)
    const cr = (store.cancelRequests || []).filter(r => r.name === name)
    const sr = getShiftSwapList(store)
      .filter(r => r.from === name || r.to === name)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(publicShiftSwap)
    const su = getShiftSubstituteList(store)
      .filter(r => r.from === name || r.to === name)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(publicShiftSubstitute)
    res.json({ shifts, waitlist: wl, cancelRequests: cr, shiftSwapRequests: sr, shiftSubstituteRequests: su })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员端：本周排班表（已应用换班/代班后的实际生效名单）
app.get('/api/member/week-schedule', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    res.json({ ok: true, ...buildMemberWeekSchedule(store) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// ========== 打卡功能 (v4.0) ==========

// 签到窗口：班次开始前 15 分钟至班次结束。
const SLOT_CHECKIN_WINDOWS = {
  am1: { start: '07:45', end: '10:00' },
  am2: { start: '09:45', end: '12:00' },
  pm1: { start: '14:15', end: '16:00' },
  pm2: { start: '15:45', end: '17:30' }
}

// 签退窗口：班次开始后 15 分钟至班次结束后 1 小时。
const SLOT_CHECKOUT_WINDOWS = {
  am1: { start: '08:15', end: '11:00' },
  am2: { start: '10:15', end: '13:00' },
  pm1: { start: '14:45', end: '17:00' },
  pm2: { start: '16:15', end: '18:30' }
}

// 兼容旧逻辑命名：默认代表签到窗口。
const SLOT_WINDOWS = SLOT_CHECKIN_WINDOWS

// 补签退时间窗：slot 实际时段 + 60 分钟加班容忍
// 补签退可能晚于 slot 结束时间（成员实际下班时间），所以单独定义一个更宽的窗口
const SUPP_WINDOWS = {
  am1: { start: '08:00', end: '11:00' },  // 10:00 + 60
  am2: { start: '10:00', end: '13:00' },  // 12:00 + 60
  pm1: { start: '14:30', end: '17:00' },  // 16:00 + 60
  pm2: { start: '16:00', end: '18:30' }   // 17:30 + 60
}

// 各 slot 的标准时长（小时），用于：
// 1) "已签到未签退"时估算工时
// 2) **配对后截断**：成员正常签到签退最多只能获得该 slot 的标准时长，超出部分必须靠补报
// 2026-07-02 修正：之前固定 2h 估算 + 不截断配对，导致 6/3 那种 09:52-12:02 被算成 2.5h、6/9 那种跨天补签退错填算成 14h
const SLOT_HOURS = {
  am1: 2,    // 8:00-10:00
  am2: 2,    // 10:00-12:00
  pm1: 1.5,  // 14:30-16:00
  pm2: 1.5,  // 16:00-17:30
}

// 2026-07-02 v3：每个 slot 的标准时段（分钟数），用于多 slot 工时分配
// 和 SLOT_WINDOWS（±15min buffer 的签到窗口）区别开，这里是严格的 slot 时段边界
const SLOT_STANDARD_WINDOWS = {
  am1: { startMin:  480, endMin:  600 },  // 8:00-10:00
  am2: { startMin:  600, endMin:  720 },  // 10:00-12:00
  pm1: { startMin:  870, endMin:  960 },  // 14:30-16:00
  pm2: { startMin:  960, endMin: 1050 },  // 16:00-17:30
}

// ========== v8.12.0 连续两班合并 ==========
// 背景：成员今天被排了「14:30-16:00 + 16:00-17:30」这种两班连排，
//       原实现要在 16:00 再签到一次，中途还会同时收到「签退提醒 + 签到提醒」。
// 判定规则：前班 endMin === 后班 startMin（无缝衔接）才算连续：
//   am1(8:00-10:00) + am2(10:00-12:00) → 上午段 8:00-12:00
//   pm1(14:30-16:00) + pm2(16:00-17:30) → 下午段 14:30-17:30
// 合并之后：只签到一次、只签退一次；衔接时刻不再发提醒；评价仍按单班分开。
const SLOT_SEGMENT_GROUPS = (function () {
  const order = ['am1', 'am2', 'pm1', 'pm2']
  const groups = []
  let cur = null
  for (const sid of order) {
    const w = SLOT_STANDARD_WINDOWS[sid]
    if (!w) continue
    if (cur && cur.endMin === w.startMin) {
      cur.slotIds.push(sid)
      cur.endMin = w.endMin
    } else {
      cur = { slotIds: [sid], startMin: w.startMin, endMin: w.endMin }
      groups.push(cur)
    }
  }
  return groups.map(g => ({
    id: 'seg-' + g.slotIds.join('-'),
    slotIds: g.slotIds,
    startMin: g.startMin,
    endMin: g.endMin
  }))
})()

// 某个 slot 属于哪一段（连续两班）
function getSlotSegmentGroup(slotId) {
  if (!slotId) return null
  for (const g of SLOT_SEGMENT_GROUPS) {
    if (g.slotIds.indexOf(slotId) >= 0) return g
  }
  return null
}

// 两个 slot 是否属于同一段
function isSameSlotSegment(a, b) {
  const ga = getSlotSegmentGroup(a)
  const gb = getSlotSegmentGroup(b)
  return !!(ga && gb && ga.id === gb.id)
}

// 构造一个「值班段」
// merged = true 表示这是两班合并段（只签到一次、只签退一次）
function makeDutySegment(slotIds, startMin, endMin, merged) {
  const firstSlot = slotIds[0]
  const lastSlot = slotIds[slotIds.length - 1]
  const firstCheckin = SLOT_CHECKIN_WINDOWS[firstSlot] || {}
  const lastCheckin = SLOT_CHECKIN_WINDOWS[lastSlot] || {}
  const firstCheckout = SLOT_CHECKOUT_WINDOWS[firstSlot] || {}
  const lastCheckout = SLOT_CHECKOUT_WINDOWS[lastSlot] || {}
  return {
    id: 'seg-' + slotIds.join('-'),
    slotIds: slotIds.slice(),
    firstSlot,
    lastSlot,
    merged: !!merged,
    startMin,
    endMin,
    label: minutesToHHMM(startMin) + '-' + minutesToHHMM(endMin),
    // 签到窗口：首班开始前 15 分钟 ~ 末班结束（合并段允许中途补签）
    checkinWindow: {
      start: firstCheckin.start || '',
      end: (merged ? lastCheckin.end : firstCheckin.end) || ''
    },
    // 签退窗口：合并段要等最后一班开始了才能签退，避免中途误签退丢掉后一班
    checkoutWindow: {
      start: (merged ? lastCheckout.start : firstCheckout.start) || '',
      end: lastCheckout.end || ''
    }
  }
}

// 成员在指定日期的「值班段」列表
// 只有当连续两班都在该成员当天排班里时，才合并成一段；
// 否则按单班处理（原来就是一个班一个班打卡）。
function getMemberDutySegments(store, date, name) {
  const memberSlots = getMemberScheduledSlots(store, date, name)
  const segments = []
  for (const g of SLOT_SEGMENT_GROUPS) {
    const mine = g.slotIds.filter(sid => memberSlots.indexOf(sid) >= 0)
    if (!mine.length) continue
    if (mine.length === g.slotIds.length) {
      segments.push(makeDutySegment(g.slotIds, g.startMin, g.endMin, true))
    } else {
      for (const sid of mine) {
        const w = SLOT_STANDARD_WINDOWS[sid]
        segments.push(makeDutySegment([sid], w.startMin, w.endMin, false))
      }
    }
  }
  segments.sort((a, b) => a.startMin - b.startMin)
  return segments
}

// 成员当天某个 slot 所在的值班段（没有段就返回 null）
function getMemberDutySegmentForSlot(store, date, name, slotId) {
  if (!slotId) return null
  const segs = getMemberDutySegments(store, date, name)
  for (const seg of segs) {
    if (seg.slotIds.indexOf(slotId) >= 0) return seg
  }
  return null
}

// 跨天配对判定：配对时长超过这个阈值视为错配（应改补签退时间），强制按 slot 截断
const MAX_PAIR_DURATION_MIN = 240  // 4 小时

// 2026-07-02 v3：判定 in/out pair 与某个 slot 是否有覆盖
// - 有 outMin：要求 inMin ≤ slotEnd+buf 且 outMin ≥ slotStart-buf（相交）
// - 无 outMin（只有签到）：要求 inMin 落在 slotStart-buf 到 slotEnd+buf 之间
function isPairCoveringSlot(inMin, outMin, slotStart, slotEnd, buf) {
  if (outMin === null || outMin === undefined) {
    return inMin >= slotStart - buf && inMin <= slotEnd + buf
  }
  return inMin <= slotEnd + buf && outMin >= slotStart - buf
}

function slotOverlapMinutes(inMin, outMin, slotStart, slotEnd, buf) {
  if (outMin === null || outMin === undefined) return 0
  const adjustedOut = outMin < inMin ? outMin + 24 * 60 : outMin
  const start = Math.max(inMin, slotStart - buf)
  const end = Math.min(adjustedOut, slotEnd + buf)
  return Math.max(0, end - start)
}

// 按 in-time 推断所属 slot（in-record 没有 slotId 时的回退方案）
function slotByInTime(timeStr) {
  const m = timeToMinutes(timeStr)
  if (m >= 7.75*60 && m < 10.25*60) return 'am1'   // 7:45-10:15
  if (m >= 9.75*60 && m < 12.25*60) return 'am2'   // 9:45-12:15
  if (m >= 14.25*60 && m < 16.25*60) return 'pm1'  // 14:15-16:15
  if (m >= 15.75*60 && m < 17.75*60) return 'pm2'  // 15:45-17:45
  return null
}

// 2026-07-02 v3：获取某成员在指定日期实际排班的所有 slot（合并换班覆盖）
function getMemberScheduledSlots(store, dateStr, name) {
  const weekday = getScheduleWeekday(dateStr, store)
  const slotIds = []
  if (!weekday || !['周一','周二','周三','周四','周五'].includes(weekday)) return slotIds
  if (!isScheduledDateInPeriod(store, dateStr)) return slotIds
  for (const slotId of ['am1', 'am2', 'pm1', 'pm2']) {
    const members = getEffectiveSlotMembers(store, dateStr, weekday, slotId)
    if (members.includes(name)) slotIds.push(slotId)
  }
  return slotIds
}

function roundedHalfHourFromMinutes(minutes) {
  return Math.ceil((Math.max(0, minutes) / 60) * 2) / 2
}

function calculateAutoOvertimeHours(slotId, inTime, outTime) {
  const standardWin = SLOT_STANDARD_WINDOWS[slotId]
  if (!standardWin) return 0
  const outMin = timeToMinutes(outTime)
  let adjustedOut = outMin
  if (adjustedOut < standardWin.startMin) adjustedOut += 24 * 60
  const excessMinutes = adjustedOut - standardWin.endMin
  if (excessMinutes <= 15) return 0
  return Math.ceil((excessMinutes - 15) / 30) * 0.5
}

function beijingDateMinutesToIso(dateStr, minutes) {
  const [year, month, day] = String(dateStr).split('-').map(Number)
  const utcMs = Date.UTC(year, month - 1, day, 0, minutes, 0) - 8 * 3600 * 1000
  return new Date(utcMs).toISOString()
}

function hasCheckoutForCheckin(checkins, checkinRecord) {
  const inMin = timeToMinutes(checkinRecord.time)
  return checkins.some(c => {
    if (c.name !== checkinRecord.name || c.date !== checkinRecord.date || c.type !== 'out') return false
    if (c.isSupp) return timeToMinutes(c.time) >= inMin
    const outSlot = c.slotId || ''
    const inSlot = checkinRecord.slotId || ''
    if (outSlot === inSlot) return timeToMinutes(c.time) >= inMin
    // v8.12.0：连续两班合并后，签到记首班、签退记末班 → 同段内也算闭合
    if (outSlot && inSlot && isSameSlotSegment(outSlot, inSlot)) return timeToMinutes(c.time) >= inMin
    return false
  })
}

// 该成员在这一段里是否已经签到过
function hasCheckinInSegment(checkins, name, date, seg) {
  return checkins.some(c => (
    c.name === name &&
    c.date === date &&
    c.type === 'in' &&
    seg.slotIds.indexOf(c.slotId || '') >= 0
  ))
}

// 该成员在这一段里最近一次「还没闭合」的签到
function findOpenCheckinInSegment(checkins, name, date, seg) {
  return checkins
    .filter(c => c.name === name && c.date === date && c.type === 'in' && seg.slotIds.indexOf(c.slotId || '') >= 0)
    .sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
    .find(c => !hasCheckoutForCheckin(checkins, c)) || null
}

// 该成员今天最近一次签到（不管有没有签退）
function findLatestCheckinOfDay(checkins, name, date) {
  return checkins
    .filter(c => c.name === name && c.date === date && c.type === 'in')
    .sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))[0] || null
}

// 这一段里已经存在的签退记录（优先正常签退，其次时间最晚）
function findCheckoutInSegment(checkins, inRecord, seg) {
  const inMin = timeToMinutes(inRecord.time)
  const slots = seg ? seg.slotIds : [inRecord.slotId || '']
  const cands = checkins.filter(c => (
    c.name === inRecord.name &&
    c.date === inRecord.date &&
    c.type === 'out' &&
    ((c.isSupp && !c.slotId) || slots.indexOf(c.slotId || '') >= 0) &&
    timeToMinutes(c.time) >= inMin
  ))
  const normal = cands.filter(c => !c.isSupp)
  const pool = normal.length ? normal : cands
  return pool.sort((a, b) => timeToMinutes(b.time) - timeToMinutes(a.time))[0] || null
}

function findOpenCheckin(checkins, name, date, slotId) {
  return checkins
    .filter(c => c.name === name && c.date === date && c.type === 'in' && (!slotId || c.slotId === slotId))
    .sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
    .find(c => !hasCheckoutForCheckin(checkins, c)) || null
}

function hasCheckinForSlot(checkins, name, date, slotId) {
  return checkins.some(c => c.name === name && c.date === date && c.type === 'in' && c.slotId === slotId)
}

function recordKey(record) {
  return record.id || `${record.type || ''}|${record.slotId || ''}|${record.time || ''}|${record.isSupp ? 'supp' : ''}`
}

function chooseLaterRecord(a, b) {
  if (!a) return b
  return timeToMinutes(b.time) >= timeToMinutes(a.time) ? b : a
}

function chooseCheckoutRecord(a, b) {
  if (!a) return b
  const priority = rec => rec && rec.isSupp ? 3 : rec && !rec.autoCheckout ? 2 : 1
  const pa = priority(a)
  const pb = priority(b)
  if (pb !== pa) return pb > pa ? b : a
  return chooseLaterRecord(a, b)
}

function getRecordSlotId(record, keptIns) {
  if (record.slotId) return record.slotId
  const inferred = slotByInTime(record.time)
  if (inferred) return inferred
  if (!keptIns || keptIns.length === 0) return 'unknown'
  const outMin = timeToMinutes(record.time)
  let best = null
  for (const iRec of keptIns) {
    const inMin = timeToMinutes(iRec.time)
    if (inMin <= outMin && (!best || inMin > timeToMinutes(best.time))) best = iRec
  }
  return (best && best.slotId) || 'unknown'
}

// 工时统计只认每人每天每个班次的一组有效打卡。
// 网络延迟/重复点击可能写入多条相同班次的 in/out；这里保留最早签到、最合适签退，
// 防止历史脏数据在月度工时里被重复累加。
function dedupeCheckinsForWorkTime(records) {
  const insBySlot = {}
  records
    .filter(r => r.type === 'in')
    .forEach(record => {
      const slotId = getRecordSlotId(record)
      const current = insBySlot[slotId]
      if (!current || timeToMinutes(record.time) < timeToMinutes(current.time)) {
        insBySlot[slotId] = { ...record, slotId: record.slotId || (slotId === 'unknown' ? '' : slotId) }
      }
    })

  const keptIns = Object.values(insBySlot)
  const outsBySlot = {}
  records
    .filter(r => r.type === 'out')
    .forEach(record => {
      const slotId = getRecordSlotId(record, keptIns)
      const normalized = { ...record, slotId: record.slotId || (slotId === 'unknown' ? '' : slotId) }
      outsBySlot[slotId] = chooseCheckoutRecord(outsBySlot[slotId], normalized)
    })

  return keptIns
    .concat(Object.values(outsBySlot))
    .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')))
}

function autoCloseExpiredCheckins(store, nowDate) {
  const checkins = store.checkins || []
  const today = getBeijingDateString()
  const nowHHMM = getBeijingTimeHHMM()
  let changed = false
  for (const record of checkins.slice()) {
    if (record.type !== 'in' || !record.slotId || hasCheckoutForCheckin(checkins, record)) continue
    // v8.12.0：连续两班合并时，按「整段」判断过期（签退记末班）
    const seg = getMemberDutySegmentForSlot(store, record.date, record.name, record.slotId)
    const effSlot = seg ? seg.lastSlot : record.slotId
    const checkoutWin = SLOT_CHECKOUT_WINDOWS[effSlot]
    const standardWin = seg
      ? { startMin: seg.startMin, endMin: seg.endMin }
      : SLOT_STANDARD_WINDOWS[record.slotId]
    if (!checkoutWin || !standardWin) continue
    const expired = record.date < today || (record.date === today && nowHHMM > checkoutWin.end)
    if (!expired) continue
    const autoTime = beijingDateMinutesToIso(record.date, standardWin.endMin)
    checkins.push({
      id: `auto_out_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name: record.name,
      date: record.date,
      time: autoTime,
      type: 'out',
      slotId: effSlot,
      lat: null,
      lng: null,
      autoCheckout: true,
      source: 'auto_checkout',
      checkinId: record.id || '',
      createdAt: (nowDate || new Date()).toISOString()
    })
    changed = true
  }
  store.checkins = checkins
  return changed
}

// 打卡地点围栏（中山大学南校园岭南行政中心）
const CHECKIN_LOCATION = {
  name: '岭南行政中心（中山大学南校园）',
  lat: 23.1036,
  lng: 113.2936,
  radius: 200 // 米
}

// 计算两个经纬度之间的球面距离（Haversine公式，返回米）
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000 // 地球半径（米）
  const toRad = d => d * Math.PI / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng/2)**2
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
  return R * c
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0
  ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0
  ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0
  return ret
}

function transformLng(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0
  ret += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0
  ret += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0
  return ret
}

function isOutOfChina(lat, lng) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function wgs84ToGcj02(lat, lng) {
  if (isOutOfChina(lat, lng)) return { lat, lng }
  const a = 6378245.0
  const ee = 0.00669342162296594323
  let dLat = transformLat(lng - 105.0, lat - 35.0)
  let dLng = transformLng(lng - 105.0, lat - 35.0)
  const radLat = lat / 180.0 * Math.PI
  let magic = Math.sin(radLat)
  magic = 1 - ee * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * Math.PI)
  dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * Math.PI)
  return { lat: lat + dLat, lng: lng + dLng }
}

function checkinDistanceMeters(lat, lng) {
  const wgsDistance = haversineDistance(lat, lng, CHECKIN_LOCATION.lat, CHECKIN_LOCATION.lng)
  const gcjCenter = wgs84ToGcj02(CHECKIN_LOCATION.lat, CHECKIN_LOCATION.lng)
  const gcjDistance = haversineDistance(lat, lng, gcjCenter.lat, gcjCenter.lng)
  return Math.min(wgsDistance, gcjDistance)
}

// 获取北京时间的 HH:MM 字符串
function getBeijingTimeHHMM() {
  const now = new Date()
  // 北京时间 = UTC+8
  const beijingMs = now.getTime() + 8 * 3600 * 1000
  const beijing = new Date(beijingMs)
  return beijing.toISOString().slice(11, 16)
}

// 获取用户今天所有可打卡班次（在时间窗口内的）
function getTodaySlots(store, name) {
  const schedule = store.schedule || {}
  const today = getBeijingDateString()
  const todayWeekday = getScheduleWeekday(today, store)
  if (!todayWeekday) return []
  const daySchedule = schedule[todayWeekday]
  if (!daySchedule) return []
  const nowHHMM = getBeijingTimeHHMM()
  const result = []
  for (const slotId of Object.keys(daySchedule)) {
    const members = getEffectiveSlotMembers(store, today, todayWeekday, slotId)
    if (Array.isArray(members) && members.includes(name)) {
      const win = SLOT_CHECKIN_WINDOWS[slotId]
      if (win && nowHHMM >= win.start && nowHHMM <= win.end) {
        result.push({ slotId, date: today, ...win })
      }
    }
  }
  return result
}

function getMemberTodayStatus(store, name, nowDate) {
  const today = nowDate || getBeijingDateString()
  const todayWeekday = getScheduleWeekday(today, store)
  const nowHHMM = getBeijingTimeHHMM()
  const notice = getScheduleDateNotice(store, today)
  const shifts = getEffectiveShiftsForMember(store, name)
    .filter(s => s.date === today)
    .map(s => {
      const slotId = s.slotId || s.slot
      const records = (store.checkins || [])
        .filter(c => c.name === name && c.date === today && c.slotId === slotId)
        .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')))
      let latestIn = null
      let latestOut = null
      for (const record of records) {
        if (record.type === 'in') latestIn = record
        if (record.type === 'out' && latestIn) latestOut = record
      }
      let status = 'pending'
      if (latestIn && latestOut) status = 'completed'
      else if (latestIn) status = 'in_progress'
      const checkinWin = SLOT_CHECKIN_WINDOWS[slotId]
      const checkoutWin = SLOT_CHECKOUT_WINDOWS[slotId]
      const inWindow = !!(checkinWin && nowHHMM >= checkinWin.start && nowHHMM <= checkinWin.end)
      const outWindow = !!(checkoutWin && nowHHMM >= checkoutWin.start && nowHHMM <= checkoutWin.end)
      const standard = SLOT_STANDARD_WINDOWS[slotId] || null
      return {
        ...s,
        day: s.day || todayWeekday || dateToWeekday(today),
        slotId,
        startMin: standard ? standard.startMin : null,
        endMin: standard ? standard.endMin : null,
        status,
        statusText: status === 'completed' ? '已签退' : status === 'in_progress' ? '值班中' : '未签到',
        checkinAt: latestIn ? latestIn.time : null,
        checkoutAt: latestOut ? latestOut.time : null,
        canCheckin: status === 'pending' && inWindow,
        canCheckout: status === 'in_progress' && outWindow
      }
    })
  // v8.12.0：段级状态 —— 连续两班合并成一段，只签到一次、只签退一次
  const segments = buildTodaySegments(store, name, today, todayWeekday, nowHHMM)
  return { date: today, weekday: todayWeekday || dateToWeekday(today), notice, shifts, segments }
}

// v8.12.0：段级状态（连续两班合并后的一段）
function buildTodaySegments(store, name, date, weekday, nowHHMM) {
  const checkins = store.checkins || []
  return getMemberDutySegments(store, date, name).map(seg => {
    const records = checkins
      .filter(c => c.name === name && c.date === date && seg.slotIds.indexOf(c.slotId || '') >= 0)
      .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')))
    let latestIn = null
    let latestOut = null
    for (const record of records) {
      if (record.type === 'in') latestIn = record
      else if (record.type === 'out' && (!latestIn || timeToMinutes(record.time) >= timeToMinutes(latestIn.time))) latestOut = record
    }
    // 合并段中途就签退了 → 仍算「值班中」，下班还能再签一次
    const earlyOut = !!(latestOut && seg.merged && timeToMinutes(latestOut.time) < seg.endMin)
    const outWindowClosed = !!(seg.checkoutWindow.end && nowHHMM > seg.checkoutWindow.end)
    let status = 'pending'
    if (latestIn && latestOut && (!earlyOut || outWindowClosed)) status = 'completed'
    else if (latestIn) status = 'in_progress'
    const inWindow = !!(seg.checkinWindow.start && nowHHMM >= seg.checkinWindow.start && nowHHMM <= seg.checkinWindow.end)
    const outWindow = !!(seg.checkoutWindow.start && nowHHMM >= seg.checkoutWindow.start && nowHHMM <= seg.checkoutWindow.end)
    return {
      id: seg.id,
      slotId: seg.firstSlot,
      slotIds: seg.slotIds,
      slotLabel: seg.label,
      label: seg.label,
      day: weekday || dateToWeekday(date),
      date,
      merged: seg.merged,
      startMin: seg.startMin,
      endMin: seg.endMin,
      status,
      statusText: status === 'completed' ? '已签退' : status === 'in_progress' ? '值班中' : '未签到',
      checkinAt: latestIn ? latestIn.time : null,
      checkoutAt: latestOut ? latestOut.time : null,
      canCheckin: status === 'pending' && inWindow,
      canCheckout: status === 'in_progress' && outWindow
    }
  })
}

app.get('/api/member/today-status', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (autoCloseExpiredCheckins(store)) await writeStore({ checkins: store.checkins })
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    res.json({ ok: true, ...getMemberTodayStatus(store, name) })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：本月月度统计（小程序端打卡页四宫格用）
// 口径与网页端首页一致：
//   shiftCount = 本月签到次数（每个 in 记 1 次）+ 已批准补报次数
//   totalHours = calculateMemberWorkTime 的 totalHours（已含补报）
//   totalPay   = calculateMemberWorkTime 的 totalPay（25 元/小时）
app.get('/api/member/monthly-stats', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const now = new Date()
    const year = now.getFullYear()
    const month = now.getMonth() + 1
    const workData = calculateMemberWorkTime(store, name, year, month)
    const daily = workData.daily || []
    let shiftCount = 0
    daily.forEach(d => {
      shiftCount += (d.checkinSlots || []).length
      shiftCount += (d.approvedOvertimes || []).length
    })
    res.json({
      ok: true,
      year,
      month,
      shiftCount,
      totalHours: Math.round((workData.totalHours || 0) * 10) / 10,
      totalPay: Math.round((workData.totalPay || 0) * 10) / 10,
      workDays: workData.workDays || 0
    })
  } catch (e) {
    console.error('[monthly-stats] 计算失败:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})
// ========== v7.3 班次评价（忙碌程度星级，1-5 星） ==========
// 成员对自己值过的班次打分（一次班次一条记录，重复评价 = 更新）。
// 聚合口径：按 day+slotId 汇总平均星级 → 作为下一次选班的参考。
function getShiftRatingList(store) {
  if (!Array.isArray(store.shiftRatings)) store.shiftRatings = []
  return store.shiftRatings
}

// 按 slot（周X+时段）聚合平均星级
function aggregateSlotRatings(store) {
  const list = getShiftRatingList(store)
  const map = {}
  list.forEach(r => {
    const key = r.day + '|' + r.slotId
    if (!map[key]) map[key] = { day: r.day, slotId: r.slotId, count: 0, sum: 0, avg: 0 }
    map[key].count += 1
    map[key].sum += Number(r.stars) || 0
  })
  Object.keys(map).forEach(k => {
    map[k].avg = Math.round((map[k].sum / map[k].count) * 100) / 100
  })
  return map
}

// 判断某成员是否真的值过某个具体日期的班次。
// 注意：历史班次在 confirmedPeriods 归档里，当前 schedule 里查不到。
function wasMemberOnSlot(store, name, date, day, slotId) {
  if (!date || !day || !slotId) return false
  try {
    if (getEffectiveSlotMembers(store, date, day, slotId).includes(name)) return true
  } catch (e) { /* ignore */ }
  const periods = Array.isArray(store.confirmedPeriods) ? store.confirmedPeriods : []
  for (const p of periods) {
    const s = p.start ? String(p.start).slice(0, 10) : null
    const e = p.end ? String(p.end).slice(0, 10) : null
    if (!s || !e || date < s || date > e) continue
    const list = getScheduleList(p.schedule || {}, day, slotId)
    if (Array.isArray(list) && list.includes(name)) return true
  }
  return false
}

// 成员：给某个具体班次打星（1-5）
app.post('/api/member/rate-shift', async (req, res) => {
  try {
    const { name, date, day, slotId, stars, comment } = req.body
    if (!name || !date || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    const s = Number(stars)
    if (!Number.isInteger(s) || s < 1 || s > 5) return res.json({ ok: false, msg: '星级必须是 1-5 的整数' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    if (dateToWeekday(date) !== day) return res.json({ ok: false, msg: '日期与周几不匹配' })
    if (!wasMemberOnSlot(store, name, date, day, slotId)) {
      return res.json({ ok: false, msg: '你不在该班次中，无法评价' })
    }
    const list = getShiftRatingList(store)
    const existing = list.find(r => r.name === name && r.date === date && r.day === day && r.slotId === slotId)
    const now = getBeijingDateTimeString()
    if (existing) {
      existing.stars = s
      existing.comment = String(comment || '').slice(0, 200)
      existing.updatedAt = now
    } else {
      list.push({
        id: 'rate_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        name, date, day, slotId,
        stars: s,
        comment: String(comment || '').slice(0, 200),
        createdAt: now,
        updatedAt: now
      })
    }
    await writeStore({ shiftRatings: list })
    const agg = aggregateSlotRatings(store)
    const key = day + '|' + slotId
    res.json({
      ok: true,
      msg: existing ? '评价已更新' : '评价成功',
      rating: existing || list[list.length - 1],
      slotAvg: agg[key] ? agg[key].avg : s,
      slotCount: agg[key] ? agg[key].count : 1
    })
  } catch (e) {
    console.error('[rate-shift] 评价失败:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：撤销（清除）自己给出的某条评价，用于「重评」
app.post('/api/member/rate-shift/delete', async (req, res) => {
  try {
    const { name, date, day, slotId } = req.body
    if (!name || !date || !day || !slotId) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const list = getShiftRatingList(store)
    const idx = list.findIndex(r => r.name === name && r.date === date && r.day === day && r.slotId === slotId)
    if (idx < 0) {
      const agg0 = aggregateSlotRatings(store)
      const k0 = day + '|' + slotId
      return res.json({
        ok: true,
        msg: '当前没有评价记录',
        removed: false,
        slotAvg: agg0[k0] ? agg0[k0].avg : null,
        slotCount: agg0[k0] ? agg0[k0].count : 0
      })
    }
    list.splice(idx, 1)
    await writeStore({ shiftRatings: list })
    const agg = aggregateSlotRatings(store)
    const key = day + '|' + slotId
    res.json({
      ok: true,
      msg: '已清除评价，可重新评价',
      removed: true,
      slotAvg: agg[key] ? agg[key].avg : null,
      slotCount: agg[key] ? agg[key].count : 0
    })
  } catch (e) {
    console.error('[rate-shift/delete] 清除评价失败:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：我给出的评价列表
app.get('/api/member/my-ratings', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: true, ratings: [] })
    const store = await readStore()
    const ratings = getShiftRatingList(store)
      .filter(r => r.name === name)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    const agg = aggregateSlotRatings(store)
    res.json({ ok: true, ratings, slotAverages: agg })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：全部班次评价 + 各时段平均星级
app.get('/api/admin/shift-ratings', async (req, res) => {
  try {
    const store = await readStore()
    const list = getShiftRatingList(store)
    const slots = store.timeSlots || defaultStore().timeSlots
    const agg = aggregateSlotRatings(store)
    const slotRows = []
    const days = ['周一','周二','周三','周四','周五']
    days.forEach(day => {
      slots.forEach(slot => {
        const key = day + '|' + slot.id
        const a = agg[key]
        slotRows.push({
          day,
          slotId: slot.id,
          label: slot.label || slot.id,
          avg: a ? a.avg : null,
          count: a ? a.count : 0
        })
      })
    })
    const slotLabelMap = {}
    slots.forEach(sl => { slotLabelMap[sl.id] = sl.label || sl.id })
    const ratings = list.map(r => Object.assign({}, r, { slotLabel: slotLabelMap[r.slotId] || r.slotId }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    res.json({ ok: true, ratings, slots: slotRows })
  } catch (e) {
    console.error('[shift-ratings] 读取失败:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.post('/api/checkin', async (req, res) => {
  try {
    const { name, lat, lng } = req.body
    if (!name) return res.json({ ok: false, msg: '参数缺失' })
    if (isWebFeatureBlocked(req, 'checkin')) {
      return res.json({ ok: false, maintenance: true, msg: WEB_CHECKIN_MAINTENANCE.notice })
    }
    const store = await readStore()
    const now = new Date()
    const today = getBeijingDateString()
    const autoChanged = autoCloseExpiredCheckins(store, now)
    if (autoChanged) await writeStore({ checkins: store.checkins })
    // v8.12.0：按「值班段」判定（连续两班合并成一段，只需签到一次）
    const nowHHMM = getBeijingTimeHHMM()
    const segments = getMemberDutySegments(store, today, name)
    // 兜底：拿不到值班段（排班周期未确认等）→ 退回逐班签到窗口
    const fallbackSegments = segments.length ? [] : getTodaySlots(store, name).map(s => {
      const standard = SLOT_STANDARD_WINDOWS[s.slotId] || { startMin: 0, endMin: 0 }
      return makeDutySegment([s.slotId], standard.startMin, standard.endMin, false)
    })
    const openSegments = segments.concat(fallbackSegments)
      .filter(s => nowHHMM >= s.checkinWindow.start && nowHHMM <= s.checkinWindow.end)
    if (openSegments.length === 0) {
      return res.json({ ok: false, msg: '当前不在签到时间内（班次开始前15分钟至班次结束），无法签到' })
    }
    const checkins = store.checkins || []
    const openInCurrentWindow = openSegments
      .map(seg => findOpenCheckinInSegment(checkins, name, today, seg))
      .find(Boolean)
    if (openInCurrentWindow) {
      return res.json({ ok: true, msg: '已签到，请勿重复点击', record: openInCurrentWindow, duplicate: true, slotLabel: openInCurrentWindow.slotId })
    }
    const slot = openSegments.find(s => !hasCheckinInSegment(checkins, name, today, s))
    if (!slot) {
      return res.json({ ok: true, msg: '该班次已签到，请勿重复点击', duplicate: true })
    }
    // 地点围栏校验
    if (lat != null && lng != null) {
      const dist = checkinDistanceMeters(lat, lng)
      if (dist > CHECKIN_LOCATION.radius) {
        return res.json({ ok: false, msg: `打卡失败：你不在${CHECKIN_LOCATION.name}附近（距离${Math.round(dist)}米，需在${CHECKIN_LOCATION.radius}米内）` })
      }
    } else {
      return res.json({ ok: false, msg: '无法获取你的位置，请在岭南行政中心附近重新尝试并允许定位' })
    }

    // v8.12.0：合并段记首班 slotId（工时计算会把整段算进去）
    const record = { id: `ck_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, name, date: today, time: now.toISOString(), type: 'in', slotId: slot.firstSlot, lat: lat || null, lng: lng || null }
    checkins.push(record)
    await writeStore({ checkins })
    res.json({ ok: true, msg: '签到成功', record, slotLabel: slot.label, segmentId: slot.id })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// POST /api/checkout — 签退（需在时间窗口内）
app.post('/api/checkout', async (req, res) => {
  try {
    const { name, lat, lng } = req.body
    if (!name) return res.json({ ok: false, msg: '参数缺失' })
    if (isWebCheckinMaintenance() && isWebClientRequest(req)) {
      return res.json({ ok: false, maintenance: true, msg: WEB_CHECKIN_MAINTENANCE.notice })
    }
    const store = await readStore()
    const now = new Date()
    const today = getBeijingDateString()
    const autoChanged = autoCloseExpiredCheckins(store, now)
    if (autoChanged) await writeStore({ checkins: store.checkins })
    // v8.12.0：按「值班段」签退 —— 合并段签退记末班 slotId
    const checkins = store.checkins || []
    const checkinRecord = findLatestCheckinOfDay(checkins, name, today)
    if (!checkinRecord) {
      return res.json({ ok: false, msg: '请先签到' })
    }
    const seg = getMemberDutySegmentForSlot(store, today, name, checkinRecord.slotId)
    const outSlot = seg ? seg.lastSlot : checkinRecord.slotId
    // 检查是否仍在签退时间窗口内（北京时间）
    const slotWin = seg ? seg.checkoutWindow : SLOT_CHECKOUT_WINDOWS[checkinRecord.slotId]
    const nowHHMM = getBeijingTimeHHMM()
    if (slotWin && (nowHHMM < slotWin.start || nowHHMM > slotWin.end)) {
      return res.json({ ok: false, msg: '当前不在签退时间内（班次开始后15分钟至结束后1小时），无法签退' })
    }
    // 地点围栏校验
    if (lat != null && lng != null) {
      const dist = checkinDistanceMeters(lat, lng)
      if (dist > CHECKIN_LOCATION.radius) {
        return res.json({ ok: false, msg: `打卡失败：你不在${CHECKIN_LOCATION.name}附近（距离${Math.round(dist)}米，需在${CHECKIN_LOCATION.radius}米内）` })
      }
    } else {
      return res.json({ ok: false, msg: '无法获取你的位置，请在岭南行政中心附近重新尝试并允许定位' })
    }

    // 已经签过退 → 合并段且是「早退」的话允许改签（下班再来签一次）
    const existingOut = findCheckoutInSegment(checkins, checkinRecord, seg)
    if (existingOut) {
      const earlyOut = !!(seg && seg.merged && !existingOut.isSupp && timeToMinutes(existingOut.time) < seg.endMin)
      if (!earlyOut) {
        return res.json({ ok: true, msg: '今天已经签退过了', record: existingOut, duplicate: true })
      }
      existingOut.time = now.toISOString()
      existingOut.lat = lat || null
      existingOut.lng = lng || null
      await writeStore({ checkins })
      res.json({ ok: true, msg: '签退时间已更新为现在', record: existingOut, updated: true })
      return
    }

    const record = { id: `ck_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, name, date: today, time: now.toISOString(), type: 'out', slotId: outSlot, lat: lat || null, lng: lng || null }
    checkins.push(record)
    const updates = { checkins }
    let autoOvertime = null
    const overtimeHours = calculateAutoOvertimeHours(outSlot, checkinRecord.time, record.time)
    if (overtimeHours > 0) {
      const overtimes = store.overtimes || []
      autoOvertime = {
        id: `auto_ot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        name,
        date: today,
        hours: overtimeHours,
        content: `加班：${seg ? seg.label : getSlotLabel(store, outSlot)}签退超出标准班次，系统自动补报${overtimeHours}小时`,
        status: 'pending',
        source: 'auto_checkout_overtime',
        checkinId: checkinRecord.id || '',
        checkoutId: record.id,
        createdAt: new Date().toISOString()
      }
      overtimes.push(autoOvertime)
      updates.overtimes = overtimes
    }
    await writeStore(updates)
    const msg = autoOvertime
      ? `签退成功，超出标准班次的${autoOvertime.hours}小时已自动申请补报`
      : '签退成功'
    res.json({ ok: true, msg, record, autoOvertime, segmentId: seg ? seg.id : '' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// POST /api/checkout/revoke — 3分钟内撤回签退
app.post('/api/checkout/revoke', async (req, res) => {
  try {
    const { name } = req.body
    if (!name) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const today = getBeijingDateString()
    const checkins = store.checkins || []
    // 找最近一条签退记录
    const outs = checkins.filter(c => c.name === name && c.date === today && c.type === 'out').sort((a,b)=>b.time.localeCompare(a.time))
    if (outs.length === 0) return res.json({ ok: false, msg: '没有可撤回的签退记录' })
    const lastOut = outs[0]
    let lastOutMs;
            if (lastOut.time && lastOut.time.includes('T')) { lastOutMs = new Date(lastOut.time).getTime(); }
            else { const lm = (lastOut.time||'').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/); lastOutMs = lm ? (new Date()).setHours(parseInt(lm[1]),parseInt(lm[2]),0,0) : Date.now(); }
    const diffMs = Date.now() - lastOutMs
    if (diffMs > 180000) return res.json({ ok: false, msg: '超过3分钟，无法撤回' })
    // 删除这条签退记录
    const idx = checkins.indexOf(lastOut)
    if (idx > -1) checkins.splice(idx, 1)
    await writeStore({ checkins })
    res.json({ ok: true, msg: '签退已撤回，恢复为值班中状态' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// POST /api/overtime — 工作补报申请
app.post('/api/overtime', async (req, res) => {
  try {
    const { name, date, hours, content } = req.body
    if (isWebFeatureBlocked(req, 'overtime')) {
      return res.json({ ok: false, maintenance: true, msg: WEB_CHECKIN_MAINTENANCE.notice })
    }
    if (!name || !date || !hours || !content) return res.json({ ok: false, msg: '请填写完整信息' })
    const h = parseFloat(hours)
    if (isNaN(h) || h <= 0 || h > 24) return res.json({ ok: false, msg: '工作时长需为正数且不超过24小时' })
    const store = await readStore()
    const overtimes = store.overtimes || []
    overtimes.push({
      id: Date.now().toString(36), name, date, hours: h, content,
      status: 'pending', createdAt: new Date().toISOString()
    })
    await writeStore({ overtimes })
    res.json({ ok: true, msg: '补报申请已提交，等待管理员审核' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// GET /api/overtime?name=xxx — 个人补报记录
app.get('/api/overtime', async (req, res) => {
  try {
    const name = req.query.name
    const store = await readStore()
    let list = store.overtimes || []
    if (name) list = list.filter(o => o.name === name)
    list.sort((a,b) => b.createdAt.localeCompare(a.createdAt))
    res.json({ ok: true, list })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// POST /api/admin/overtime/approve — 审核补报
app.post('/api/admin/overtime/approve', async (req, res) => {
  try {
    const { id, action } = req.body  // action: approve | reject
    if (!id || !action) return res.json({ ok: false, msg: '参数缺失' })
    if (action !== 'approve' && action !== 'reject') return res.json({ ok: false, msg: '操作无效' })
    const store = await readStore()
    const overtimes = store.overtimes || []
    const item = overtimes.find(o => o.id === id)
    if (!item) return res.json({ ok: false, msg: '记录不存在' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已处理过' })
    item.reviewHistory = item.reviewHistory || []
    item.reviewHistory.push({
      from: item.status,
      to: action === 'approve' ? 'approved' : 'rejected',
      at: new Date().toISOString()
    })
    item.status = action === 'approve' ? 'approved' : 'rejected'
    item.reviewedAt = new Date().toISOString()
    await writeStore({ overtimes })
    res.json({ ok: true, msg: action === 'approve' ? '已批准补报' : '已拒绝补报' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// POST /api/admin/overtime/reopen — 撤回已处理补报，重新进入待审核
app.post('/api/admin/overtime/reopen', async (req, res) => {
  try {
    const { id } = req.body || {}
    if (!id) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    const overtimes = store.overtimes || []
    const item = overtimes.find(o => o.id === id)
    if (!item) return res.json({ ok: false, msg: '记录不存在' })
    if (item.status === 'pending') return res.json({ ok: false, msg: '该申请已是待审核状态' })
    item.reviewHistory = item.reviewHistory || []
    item.reviewHistory.push({
      from: item.status,
      to: 'pending',
      at: new Date().toISOString(),
      action: 'reopen'
    })
    item.status = 'pending'
    item.reopenedAt = new Date().toISOString()
    delete item.reviewedAt
    await writeStore({ overtimes })
    res.json({ ok: true, msg: '已撤回处理，可重新审核' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// GET /api/my-checkins?name=xxx — 获取个人打卡记录

// 调试：查看打卡数据格式（临时）
app.get('/api/debug-checkins', async (req, res) => {
  try {
    const name = req.query.name || '周子曦'
    const store = await readStore()
    const allCheckins = store.checkins || []
    const userCheckins = allCheckins.filter(c => c.name === name)
    res.json({
      totalCheckinsInStore: allCheckins.length,
      userCheckinsCount: userCheckins.length,
      sample: userCheckins.slice(0, 10).map(c => ({
        date: c.date,
        time: c.time,
        type: c.type,
        isSupp: c.isSupp,
        timeType: typeof c.time,
        timeLength: c.time ? c.time.length : null
      }))
    })
  } catch (e) {
    res.json({ error: e.message })
  }
})

app.get('/api/my-checkins', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ checkins: [], stats: {} })
    const store = await readStore()
    if (autoCloseExpiredCheckins(store)) await writeStore({ checkins: store.checkins })
    const checkins = (store.checkins || []).filter(c => c.name === name).sort((a, b) => a.time.localeCompare(b.time))

    // 统计：使用与 calculateMemberWorkTime 相同的精确配对逻辑
    const byDate = {}
    checkins.forEach(c => {
      if (!byDate[c.date]) byDate[c.date] = []
      byDate[c.date].push(c)
    })

    let totalMinutes = 0
    let completedShifts = 0  // 每次签到=1次值班

    Object.keys(byDate).forEach(date => {
      const recs = byDate[date].sort((a, b) => a.time.localeCompare(b.time))
      const ins = recs.filter(r => r.type === 'in')
      const outs = recs.filter(r => r.type === 'out' && !r.isSupp)  // 过滤补签退
      const usedOuts = new Set()

      ins.forEach(iRec => {
        completedShifts++  // 每次签到计入一次值班
        const iMin = timeToMinutes(iRec.time)

        // 找时间最近的未使用签退
        let bestOut = null
        for (const o of outs) {
          if (usedOuts.has(o.id || o.time)) continue
          const oMin = timeToMinutes(o.time)
          if (oMin >= iMin) {
            if (!bestOut || oMin < timeToMinutes(bestOut.time)) bestOut = o
          }
        }
        // 跨天情况（如凌晨签退）
        if (!bestOut) {
          for (const o of outs) {
            if (usedOuts.has(o.id || o.time)) continue
            const oMin = timeToMinutes(o.time)
            if (oMin < iMin) {
              if (!bestOut || oMin > timeToMinutes(bestOut.time)) bestOut = o
            }
          }
        }

        if (bestOut) {
          usedOuts.add(bestOut.id || bestOut.time)
          let diffMinutes = timeToMinutes(bestOut.time) - iMin
          if (diffMinutes < 0) diffMinutes += 24 * 60
          totalMinutes += diffMinutes
        }
      })
    })

    const totalHours = Math.round(totalMinutes / 60 * 10) / 10

    res.json({
      checkins,
      stats: {
        totalCheckins: checkins.filter(c => c.type === 'in').length,
        totalCheckouts: checkins.filter(c => c.type === 'out').length,
        completedDays: completedShifts,
        totalHours: totalHours
      }
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// GET /api/admin/checkins?date=YYYY-MM-DD — 管理员查看所有打卡记录
app.get('/api/admin/checkins', async (req, res) => {
  try {
    const store = await readStore()
    if (autoCloseExpiredCheckins(store)) await writeStore({ checkins: store.checkins })
    let checkins = store.checkins || []
    if (req.query.date) {
      checkins = checkins.filter(c => c.date === req.query.date)
    }
    checkins.sort((a, b) => b.time.localeCompare(a.time))
    res.json({ ok: true, checkins })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：查看本月（或指定月份）各成员值班情况
// 优先使用排班周期（scheduleStart/scheduleEnd）与查询月份的交集；
// 若没有排班周期，则按自然月统计。
// 每条班次附带打卡状态：completed(已签到+签退) / in_progress(签到未签退) /
//   missed(过去未打卡) / supp_completed(补签退) / today(今天未打卡) / pending(未来)
app.get('/api/admin/monthly-shifts', async (req, res) => {
  try {
    const store = await readStore()
    if (autoCloseExpiredCheckins(store)) await writeStore({ checkins: store.checkins })
    // 默认本月（北京时间）
    const beijingMs = Date.now() + 8 * 3600 * 1000
    const beijingNow = new Date(beijingMs)
    const year  = parseInt(req.query.year)  || beijingNow.getFullYear()
    const month = parseInt(req.query.month) || (beijingNow.getMonth() + 1)
    if (!year || !month || month < 1 || month > 12) {
      return res.status(400).json({ ok: false, msg: '年份或月份无效' })
    }

    // 本月自然范围（按北京时间字符串，避免服务器时区错位）
    const p2 = n => (n < 10 ? '0' + n : '' + n)
    const monthStartStr = `${year}-${p2(month)}-01`
    const daysInMonth = new Date(year, month, 0).getDate()
    const monthEndStr   = `${year}-${p2(month)}-${p2(daysInMonth)}`

    // 与排班周期取交集
    const schedStart = store.scheduleStart ? String(store.scheduleStart).slice(0, 10) : null
    const schedEnd   = store.scheduleEnd   ? String(store.scheduleEnd).slice(0, 10)   : null
    let effStart = monthStartStr
    let effEnd   = monthEndStr
    let periodSource = 'month'
    if (schedStart && schedEnd) {
      effStart = monthStartStr > schedStart ? monthStartStr : schedStart
      effEnd   = monthEndStr   < schedEnd   ? monthEndStr   : schedEnd
      periodSource = 'schedule'
    }

    const today = getBeijingDateString()
    const days = ['周一','周二','周三','周四','周五']
    const slotIds = ['am1','am2','pm1','pm2']
    const slotInfo = store.timeSlots || defaultStore().timeSlots
    const checkins = store.checkins || []
    const members = store.members || []
    const schedule = store.schedule || {}

    const result = []
    for (const name of members) {
      const shifts = []
      for (const day of days) {
        const dayData = schedule[day]
        if (!dayData || typeof dayData !== 'object') continue
        // 本月内本星期对应的所有日期
        const dates = listScheduleDatesForWeekday(store, effStart, effEnd, day)
        for (const date of dates) {
          for (const slotId of slotIds) {
            const list = dayData[slotId]
            if (!Array.isArray(list) || !list.includes(name)) continue
            // 应用换班覆盖（如果该成员当日因换班不在该班次，则跳过）
            const effectiveMembers = getEffectiveSlotMembers(store, date, day, slotId)
            if (!effectiveMembers.includes(name)) continue

            // 打卡状态
            // 补签退记录没有 slotId（成员只填了姓名/日期/时间），需要按 SLOT_WINDOWS 时间窗反查所属 slot
            const sameDay = checkins.filter(c => c.name === name && c.date === date)
            const hasIn   = sameDay.some(c => c.type === 'in' && c.slotId === slotId)
            const hasOut  = sameDay.some(c => c.type === 'out' && c.slotId === slotId && !c.isSupp)
            const suppWin = SUPP_WINDOWS[slotId]
            const suppMatchesSlot = sameDay.some(c => {
              if (c.type !== 'out' || !c.isSupp) return false
              // 已经有 slotId 的补签退：直接比对；没有 slotId 的：按 supp 时间窗匹配
              // supp 窗口比签到窗口更宽（允许 slot 结束后 60min 内补签）
              if (c.slotId) return c.slotId === slotId
              if (!suppWin || !c.time) return false
              const t = String(c.time).slice(0, 5)
              return t >= suppWin.start && t <= suppWin.end
            })

            let status
            if (hasIn && hasOut)             status = 'completed'
            else if (hasIn && suppMatchesSlot) status = 'supp_completed'
            else if (hasIn)                  status = 'in_progress'
            else if (suppMatchesSlot)         status = 'supp_completed'  // 只有补签退无签到的边界
            else if (date < today)            status = 'missed'
            else if (date === today)          status = 'today'
            else                              status = 'pending'

            const sInfo = slotInfo.find(t => t.id === slotId)
            shifts.push({
              date,
              weekday: day,
              slotId,
              slotLabel: sInfo ? sInfo.label : slotId,
              status
            })
          }
        }
      }
      shifts.sort((a, b) => (a.date + a.slotId).localeCompare(b.date + b.slotId))

      const stats = {
        total:       shifts.length,
        completed:   shifts.filter(s => s.status === 'completed' || s.status === 'supp_completed').length,
        inProgress:  shifts.filter(s => s.status === 'in_progress').length,
        missed:      shifts.filter(s => s.status === 'missed').length,
        pending:     shifts.filter(s => s.status === 'pending' || s.status === 'today').length
      }

      // 该成员本月工时（包含打卡 + 已批准的补报；补签退也参与配对）
      const work = calculateMemberWorkTime(store, name, year, month)
      stats.totalHours = work.totalHours
      stats.totalPay   = work.totalPay
      stats.workDays   = work.workDays

      result.push({ name, shifts, stats })
    }

    // 按值班次数降序，再按姓名
    result.sort((a, b) => (b.stats.total - a.stats.total) || a.name.localeCompare(b.name, 'zh'))

    // 总体统计
    const totals = result.reduce((acc, m) => {
      acc.total       += m.stats.total
      acc.completed   += m.stats.completed
      acc.inProgress  += m.stats.inProgress
      acc.missed      += m.stats.missed
      acc.pending     += m.stats.pending
      acc.totalHours  += (m.stats.totalHours || 0)
      acc.totalPay    += (m.stats.totalPay   || 0)
      return acc
    }, { total: 0, completed: 0, inProgress: 0, missed: 0, pending: 0, totalHours: 0, totalPay: 0 })
    totals.totalHours = Math.round(totals.totalHours * 10) / 10
    totals.totalPay   = Math.round(totals.totalPay   * 10) / 10

    res.json({
      ok: true,
      year,
      month,
      period: { start: effStart, end: effEnd, source: periodSource },
      scheduleInfo: {
        scheduleStart: schedStart,
        scheduleEnd:   schedEnd,
        isConfirmed:   !!(schedStart && schedEnd)
      },
      today,
      totals,
      members: result
    })
  } catch (e) {
    console.error('monthly-shifts error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 兼容: POST /api/cancel（直接取消）
app.post('/api/cancel', async (req, res) => {
  try {
    const { name, day, slot } = req.body
    if (!name || !day || !slot) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    // 已确认的排班表不允许取消
    if (store.scheduleStart && store.scheduleEnd) {
      return res.json({ ok: false, msg: '当前排班表已确认生效，暂不可取消。请联系管理员。' })
    }
    // 嵌套格式
    const list = (store.schedule[day] && store.schedule[day][slot]) || []
    if (!list.includes(name)) return res.json({ ok: false, msg: '你不在该班次中' })
    const idx = list.indexOf(name)
    if (idx >= 0) list.splice(idx, 1)
    autoFillFromWaitlist(store, day, slot)
    await writeStore({ schedule: store.schedule, scheduleTime: store.scheduleTime, waitlist: store.waitlist })
    res.json({ ok: true, msg: '已取消' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 兼容: POST /api/cancel-waitlist
app.post('/api/cancel-waitlist', async (req, res) => {
  try {
    const { name, day, slot } = req.body
    const store = await readStore()
    const idx = (store.waitlist || []).findIndex(w => w.name === name && w.day === day && (w.slotId === slot || w.slot === slot))
    if (idx >= 0) store.waitlist.splice(idx, 1)
    await writeStore({ waitlist: store.waitlist })
    res.json({ ok: true, msg: '已退出候补' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// ========== 工时申报 API ==========

// 管理员：开启/关闭本月工时申报
// ========== 2026-07-02 新增：每月例会管理 ==========
// 管理员：获取指定年月的例会定义
app.get('/api/admin/meetings', async (req, res) => {
  try {
    const year = parseInt(req.query.year)
    const month = parseInt(req.query.month)
    if (!year || !month) return res.status(400).json({ ok: false, msg: '缺少year/month参数' })
    const store = await readStore()
    const key = `${year}-${String(month).padStart(2, '0')}`
    const weeks = (store.meetings && store.meetings[key] && store.meetings[key].weeks) || []
    res.json({ ok: true, year, month, weeks })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：保存指定年月的例会定义（替换式，weeks 必传）
// body: { year, month, weeks: [{ week: 1, date: '2026-07-08', hours: 0.5 }, ...] }
app.post('/api/admin/meetings', async (req, res) => {
  try {
    const { year, month, weeks } = req.body || {}
    const y = parseInt(year)
    const m = parseInt(month)
    if (!y || !m || m < 1 || m > 12) return res.status(400).json({ ok: false, msg: '缺少有效的year/month参数' })
    if (!Array.isArray(weeks)) return res.status(400).json({ ok: false, msg: 'weeks 必须为数组' })
    
    const store = await readStore()
    if (!store.meetings) store.meetings = {}
    const key = `${y}-${String(m).padStart(2, '0')}`
    const monthPrefix = `${y}-${String(m).padStart(2, '0')}-`
    const lastDay = new Date(y, m, 0).getDate()
    const monthStart = `${monthPrefix}01`
    const monthEnd = `${monthPrefix}${String(lastDay).padStart(2, '0')}`

    for (const item of weeks) {
      if (!item || !item.date) continue
      if (typeof item.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
        return res.status(400).json({ ok: false, msg: '例会日期格式不正确' })
      }
      if (!item.date.startsWith(monthPrefix)) {
        return res.status(400).json({ ok: false, msg: `例会日期必须在 ${monthStart} 至 ${monthEnd} 之间` })
      }
    }
    
    // 兜底清洗：丢掉非法条目（week 缺失/date 非 YYYY-MM-DD/hours 非有限数）
    const cleaned = weeks
      .filter(w => w && typeof w.week === 'number' && w.week >= 1)
      .map(w => ({
        week: w.week,
        date: (typeof w.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(w.date)) ? w.date : null,
        hours: (typeof w.hours === 'number' && isFinite(w.hours) && w.hours >= 0) ? Math.round(w.hours * 2) / 2 : 0,
      }))
      .filter(w => w.date)
      .sort((a, b) => a.week - b.week)
    
    store.meetings[key] = { year: y, month: m, weeks: cleaned }
    await writeStore({ meetings: store.meetings })
    res.json({ ok: true, msg: '例会设置已保存', year: y, month: m, weeks: cleaned })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：获取指定年月的例会定义（同时返回当前已提交的参会状态，便于 UI 渲染回显）
app.get('/api/meetings', async (req, res) => {
  try {
    const year = parseInt(req.query.year)
    const month = parseInt(req.query.month)
    const name = req.query.name
    if (!year || !month) return res.status(400).json({ ok: false, msg: '缺少year/month参数' })
    
    const store = await readStore()
    const key = `${year}-${String(month).padStart(2, '0')}`
    const weeks = (store.meetings && store.meetings[key] && store.meetings[key].weeks) || []
    
    let attended = {}
    if (name) {
      const sub = ((store.workTimeClaim && store.workTimeClaim.submissions) || {})[name]
      if (sub && sub.meetingsAttended) attended = sub.meetingsAttended
    }
    
    res.json({ ok: true, year, month, weeks, attended })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.post('/api/admin/worktime-claim/toggle', async (req, res) => {
  try {
    const { year, month, isOpen } = req.body
    const store = await readStore()
    if (!store.workTimeClaim) store.workTimeClaim = { year: null, month: null, isOpen: false, submissions: {} }
    
    if (isOpen) {
      // 开启新的一轮申报，清空之前的提交
      store.workTimeClaim = { year, month, isOpen: true, submissions: {} }
    } else {
      store.workTimeClaim.isOpen = false
    }
    
    await writeStore({ workTimeClaim: store.workTimeClaim })
    res.json({ ok: true, workTimeClaim: store.workTimeClaim })

    // v5.0：开启申报时给所有成员发邮件
    if (isOpen && store.memberEmails && Object.keys(store.memberEmails).length > 0) {
      const tpl = buildWorktimeClaimOpenEmail(store, year, month)
      Object.values(store.memberEmails).forEach((email) => {
        if (!email) return
        sendEmail({ to: email, subject: tpl.subject, html: tpl.html, text: tpl.text })
          .catch(err => console.warn('[email] worktime-claim/toggle 邮件发送失败:', err))
      })
    }
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：发送月度总结邮件（管理员手动触发）
// body: { year, month, name?: 'all'|string }
app.post('/api/admin/email/monthly-summary', async (req, res) => {
  try {
    const { year, month, name } = req.body || {}
    if (!year || !month) return res.json({ ok: false, msg: '缺少year/month参数' })
    const store = await readStore()
    const targets = (name && name !== 'all') ? [name] : (Object.keys(store.memberEmails || {}))
    let sentCount = 0
    let failCount = 0
    let stoppedReason = ''
    const results = []
    for (const n of targets) {
      const email = (store.memberEmails || {})[n]
      if (!email) { results.push({ name: n, ok: false, error: '未设置邮箱' }); continue }
      const tpl = buildMonthlySummaryEmail(store, n, year, month)
      // 重新 read 不必要，store 已经最新
      const r = await sendEmail({ to: email, subject: tpl.subject, html: tpl.html, text: tpl.text })
      results.push({ name: n, ok: r.ok, error: r.error })
      if (r.ok) sentCount++; else failCount++
      if (name === 'all' && !r.ok && r.provider === 'smtp' && isMailNetworkError(r.error)) {
        stoppedReason = 'SMTP 邮件服务器网络不可达，已停止批量发送。建议配置 SendGrid/Brevo/Resend HTTP API 后再重试。'
        break
      }
      if (name === 'all') await wait(parseInt(process.env.BULK_EMAIL_DELAY_MS || '1200', 10))
    }
    res.json({ ok: true, sentCount, failCount, stoppedReason, results })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：测试邮件发送
app.post('/api/admin/email/test', async (req, res) => {
  try {
    const { to } = req.body || {}
    if (!to) return res.json({ ok: false, msg: '缺少收件人 to' })
    const result = await sendEmail({
      to,
      subject: '【测试】排班系统邮件连通性测试',
      text: '这是一封测试邮件，用于验证排班系统当前邮件通道是否可用。',
      html: '<div style="font-family:Arial,sans-serif;padding:24px;background:#f9fafb;border-radius:8px"><h2 style="color:#8B1A1A">邮件测试</h2><p>这是一封来自 <b>学工办助理排班管理系统</b> 的连通性测试邮件。</p><p style="color:#888;font-size:13px">如果你看到这封邮件，说明当前邮件通道已生效。</p></div>',
    })
    if (result.ok) res.json({ ok: true, info: result.info })
    else res.json({ ok: false, error: result.error })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：读邮件发送日志
app.get('/api/admin/email/logs', async (req, res) => {
  try {
    const store = await readStore()
    const logs = []
    const seen = new Set()
    for (const item of (store.emailLogs || [])) {
      const key = item.id || [item.at, item.to, item.subject, item.status, item.error || ''].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      logs.push(item)
      if (logs.length >= 100) break
    }
    res.json({ ok: true, logs })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.get('/api/admin/email/config', async (req, res) => {
  try {
    res.json({
      ok: true,
      provider: pickProvider(),
      smtp: {
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: SMTP_SECURE,
        user: SMTP_USER,
        fromName: SMTP_FROM_NAME
      },
      httpProviders: {
        sendgrid: !!SENDGRID_API_KEY,
        brevo: !!BREVO_API_KEY,
        resend: !!RESEND_API_KEY
      },
      bulkDelayMs: parseInt(process.env.BULK_EMAIL_DELAY_MS || '1200', 10)
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：管理员读所有成员的邮箱映射（{ name: email }，空字符串表示未设）
app.get('/api/admin/email/members', async (req, res) => {
  try {
    const store = await readStore()
    const emails = {}
    const list = store.members || []
    list.forEach(n => {
      emails[n] = (store.memberEmails && store.memberEmails[n]) || ''
    })
    res.json({ ok: true, emails, members: list })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：修改成员邮箱（成员可改自己，管理员可改任意人）
// body: { name, email }  name 来自 currentUser（成员）或 body（管理员）
app.put('/api/member/email', async (req, res) => {
  try {
    const { name, email } = req.body || {}
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const value = (email || '').trim()
    // 简单邮箱格式校验
    if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return res.json({ ok: false, msg: '邮箱格式不正确' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    if (!store.memberEmails) store.memberEmails = {}
    store.memberEmails[name] = value
    await writeStore({ memberEmails: store.memberEmails })
    res.json({ ok: true, msg: '邮箱已更新' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：读某成员邮箱
app.get('/api/member/email', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    const email = (store.memberEmails && store.memberEmails[name]) || ''
    res.json({ ok: true, name, email })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：成员个人信息（独立维护：银行账号、院系、学号、宿舍、电话）
// 首次进系统时必须完善，避免每月申报手填。
// PUT /api/member/profile body: { name, profile: { bankAccount, department, studentId, dorm, phone } }
app.get('/api/member/profile', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    let profile = (store.memberProfiles && store.memberProfiles[name]) || {}
    // 兜底：旧 submission 里的字段也回填（兼容历史）
    if (!profile.bankAccount || !profile.studentId || !profile.phone) {
      const sub = ((store.workTimeClaim && store.workTimeClaim.submissions) || {})[name]
      if (sub) {
        profile = {
          bankAccount: profile.bankAccount || sub.bankAccount || '',
          department:  profile.department  || sub.department  || '岭南学院',
          studentId:   profile.studentId   || sub.studentId   || '',
          dorm:        profile.dorm        || sub.dorm        || '',
          phone:       profile.phone       || sub.phone       || '',
        }
      }
    }
    res.json({ ok: true, name, profile })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.put('/api/member/profile', async (req, res) => {
  try {
    const { name, profile } = req.body || {}
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    if (!profile || typeof profile !== 'object') return res.json({ ok: false, msg: 'profile 必须为对象' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const clean = {
      bankAccount: String(profile.bankAccount || '').trim(),
      department:  String(profile.department || '岭南学院').trim(),
      studentId:   String(profile.studentId || '').trim(),
      dorm:        String(profile.dorm || '').trim(),
      phone:       String(profile.phone || '').trim(),
    }
    if (!store.memberProfiles) store.memberProfiles = {}
    store.memberProfiles[name] = clean
    await writeStore({ memberProfiles: store.memberProfiles })
    res.json({ ok: true, msg: '个人信息已保存', profile: clean })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 小程序成员端：保存微信订阅提醒偏好。
// 真正发送订阅消息还需要配置小程序 AppID/Secret、模板 ID，并在成员授权后记录 openid。
app.get('/api/member/wechat-subscription', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    const settings = ((store.wechatSubscriptions || {})[name]) || {}
    res.json({ ok: true, name, settings })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.put('/api/member/wechat-subscription', async (req, res) => {
  try {
    const { name, settings, granted, alwaysAllow } = req.body || {}
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const input = settings && typeof settings === 'object' ? settings : {}
    if (!store.wechatSubscriptions) store.wechatSubscriptions = {}
    const current = store.wechatSubscriptions[name] || {}
    const clean = normalizeWechatSubscriptionSettings(input, current)
    // v8.10.8：上报「已勾总是保持」的模板 —— 之后额度会在打卡时自动补上，
    // 后端就不再提示这个人「需要重新授权」。
    if (alwaysAllow && typeof alwaysAllow === 'object') {
      const prev = clean.alwaysAllow || {}
      const merged = {}
      Object.keys(alwaysAllow).forEach(function (k) {
        if (alwaysAllow[k]) merged[k] = true
        else if (prev[k]) merged[k] = true
      })
      clean.alwaysAllow = merged
    }
    store.wechatSubscriptions[name] = clean
    await writeStore({ wechatSubscriptions: store.wechatSubscriptions })

    // v8.10.7：用户重新授权成功后，清掉这个人的「额度用尽」标记，
    // 否则下一次打卡还会弹窗让他再授权一次（已经授权过了，不该重复打扰）。
    const grantedList = Array.isArray(granted) ? granted : []
    if (grantedList.length && Array.isArray(store.wechatReminderLogs)) {
      const before = store.wechatReminderLogs.length
      store.wechatReminderLogs = store.wechatReminderLogs.filter(function (log) {
        if (log.name !== name) return true
        if (!log.quotaExhausted) return true
        return grantedList.indexOf(log.type) < 0
      })
      if (store.wechatReminderLogs.length !== before) {
        await writeStore({ wechatReminderLogs: store.wechatReminderLogs })
      }
    }
    res.json({ ok: true, msg: '订阅提醒设置已保存', settings: clean })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v8.10.8：成员端 —— 查「我的提醒还剩多少额度」
// 背景：微信一次性订阅是「一次授权换一条消息」，授权额度用一次少一次。
//      用户看到的「已开启」只是开关状态，不代表还有余额 —— 额度用尽时
//      发送会返回 43101，提醒就发不出来了。
// 这个接口让小程序端知道「现在需不需要提示我重新授权」：
//   needReauth.missedCheckout = true  → 签退提醒需要重新授权
//   needReauth.missedCheckin  = true  → 签到提醒需要重新授权
// 只有额度真的用尽了才提示，平时绝不打扰。
app.get('/api/member/wechat-reminder-state', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    const logs = store.wechatReminderLogs || []
    const sub = (store.wechatSubscriptions || {})[name] || {}
    // 只看最近 7 天的失败日志：额度是最近用掉的，很久以前的失败不算数
    const since = Date.now() - 7 * 24 * 3600 * 1000
    const recentFails = logs.filter(function (log) {
      if (log.ok) return false
      if (!log.quotaExhausted) return false
      const t = new Date(log.createdAt || 0).getTime()
      return !isNaN(t) && t >= since
    })
    const needReauth = {
      missedCheckout: recentFails.some(function (l) { return l.type === 'missedCheckout' }),
      missedCheckin: recentFails.some(function (l) { return l.type === 'missedCheckin' })
    }
    // v8.10.8：已勾「总是保持以上选择」的成员，额度会在打卡时自动补上，
    // 不该再被提示「需要重新授权」—— 提示了也没用（面板不会弹），只会打扰人。
    const always = sub.alwaysAllow || {}
    if (always.missedCheckout) needReauth.missedCheckout = false
    if (always.missedCheckin) needReauth.missedCheckin = false
    res.json({
      ok: true,
      name: name,
      bound: !!sub.openid,
      enabled: {
        missedCheckout: sub.missedCheckout !== false,
        missedCheckin: sub.missedCheckin !== false
      },
      needReauth: needReauth,
      alwaysAllow: always,
      lastQuotaError: recentFails.length ? (recentFails[recentFails.length - 1].createdAt || '') : ''
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

async function fetchWechatMiniOpenid(code) {
  if (!WECHAT_MINI_APPID || !WECHAT_MINI_SECRET) return { ok: false, msg: '未配置小程序 AppID/Secret' }
  const url = 'https://api.weixin.qq.com/sns/jscode2session'
    + '?appid=' + encodeURIComponent(WECHAT_MINI_APPID)
    + '&secret=' + encodeURIComponent(WECHAT_MINI_SECRET)
    + '&js_code=' + encodeURIComponent(code)
    + '&grant_type=authorization_code'
  const r = await fetch(url)
  const data = await r.json()
  if (!data.openid) return { ok: false, msg: data.errmsg || '微信登录失败' }
  return { ok: true, openid: data.openid, unionid: data.unionid || '' }
}

async function getWechatAccessToken() {
  if (!WECHAT_MINI_APPID || !WECHAT_MINI_SECRET) {
    return { ok: false, msg: '未配置小程序 AppID/Secret' }
  }
  const now = Date.now()
  if (wechatAccessToken && wechatAccessTokenExpiresAt > now + 60 * 1000) {
    return { ok: true, accessToken: wechatAccessToken }
  }
  const url = 'https://api.weixin.qq.com/cgi-bin/token'
    + '?grant_type=client_credential'
    + '&appid=' + encodeURIComponent(WECHAT_MINI_APPID)
    + '&secret=' + encodeURIComponent(WECHAT_MINI_SECRET)
  const r = await fetch(url)
  const data = await r.json()
  if (!data.access_token) return { ok: false, msg: data.errmsg || '获取微信 access_token 失败' }
  wechatAccessToken = data.access_token
  wechatAccessTokenExpiresAt = now + Math.max(Number(data.expires_in || 7200) - 300, 60) * 1000
  return { ok: true, accessToken: wechatAccessToken }
}

async function sendWechatSubscribeMessage(store, name, templateKey, page, data) {
  const templateId = WECHAT_TEMPLATE_IDS[templateKey]
  if (!templateId) return { ok: false, msg: `未配置模板 ${templateKey}` }
  const subscriptions = store.wechatSubscriptions || {}
  const settings = subscriptions[name] || {}
  if (!settings.openid) return { ok: false, msg: `${name} 未绑定微信 openid` }
  if (settings[templateKey] === false) return { ok: false, msg: `${name} 未开启 ${templateKey}` }

  const token = await getWechatAccessToken()
  if (!token.ok) return token

  const r = await fetch(
    'https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=' + encodeURIComponent(token.accessToken),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: settings.openid,
        template_id: templateId,
        miniprogram_state: WECHAT_MINIPROGRAM_STATE,
        lang: 'zh_CN',
        page,
        data
      })
    }
  )
  const result = await r.json()
  if (result.errcode) {
    // v8.10.7：errcode 43101 = user refuse to accept the msg
    // 微信一次性订阅的额度用尽 / 用户从未授权 / 用户取消授权，都会返回这个码。
    // 它是「需要用户重新授权」最可靠的信号 —— 标记出来，小程序端才会在打卡时
    // 提示重新授权；额度充足时照常发，绝对不打扰用户。
    const quotaExhausted = Number(result.errcode) === 43101
    return {
      ok: false,
      quotaExhausted: quotaExhausted,
      msg: result.errmsg || '微信订阅消息发送失败',
      result
    }
  }
  return { ok: true, result }
}

function logWechatSubscribeResult(type, to, promise) {
  promise
    .then(result => {
      if (result.ok) console.log(`[wechat-subscribe] ${type} -> ${to} 已发送`)
      else console.warn(`[wechat-subscribe] ${type} -> ${to} 未发送: ${result.msg}`, result.result || '')
    })
    .catch(e => {
      console.warn(`[wechat-subscribe] ${type} -> ${to} 发送异常:`, e.message || e)
    })
}

function getBeijingParts(date = new Date()) {
  const beijingMs = date.getTime() + 8 * 3600 * 1000
  const beijing = new Date(beijingMs)
  return {
    dateStr: beijing.toISOString().slice(0, 10),
    hhmm: beijing.toISOString().slice(11, 16),
    minutes: beijing.getUTCHours() * 60 + beijing.getUTCMinutes()
  }
}

function minutesToHHMM(minutes) {
  const m = ((minutes % (24 * 60)) + (24 * 60)) % (24 * 60)
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

function formatWechatDateTime(dateStr, minuteOrHHMM) {
  const hhmm = typeof minuteOrHHMM === 'number' ? minutesToHHMM(minuteOrHHMM) : String(minuteOrHHMM || '').slice(0, 5)
  const m = String(dateStr || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (!m) return truncateWechatValue(`${dateStr} ${hhmm}`, 20)
  return `${m[1]}年${Number(m[2])}月${Number(m[3])}日 ${hhmm}`
}

// 提醒窗口（v8.10.7 收窄）
// v8.10.5 原来是「班次开始前 15 分钟 ~ 开始后 30 分钟」（共 45 分钟窗口）：
//   - 好处：实例重启 / 用户晚绑定微信也还有机会补发
//   - 坏处：太早了 —— 上班前 15 分钟就收到「记得签到」，用户觉得莫名其妙
// 现在改成：
//   主窗口 = 目标时刻 ±5 分钟（REMINDER_LEAD_MIN / REMINDER_TAIL_MIN）
//   兜底补发 = 目标后 5 ~ 30 分钟（REMINDER_FALLBACK_MIN）
//   —— 兜底只在「主窗口内一次都没发出去」时才起作用（实例重启/休眠错过），
//      正常情况下第一次进入主窗口就发，绝不会提前太多。
const REMINDER_LEAD_MIN = 5
const REMINDER_TAIL_MIN = 5
const REMINDER_FALLBACK_MIN = 15
// 同一 (日期,时段,类型,人) 失败最多重试几次，避免一直刷微信接口
const REMINDER_MAX_RETRY = 5

function isReminderWindow(nowMin, targetMin) {
  // 主窗口：目标前后 5 分钟
  if (nowMin >= targetMin - REMINDER_LEAD_MIN && nowMin < targetMin + REMINDER_TAIL_MIN) return true
  // 兜底：实例重启/休眠错过主窗口后，仍允许补发一次（只往后补，不会更早）
  if (nowMin >= targetMin + REMINDER_TAIL_MIN && nowMin < targetMin + REMINDER_FALLBACK_MIN) return true
  return false
}

function reminderLogKey(date, slotId, type, name) {
  return `${date}|${slotId}|${type}|${name}`
}

function hasCheckinByMinute(checkins, name, date, slotId, targetMin) {
  return checkins.some(c => (
    c.name === name &&
    c.date === date &&
    c.type === 'in' &&
    c.slotId === slotId &&
    timeToMinutes(c.time) <= targetMin
  ))
}

function hasCheckoutForSlot(checkins, name, date, slotId) {
  return checkins.some(c => c.name === name && c.date === date && c.type === 'out' && c.slotId === slotId)
}

async function recordAttendanceReminder(store, date, slotId, type, name, templateKey, data) {
  if (!store.wechatReminderLogs) store.wechatReminderLogs = []
  const key = reminderLogKey(date, slotId, type, name)
  // v8.10.5：去重只看「有没有成功发过」
  // 原来只要有同 key 的日志就跳过 —— 哪怕那次是失败（比如当时还没绑定微信），
  // 也就等于「一次失败，终身不再提醒」。现在失败的允许重试，最多 REMINDER_MAX_RETRY 次。
  const prev = store.wechatReminderLogs.filter(log => log.key === key)
  if (prev.some(log => log.ok)) return false
  if (prev.length >= REMINDER_MAX_RETRY) return false
  const result = await sendWechatSubscribeMessage(store, name, templateKey, 'pages/index/index', data)
  store.wechatReminderLogs.push({
    key,
    date,
    slotId,
    type,
    name,
    ok: !!result.ok,
    quotaExhausted: !!result.quotaExhausted,
    msg: result.msg || '',
    createdAt: new Date().toISOString()
  })
  if (result.ok) console.log(`[wechat-reminder] ${type} -> ${name} 已发送`)
  else console.warn(`[wechat-reminder] ${type} -> ${name} 未发送: ${result.msg}`)
  return true
}

async function runAttendanceReminderTick(now = new Date()) {
  const store = await readStore()
  const { dateStr, minutes: nowMin } = getBeijingParts(now)
  if (autoCloseExpiredCheckins(store, now)) {
    await writeStore({ checkins: store.checkins })
  }
  if (!isScheduledDateInPeriod(store, dateStr)) return
  const weekday = getScheduleWeekday(dateStr, store)
  if (!weekday) return
  const slots = store.timeSlots || defaultStore().timeSlots
  const checkins = store.checkins || []
  let changed = false

  // v8.12.0：按「值班段」发提醒 —— 连续两班合并后，
  //   只在整段开始前发一次签到提醒、整段结束后发一次签退提醒，
  //   两班衔接的那个时刻不再发任何提醒（原来会同时收到签退 + 签到两条）。
  const memberSegments = {}
  for (const slot of slots) {
    const slotId = slot.id
    if (!SLOT_STANDARD_WINDOWS[slotId]) continue
    const members = getEffectiveSlotMembers(store, dateStr, weekday, slotId)
    if (!members.length) continue
    for (const name of members) {
      if (!memberSegments[name]) memberSegments[name] = []
      const segs = getMemberDutySegments(store, dateStr, name)
      for (const seg of segs) {
        if (!memberSegments[name].some(s => s.id === seg.id)) memberSegments[name].push(seg)
      }
    }
  }

  for (const name of Object.keys(memberSegments)) {
    for (const seg of memberSegments[name]) {
      if (isReminderWindow(nowMin, seg.startMin)) {
        const signed = checkins.some(c => (
          c.name === name &&
          c.date === dateStr &&
          c.type === 'in' &&
          seg.slotIds.indexOf(c.slotId || '') >= 0 &&
          timeToMinutes(c.time) <= seg.startMin
        ))
        if (signed) continue
        changed = await recordAttendanceReminder(store, dateStr, seg.firstSlot, 'missedCheckin', name, 'missedCheckin', {
          name3: { value: truncateWechatValue(name, 10) },
          time23: { value: formatWechatDateTime(dateStr, seg.startMin) }
        }) || changed
      }

      if (isReminderWindow(nowMin, seg.endMin)) {
        const openCheckin = findOpenCheckinInSegment(checkins, name, dateStr, seg)
        if (!openCheckin) continue
        const existing = findCheckoutInSegment(checkins, openCheckin, seg)
        if (existing) {
          // 合并段中途就签退了 → 还需要下班再签一次，照样提醒
          const earlyOut = seg.merged && !existing.isSupp && timeToMinutes(existing.time) < seg.endMin
          if (!earlyOut) continue
        }
        changed = await recordAttendanceReminder(store, dateStr, seg.lastSlot, 'missedCheckout', name, 'missedCheckout', {
          time5: { value: formatWechatDateTime(dateStr, seg.endMin) },
          thing4: { value: truncateWechatValue(`${seg.label} 请及时签退`, 20) }
        }) || changed
      }
    }
  }

  if (changed) {
    store.wechatReminderLogs = (store.wechatReminderLogs || []).slice(-1200)
    await writeStore({ wechatReminderLogs: store.wechatReminderLogs })
  }
}

let attendanceReminderTimer = null

function startAttendanceReminderScheduler() {
  if (attendanceReminderTimer) return
  const tick = () => runAttendanceReminderTick().catch(e => {
    console.warn('[wechat-reminder] 自动提醒检查失败:', e.message || e)
  })
  setTimeout(tick, 5000)
  attendanceReminderTimer = setInterval(tick, 60 * 1000)
}

// ========== v8.10.5 微信提醒诊断（管理员） ==========
// 背景：成员反馈「到点没收到签到提醒」，光看代码查不出原因
//      （是没绑定 openid？授权用尽？还是模板没配？还是压根没触发？）
// 这个接口把「配置 / 今天的排班 / 每个人的订阅状态 / 最近的发送日志」一次给全。
app.get('/api/admin/wechat-reminder-status', requireAdmin, async (req, res) => {
  try {
    const store = await readStore()
    const dateStr = getBeijingDateString()
    const weekday = getScheduleWeekday(dateStr, store)
    const slots = store.timeSlots || defaultStore().timeSlots

    const today = []
    if (weekday) {
      slots.forEach(function (slot) {
        const members = getEffectiveSlotMembers(store, dateStr, weekday, slot.id)
        if (!members.length) return
        const standard = SLOT_STANDARD_WINDOWS[slot.id] || null
        today.push({
          slotId: slot.id,
          label: slot.label || slot.id,
          members: members,
          start: standard ? minutesToHHMM(standard.startMin) : '',
          end: standard ? minutesToHHMM(standard.endMin) : '',
          checkinWindow: standard
            ? (minutesToHHMM(standard.startMin - REMINDER_LEAD_MIN) + ' ~ ' + minutesToHHMM(standard.startMin + REMINDER_TAIL_MIN))
            : ''
        })
      })
    }

    const subscriptions = {}
    const subs = store.wechatSubscriptions || {}
    const since7d = Date.now() - 7 * 24 * 3600 * 1000
    Object.keys(subs).forEach(function (name) {
      const s = subs[name] || {}
      // v8.10.7：标出哪些人额度已用尽（需要重新授权）
      const quotaOut = { missedCheckin: false, missedCheckout: false }
      ;(store.wechatReminderLogs || []).forEach(function (log) {
        if (log.ok || !log.quotaExhausted || log.name !== name) return
        const t = new Date(log.createdAt || 0).getTime()
        if (isNaN(t) || t < since7d) return
        if (log.type === 'missedCheckin') quotaOut.missedCheckin = true
        if (log.type === 'missedCheckout') quotaOut.missedCheckout = true
      })
      subscriptions[name] = {
        bound: !!s.openid,
        openid: s.openid ? String(s.openid).slice(0, 10) + '…' : '',
        boundAt: s.boundAt || '',
        missedCheckin: s.missedCheckin !== false,
        missedCheckout: s.missedCheckout !== false,
        quotaExhausted: quotaOut
      }
    })

    res.json({
      ok: true,
      date: dateStr,
      weekday: weekday || '',
      inPeriod: isDateInSchedulePeriod(store, dateStr),
      period: { start: store.scheduleStart || null, end: store.scheduleEnd || null },
      confirmed: !!store.confirmed,
      config: {
        appid: !!process.env.WECHAT_MINI_APPID,
        secret: !!process.env.WECHAT_MINI_SECRET,
        miniprogramState: process.env.WECHAT_MINIPROGRAM_STATE || 'developer',
        templates: {
          missedCheckin: !!WECHAT_TEMPLATE_IDS.missedCheckin,
          missedCheckout: !!WECHAT_TEMPLATE_IDS.missedCheckout,
          shiftSwap: !!WECHAT_TEMPLATE_IDS.shiftSwap,
          shiftSubstitute: !!WECHAT_TEMPLATE_IDS.shiftSubstitute
        }
      },
      today: today,
      subscriptions: subscriptions,
      logs: (store.wechatReminderLogs || []).slice(-60).reverse()
    })
  } catch (e) {
    console.error('[wechat-reminder-status]', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：给自己（或指定成员）发一条测试消息，验证微信链路是否通
app.post('/api/admin/wechat-reminder-test', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    const name = body.name || ''
    const templateKey = body.templateKey || 'missedCheckin'
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    if (!(store.members || []).includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const now = new Date()
    const nowMin = now.getHours() * 60 + now.getMinutes()
    const data = {
      name3: { value: truncateWechatValue(name, 10) },
      time23: { value: formatWechatDateTime(getBeijingDateString(), nowMin) }
    }
    const result = await sendWechatSubscribeMessage(store, name, templateKey, 'pages/index/index', data)
    res.json({
      ok: !!result.ok,
      msg: result.ok ? '测试消息已发送' : (result.msg || '发送失败'),
      result: result.result || null
    })
  } catch (e) {
    console.error('[wechat-reminder-test]', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：重发今天的签到提醒（清掉去重记录后立即跑一次检查）
app.post('/api/admin/wechat-reminder-resend', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    const name = body.name || ''
    const dateStr = getBeijingDateString()
    const store = await readStore()
    const before = (store.wechatReminderLogs || []).length
    store.wechatReminderLogs = (store.wechatReminderLogs || []).filter(function (log) {
      return !(log.name === name && log.date === dateStr)
    })
    await writeStore({ wechatReminderLogs: store.wechatReminderLogs })
    await runAttendanceReminderTick(new Date())
    const after = store.wechatReminderLogs || []
    const fresh = after.slice(before)
    res.json({
      ok: true,
      msg: '已重置今日提醒去重并立即执行一次检查',
      removed: before - after.length,
      newLogs: fresh
    })
  } catch (e) {
    console.error('[wechat-reminder-resend]', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

app.post('/api/member/wechat-bind', async (req, res) => {
  try {
    const { name, code } = req.body || {}
    if (!name || !code) return res.json({ ok: false, msg: '参数缺失' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    const wxData = await fetchWechatMiniOpenid(code)
    if (!wxData.ok) return res.json(wxData)
    if (!store.wechatSubscriptions) store.wechatSubscriptions = {}
    const current = store.wechatSubscriptions[name] || {}
    store.wechatSubscriptions[name] = {
      ...current,
      openid: wxData.openid,
      unionid: wxData.unionid || current.unionid || '',
      boundAt: new Date().toISOString()
    }
    await writeStore({ wechatSubscriptions: store.wechatSubscriptions })
    res.json({ ok: true, msg: '微信已绑定' })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// v5.0：成员读自己的所有已获得荣誉（v5.0.1：只显示当月，不再自动回溯 N 个月）
app.get('/api/member/achievements', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.json({ ok: false, msg: '缺少姓名' })
    const store = await readStore()
    // 当前 wtc 申报的年月（用户所在月份的"当月"）
    const wtc = store.workTimeClaim || {}
    const months = []
    if (wtc.year && wtc.month) months.push({ year: wtc.year, month: wtc.month })
    const allAchs = []
    months.forEach(({ year, month }) => {
      try {
        const achs = computeMemberMonthlyAchievements(store, name, year, month)
        achs.forEach(a => allAchs.push({ ...a, year, month }))
      } catch (_) {}
    })
    res.json({ ok: true, achievements: allAchs })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 获取工时申报状态（成员和管理员通用）
app.get('/api/worktime-claim/status', async (req, res) => {
  try {
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    res.json({ ok: true, workTimeClaim: wtc })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：获取自己的工时数据（从打卡+补报计算）
app.get('/api/worktime-claim/my-data', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })
    
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    
    if (!wtc.isOpen || !wtc.year || !wtc.month) {
      // 未开放申报时仍然返回工时明细，成员随时能查看（只是不能提交）
      const now = new Date()
      const year = wtc.year || now.getFullYear()
      const month = wtc.month || (now.getMonth() + 1)
      const workData = calculateMemberWorkTime(store, name, year, month)
      return res.json({ ok: true, isOpen: false, year, month, workData, submission: null })
    }
    
    // 计算该成员在指定月份的工作时间
    const year = wtc.year
    const month = wtc.month
    const workData = calculateMemberWorkTime(store, name, year, month)
    
    // 获取已提交的申报信息（如果有）
    const submission = wtc.submissions[name] || null
    
    res.json({
      ok: true,
      isOpen: true,
      year,
      month,
      workData,
      submission
    })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：单独确认例会参与（第一步）
// 确认后重算工时（此时总工时已含例会工时），成员核对无误再做整体确认（第二步 submit）
app.post('/api/worktime-claim/meetings', async (req, res) => {
  try {
    const { name, meetingsAttended } = req.body || {}
    if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })

    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    if (!wtc.isOpen || !wtc.year || !wtc.month) {
      return res.status(400).json({ ok: false, msg: '当前未开放工时申报' })
    }

    // 只接受本月已设置的例会 week，且只保留勾选为真的
    const monthKey = `${wtc.year}-${String(wtc.month).padStart(2, '0')}`
    const monthMeetings = (store.meetings && store.meetings[monthKey] && store.meetings[monthKey].weeks) || []
    const validWeeks = new Set(monthMeetings.map(m => m.week))
    const sanitized = {}
    if (meetingsAttended && typeof meetingsAttended === 'object') {
      Object.entries(meetingsAttended).forEach(([k, v]) => {
        const wk = parseInt(k)
        if (validWeeks.has(wk) && v) sanitized[wk] = true
      })
    }

    const prev = wtc.submissions[name] || {}
    wtc.submissions[name] = Object.assign({}, prev, {
      name,
      meetingsAttended: sanitized,
      meetingsSubmittedAt: getBeijingDateTimeString()
    })
    store.workTimeClaim = wtc

    // 重算工时（此时已含例会工时）
    const workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
    wtc.submissions[name].totalHours = workData.totalHours
    wtc.submissions[name].totalPay = workData.totalPay
    wtc.submissions[name].workDays = workData.workDays

    await writeStore({ workTimeClaim: wtc })
    res.json({
      ok: true,
      msg: '例会参与已确认，工时已重新计算',
      meetingHours: workData.meetings.reduce((s, m) => s + (m.attended ? (m.hours || 0) : 0), 0),
      workData
    })
  } catch (e) {
    console.error('[worktime-claim/meetings] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 成员：提交工时申报
app.post('/api/worktime-claim/submit', async (req, res) => {
  try {
    const { name, bankAccount, department, studentId, dorm, phone, meetingsAttended } = req.body
    if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })
    
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    
    if (!wtc.isOpen) {
      return res.status(400).json({ ok: false, msg: '当前未开放工时申报' })
    }
    
    // 计算工时
    const workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
    
    // 清洗例会参会勾选：只接受 { week: bool } 结构，丢掉非数字 key
    let sanitizedMeetings = {}
    if (meetingsAttended && typeof meetingsAttended === 'object') {
      const monthKey = `${wtc.year}-${String(wtc.month).padStart(2, '0')}`
      const monthMeetings = (store.meetings && store.meetings[monthKey] && store.meetings[monthKey].weeks) || []
      const validWeeks = new Set(monthMeetings.map(m => m.week))
      Object.entries(meetingsAttended).forEach(([k, v]) => {
        const wk = parseInt(k)
        if (validWeeks.has(wk)) sanitizedMeetings[wk] = !!v
      })
    }
    
    // 保存提交（未传的字段保留原值，避免小程序端只传例会勾选时把其它信息清空）
    // 取值优先级：本次请求 > 「我的信息」里维护的资料 > 上一次申报里保存的值
    const prev = wtc.submissions[name] || {}
    const memberProfile = (store.memberProfiles && store.memberProfiles[name]) || {}
    const pick = (v, key) => {
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
      if (memberProfile[key] && String(memberProfile[key]).trim() !== '') return String(memberProfile[key]).trim()
      return (prev[key] || '').toString().trim()
    }
    const finalBank = pick(bankAccount, 'bankAccount')
    const finalStudentId = pick(studentId, 'studentId')
    const finalPhone = pick(phone, 'phone')
    const finalDorm = pick(dorm, 'dorm')
    const finalDept = pick(department, 'department') || '岭南学院'

    // 工时申报必须有银行卡号 / 学号 / 联系电话（教务与财务打款要用）
    const missing = []
    if (!finalBank) missing.push('银行账号')
    if (!finalStudentId) missing.push('学号')
    if (!finalPhone) missing.push('联系电话')
    if (missing.length) {
      return res.json({
        ok: false,
        needProfile: true,
        missing: missing,
        msg: '请先完善个人信息（' + missing.join('、') + '），然后再提交工时申报'
      })
    }

    wtc.submissions[name] = {
      name,
      bankAccount: finalBank,
      department: finalDept,
      studentId: finalStudentId,
      dorm: finalDorm,
      phone: finalPhone,
      totalHours: workData.totalHours,
      totalPay: workData.totalPay,
      workDays: workData.workDays,
      meetingsAttended: sanitizedMeetings,
      meetingsSubmittedAt: prev.meetingsSubmittedAt || '',
      submittedAt: getBeijingDateTimeString()
    }
    
    store.workTimeClaim = wtc
    await writeStore({ workTimeClaim: wtc })
    
    res.json({ ok: true, msg: '申报提交成功', submission: wtc.submissions[name] })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 管理员：获取所有成员的申报统计
app.get('/api/admin/worktime-claim/all', async (req, res) => {
  try {
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    
    // 为所有成员计算工时（包括未提交的）
    const allMembers = store.members || []
    const result = []
    
    for (const name of allMembers) {
      const submission = wtc.submissions[name]
      if (submission) {
        result.push({ ...submission, submitted: true })
      } else {
        // 未提交，计算工时供参考
        const workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
        result.push({
          name,
          totalHours: workData.totalHours,
          totalPay: workData.totalPay,
          submitted: false
        })
      }
    }
    
    // 重新计算每个已提交成员的工时（避免旧数据残留）
    for (const item of result) {
      if (item.submitted) {
        const workData = calculateMemberWorkTime(store, item.name, wtc.year, wtc.month)
        item.totalHours = workData.totalHours
        item.totalPay = workData.totalPay
      }
    }
    
    res.json({ ok: true, year: wtc.year, month: wtc.month, isOpen: wtc.isOpen, submissions: result })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 辅助函数：计算成员在指定月份的工作时间
// 返回：{ totalHours, totalPay, workByDate, workDays, daily }
//   daily: 数组，按月内日期顺序，每项 { date, weekday, isToday, scheduled, checkinSlots,
//          approvedOvertimes, pendingOvertimes, totalHours, status }
//   status: 'completed'(已打卡) | 'overtime'(已补报/补报覆盖缺勤) | 'absent'(缺勤) | 'none'(无排班无工作)
const SLOT_LABEL_MAP = { am1: '8:00-10:00', am2: '10:00-12:00', pm1: '14:30-16:00', pm2: '16:00-17:30' }

// 把任意 time 字段归一化为 "HH:MM"
// 普通打卡存的是 now.toISOString()（"YYYY-MM-DDTHH:MM:SS.sssZ"，UTC）
// 补签退存的是 "HH:MM:SS"（item.time + ':00'，已经是本地时间）
// 早期可能直接就是 "HH:MM"
// 2026-07-02 修复：ISO 时间是 UTC，需要 +8h 转 Beijing 时区；非 ISO 已经是本地时间
function normalizeHHMM(timeStr) {
  if (!timeStr) return ''
  const isoIdx = timeStr.indexOf('T')
  if (isoIdx >= 0) {
    // ISO 格式：解析为 UTC Date 对象，再转 Beijing (+8)
    const d = new Date(timeStr)
    if (!isNaN(d.getTime())) {
      const beijingMs = d.getTime() + 8 * 3600 * 1000
      const bj = new Date(beijingMs)
      const hh = String(bj.getUTCHours()).padStart(2, '0')
      const mm = String(bj.getUTCMinutes()).padStart(2, '0')
      return hh + ':' + mm
    }
    return ''
  }
  // 非 ISO（HH:MM 或 HH:MM:SS）已经是本地时间
  const [h, m] = timeStr.split(':')
  if (!h || !m) return timeStr
  return h.padStart(2, '0') + ':' + m.padStart(2, '0')
}
function calculateMemberWorkTime(store, name, year, month) {
  const checkins = store.checkins || []
  const allOvertimes = store.overtimes || []
  const overtimes = allOvertimes.filter(ot => ot.status === 'approved')
  
  // 月份范围
  const monthStart = new Date(year, month - 1, 1)
  const monthEnd = new Date(year, month, 0) // 月末
  const monthStartStr = monthStart.toISOString().slice(0, 10)
  const monthEndStr = monthEnd.toISOString().slice(0, 10)
  
  // 按日期汇总工时（每次打卡配对独立向上取整，不封顶2h）
  const workByDate = {}
  
  // 1. 打卡记录：每次 in/out 配对独立计算，连续班次自动合并
  const myCheckins = checkins.filter(c => c.name === name && c.date >= monthStartStr && c.date <= monthEndStr)
  const rawByDate = {}
  myCheckins.forEach(c => {
    if (!rawByDate[c.date]) rawByDate[c.date] = []
    rawByDate[c.date].push(c)
  })
  const byDate = {}
  Object.entries(rawByDate).forEach(([date, records]) => {
    byDate[date] = dedupeCheckinsForWorkTime(records)
  })
  
  Object.keys(byDate).forEach(date => {
    const recs = byDate[date].sort((a, b) => a.time.localeCompare(b.time))
    const ins = recs.filter(r => r.type === 'in')
    // 拆成两个池：先配正常签退，没有时回退到补签退
    const normalOuts = recs.filter(r => r.type === 'out' && !r.isSupp)
    const suppOuts   = recs.filter(r => r.type === 'out' &&  r.isSupp)
    const usedOuts = new Set()

    // 在指定池中找最近的 out（含跨天回退）
    function findBestOutInPool(pool, iMin) {
      let best = null
      for (const o of pool) {
        if (usedOuts.has(o.id || o.time)) continue
        const oMin = timeToMinutes(o.time)
        if (oMin >= iMin && (!best || oMin < timeToMinutes(best.time))) best = o
      }
      if (!best) { // 跨天
        for (const o of pool) {
          if (usedOuts.has(o.id || o.time)) continue
          const oMin = timeToMinutes(o.time)
          if (oMin < iMin && (!best || oMin > timeToMinutes(best.time))) best = o
        }
      }
      return best
    }

    // Step 1: 为每个 in 找最近 out 配对（先正常签退，再回退到补签退）
    const rawPairs = []
    ins.forEach(iRec => {
      const iMin = timeToMinutes(iRec.time)
      let bestOut = findBestOutInPool(normalOuts, iMin)
      if (!bestOut) bestOut = findBestOutInPool(suppOuts, iMin)
      if (bestOut) {
        usedOuts.add(bestOut.id || bestOut.time)
        rawPairs.push({ in: iRec, out: bestOut, isSupp: !!bestOut.isSupp })
      } else {
        rawPairs.push({ in: iRec, out: null, isSupp: false })
      }
    })
    
    // Step 2: 连续班次合并（午休 11:30-15:00 或 gap<=180min 视为连续）
    const mergedPairs = []
    let currentMerge = null
    for (let pi = 0; pi < rawPairs.length; pi++) {
      if (!currentMerge) {
        currentMerge = { firstIn: rawPairs[pi].in, lastOut: rawPairs[pi].out, hasSupp: !!rawPairs[pi].isSupp, slots: [rawPairs[pi].in] }
      } else {
        const prevOutMin = currentMerge.lastOut ? timeToMinutes(currentMerge.lastOut.time) : -9999
        const curInMin = timeToMinutes(rawPairs[pi].in.time)
        const gap = curInMin - prevOutMin
        const isLunchBreak = (prevOutMin >= 11*60+30 && prevOutMin <= 13*60) && (curInMin >= 14*60 && curInMin <= 15*60)
        if ((gap >= 0 && gap <= 180) || isLunchBreak) {
          currentMerge.lastOut = rawPairs[pi].out
          if (rawPairs[pi].isSupp) currentMerge.hasSupp = true
          currentMerge.slots.push(rawPairs[pi].in)
        } else {
          mergedPairs.push(currentMerge)
          currentMerge = { firstIn: rawPairs[pi].in, lastOut: rawPairs[pi].out, hasSupp: !!rawPairs[pi].isSupp, slots: [rawPairs[pi].in] }
        }
      }
    }
    if (currentMerge) mergedPairs.push(currentMerge)
    
    // Step 3: 计算每个合并组的工时
    // 2026-07-02 v3 重写：按 slot 时间边界分配，支持同日多班连打
    // - 多个排班 slot：每个被覆盖的 slot 计完整时长（合并的 in/out pair 跨界覆盖）
    // - 单个排班 slot：cap 在 slot 标准时长内（溢出需补报）
    // - 无排班：回退到 slotByInTime 推断
    const scheduledSlots = getMemberScheduledSlots(store, date, name)
    const SLOT_BUF = 15  // 配对覆盖判定的 buffer（与 slotByInTime 对齐）

    mergedPairs.forEach(mp => {
      // v8.12.0：连续两班合并后，签到记首班、签退记末班 → 两个 slot 都要参与工时分配
      const pairSlotIds = Array.from(new Set(
        mp.slots.map(s => s.slotId).concat([mp.lastOut ? mp.lastOut.slotId : null]).filter(Boolean)
      ))
      const scopedScheduledSlots = pairSlotIds.length > 0
        ? scheduledSlots.filter(sid => pairSlotIds.includes(sid))
        : scheduledSlots
      const calculationSlots = scopedScheduledSlots.length > 0 ? scopedScheduledSlots : scheduledSlots

      if (mp.lastOut) {
        const inMin = timeToMinutes(mp.firstIn.time)
        const outMin = timeToMinutes(mp.lastOut.time)
        let diffMinutes = outMin - inMin
        if (diffMinutes < 0) diffMinutes += 24 * 60

        // 限制 1：配对时长超过 4h 视为错配（跨天错填补签退的常见 bug）
        const originalDiff = diffMinutes
        if (diffMinutes > MAX_PAIR_DURATION_MIN) {
          diffMinutes = MAX_PAIR_DURATION_MIN
        }

        // 限制 2：按 slot 边界分配
        let cappedBySlot = false
        let rounded = 0
        const slotBreakdown = []

        if (scheduledSlots.length === 0) {
          // 无排班但有打卡：回退到单 slot 推断（按 firstIn 的 slotId 或 in-time）
          const slotId = (mp.firstIn && mp.firstIn.slotId) || slotByInTime(mp.firstIn.time)
          if (slotId && SLOT_HOURS[slotId]) {
            const slotCapMin = SLOT_HOURS[slotId] * 60
            if (diffMinutes > slotCapMin) { diffMinutes = slotCapMin; cappedBySlot = true }
            rounded = Math.ceil((Math.max(0, diffMinutes) / 60) * 2) / 2
            slotBreakdown.push({ slotId, hours: rounded })
          } else {
            rounded = Math.ceil((Math.max(0, diffMinutes) / 60) * 2) / 2
          }
        } else if (calculationSlots.length === 1) {
          // 单 slot：cap 在 slot 标准时长（避免溢出浪费）
          const sid = calculationSlots[0]
          const slotCapMin = SLOT_HOURS[sid] * 60
          if (diffMinutes > slotCapMin) { diffMinutes = slotCapMin; cappedBySlot = true }
          rounded = Math.ceil((Math.max(0, diffMinutes) / 60) * 2) / 2
          slotBreakdown.push({ slotId: sid, hours: rounded })
        } else {
          // 多 slot：按与每个排班 slot 的实际重叠时长计费，避免短暂相交就记完整班次。
          for (const sid of calculationSlots) {
            const { startMin, endMin } = SLOT_STANDARD_WINDOWS[sid]
            const overlap = slotOverlapMinutes(inMin, outMin, startMin, endMin, SLOT_BUF)
            if (overlap > 0) {
              const h = Math.min(SLOT_HOURS[sid], Math.ceil((overlap / 60) * 2) / 2)
              rounded += h
              slotBreakdown.push({ slotId: sid, hours: h, overlapMinutes: overlap })
            }
          }
          // 没覆盖到任何排班 slot：回退到按 firstIn 的 slotId 单 slot 算
          if (rounded === 0) {
            const slotId = (mp.firstIn && mp.firstIn.slotId) || slotByInTime(mp.firstIn.time)
            if (slotId && SLOT_HOURS[slotId]) {
              const slotCapMin = SLOT_HOURS[slotId] * 60
              if (diffMinutes > slotCapMin) { diffMinutes = slotCapMin; cappedBySlot = true }
              rounded = Math.ceil((Math.max(0, diffMinutes) / 60) * 2) / 2
              slotBreakdown.push({ slotId, hours: rounded })
            } else {
              rounded = Math.ceil((Math.max(0, diffMinutes) / 60) * 2) / 2
            }
          }
        }

        if (!workByDate[date]) workByDate[date] = { hours: 0, slots: [], checkinHours: 0, overtimeHours: 0 }
        workByDate[date].hours += rounded
        workByDate[date].checkinHours += rounded
        workByDate[date].slots.push({
          merged: true,
          slotCount: mp.slots.length,
          in: mp.firstIn.time,
          out: mp.lastOut.time,
          supp: !!mp.hasSupp,
          originalDuration: originalDiff,        // 原始配对时长（分钟），用于排查
          cappedBySlot,                          // true 表示被 slot 时长截断
          slotBreakdown,                         // v3：每个 slot 的分配工时（用于 UI/debug）
          scheduledSlots: calculationSlots,       // v3：本组打卡实际参与计算的 slot
        })
      } else {
        // 无签退：按成员当天排班的每个 slot 估算（v3：也支持多 slot）
        let estHours = 0
        const slotBreakdown = []
        const inMin = timeToMinutes(mp.firstIn.time)

        // v8.12.0：合并段（两班连排）只签到一次时，按整段估算，否则会漏掉后一班
        const dutySeg = getMemberDutySegmentForSlot(store, date, name, mp.firstIn && mp.firstIn.slotId)
        if (dutySeg && dutySeg.merged) {
          for (const sid of dutySeg.slotIds) {
            const h = SLOT_HOURS[sid] || 2
            const rounded = Math.ceil(h * 2) / 2
            estHours += rounded
            slotBreakdown.push({ slotId: sid, hours: rounded })
          }
        } else if (scheduledSlots.length === 0) {
          // 没排班：按 in-time 推断（与原来行为一致）
          const fallbackSid = (mp.firstIn && mp.firstIn.slotId) || slotByInTime(mp.firstIn.time)
          const sid = fallbackSid || 'am1'
          const h = SLOT_HOURS[sid] || 2
          const rounded = Math.ceil(h * 2) / 2
          estHours += rounded
          slotBreakdown.push({ slotId: sid, hours: rounded })
        } else {
          // 有排班：每个被 in-time 覆盖的 slot 计完整时长
          for (const sid of calculationSlots) {
            const { startMin, endMin } = SLOT_STANDARD_WINDOWS[sid]
            if (isPairCoveringSlot(inMin, null, startMin, endMin, SLOT_BUF)) {
              const h = SLOT_HOURS[sid]
              const rounded = Math.ceil(h * 2) / 2
              estHours += rounded
              slotBreakdown.push({ slotId: sid, hours: rounded })
            }
          }
          // Fallback: 一个 slot 都没匹配上，按 in-record 的 slotId 兜底
          if (slotBreakdown.length === 0) {
            const sid = (mp.firstIn && mp.firstIn.slotId) || slotByInTime(mp.firstIn.time) || 'am1'
            const h = SLOT_HOURS[sid] || 2
            const rounded = Math.ceil(h * 2) / 2
            estHours += rounded
            slotBreakdown.push({ slotId: sid, hours: rounded })
          }
        }

        if (!workByDate[date]) workByDate[date] = { hours: 0, slots: [], checkinHours: 0, overtimeHours: 0 }
        workByDate[date].hours += estHours
        workByDate[date].checkinHours += estHours
        workByDate[date].slots.push({ estimated: true, slotCount: mp.slots.length, hours: estHours, slotBreakdown, scheduledSlots: calculationSlots })
      }
    })
  })
  
  // 2. 已通过补报：按次累加，不限制每日一次
  const seenAutoOvertimes = new Set()
  overtimes.filter(ot => ot.name === name && ot.date >= monthStartStr && ot.date <= monthEndStr).forEach(ot => {
    if (ot.source === 'auto_checkout_overtime') {
      const key = `${ot.date}|${ot.name}|${ot.checkinId || ot.slotId || ot.content || ot.hours}`
      if (seenAutoOvertimes.has(key)) return
      seenAutoOvertimes.add(key)
    }
    const date = ot.date
    if (!workByDate[date]) workByDate[date] = { hours: 0, slots: [], checkinHours: 0, overtimeHours: 0 }
    const rounded = Math.ceil((ot.hours || 0) * 2) / 2
    workByDate[date].hours += rounded
    workByDate[date].overtimeHours += rounded
    workByDate[date].slots.push({ overtime: true, hours: ot.hours, content: ot.content })
  })
  
  // 总时长 = 每日累加（不再封顶2h/天）
  let totalHours = 0
  Object.values(workByDate).forEach(d => {
    d.finalHours = d.hours // 已按次向上取整
    totalHours += d.hours
  })

  // 2026-07-02 新增：把本月例会参会工时叠加进 totalHours
  // 例会参会数据来自 submissions[name].meetingsAttended（成员自己勾的）
  const monthKey = `${year}-${String(month).padStart(2, '0')}`
  const monthMeetings = (store.meetings && store.meetings[monthKey] && store.meetings[monthKey].weeks) || []
  const submissionForTotal = (store.workTimeClaim && store.workTimeClaim.submissions && store.workTimeClaim.submissions[name]) || null
  const meetingsAttendedForTotal = (submissionForTotal && submissionForTotal.meetingsAttended) || {}
  let meetingHoursTotal = 0
  monthMeetings.forEach(m => {
    if (meetingsAttendedForTotal[m.week]) meetingHoursTotal += (m.hours || 0)
  })
  totalHours += meetingHoursTotal

  const totalPay = parseFloat((totalHours * 25).toFixed(1))
  
  // ========== 构建每日明细（用于日历展示）==========
  // 状态判定规则：
  //   - 'completed'  已打卡（按班打卡，不论是否有补报）
  //   - 'overtime'   仅补报（无打卡但有通过补报，覆盖缺勤或额外工作）
  //   - 'absent'     缺勤（被排班且未打卡且无通过补报）
  //   - 'none'      — 无排班无工作
  const daysInMonth = new Date(year, month, 0).getDate()
  const todayStr = getBeijingDateString()
  const daily = []
  let absentCount = 0
  let overtimeCount = 0
  let completedCount = 0
  let incompleteCount = 0
  
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    const weekday = getScheduleWeekday(dateStr, store)
    
    // 排班信息：检查该成员在指定日期的每个时段是否被排班
    const scheduled = []
    if (isScheduledDateInPeriod(store, dateStr) && ['周一','周二','周三','周四','周五'].includes(weekday)) {
      for (const slotId of ['am1', 'am2', 'pm1', 'pm2']) {
        const members = getEffectiveSlotMembers(store, dateStr, weekday, slotId)
        if (members.includes(name)) {
          scheduled.push({ slotId, label: SLOT_LABEL_MAP[slotId] || slotId })
        }
      }
    }
    
    // 打卡时段明细（已配对的 in/out，按 in 时间升序）
    const dayRecs = (byDate[dateStr] || []).slice().sort((a, b) => a.time.localeCompare(b.time))
    const displayUsedOuts = new Set()
    const displayOuts = dayRecs.filter(r => r.type === 'out')
    const checkinSlots = dayRecs
      .filter(r => r.type === 'in')
      .map(iRec => {
        // 找与该 in 配对的 out（同日，按已配对规则）
        const iMin = timeToMinutes(iRec.time)
        let bestOut = null
        for (const o of displayOuts) {
          if (displayUsedOuts.has(recordKey(o))) continue
          const oMin = timeToMinutes(o.time)
          if (oMin >= iMin && (!bestOut || oMin < timeToMinutes(bestOut.time))) bestOut = o
        }
        if (!bestOut) {
          for (const o of displayOuts) {
            if (displayUsedOuts.has(recordKey(o))) continue
            const oMin = timeToMinutes(o.time)
            if (oMin < iMin && (!bestOut || oMin > timeToMinutes(bestOut.time))) bestOut = o
          }
        }
        if (bestOut) displayUsedOuts.add(recordKey(bestOut))
        return {
          in: normalizeHHMM(iRec.time),
          out: bestOut ? normalizeHHMM(bestOut.time) : null,
          supp: !!(bestOut && bestOut.isSupp)
        }
      })
    
    // 补报记录（通过 / 待审核）
    const dayApprovedRaw = allOvertimes.filter(ot => ot.name === name && ot.date === dateStr && ot.status === 'approved')
    const dayApproved = []
    const daySeenAutoOvertimes = new Set()
    dayApprovedRaw.forEach(ot => {
      if (ot.source === 'auto_checkout_overtime') {
        const key = `${ot.date}|${ot.name}|${ot.checkinId || ot.slotId || ot.content || ot.hours}`
        if (daySeenAutoOvertimes.has(key)) return
        daySeenAutoOvertimes.add(key)
      }
      dayApproved.push(ot)
    })
    const dayPending  = allOvertimes.filter(ot => ot.name === name && ot.date === dateStr && ot.status === 'pending')
    const approvedOvertimes = dayApproved.map(ot => ({ hours: ot.hours, content: ot.content }))
    const pendingOvertimes  = dayPending.map(ot => ({ hours: ot.hours, content: ot.content }))
    
    const wbDate = workByDate[dateStr] || { hours: 0 }
    const hasAnyCheckin = checkinSlots.length > 0
    const hasCompletedCheckin = checkinSlots.some(cs => cs.out)
    const hasIncompleteCheckin = hasAnyCheckin && !hasCompletedCheckin
    const hasApprovedOt = approvedOvertimes.length > 0
    const hasPendingOt = pendingOvertimes.length > 0
    const isScheduled = scheduled.length > 0
    
    // 状态判定（优先级：完成 > 未完成签到 > 通过补报 > 待审补报 > 缺勤 > 无排班）
    let status = 'none'
    if (hasCompletedCheckin) {
      status = 'completed'
      completedCount++
    } else if (hasIncompleteCheckin) {
      // 有签到但没签退：按 2h 估算（已在 workByDate 中），不算缺勤
      status = 'incomplete'
      incompleteCount++
    } else if (hasApprovedOt) {
      // 规则：当天有通过的补报 → 算"补报"状态，不算缺勤
      status = 'overtime'
      overtimeCount++
    } else if (hasPendingOt) {
      // 有待审核补报：暂按"补报（待审）"展示
      status = 'overtime-pending'
    } else if (isScheduled) {
      status = 'absent'
      absentCount++
    } else {
      status = 'none'
    }
    
    daily.push({
      date: dateStr,
      weekday,
      isToday: dateStr === todayStr,
      scheduled,
      checkinSlots,
      approvedOvertimes,
      pendingOvertimes,
      totalHours: wbDate.hours || 0,
      status
    })
  }
  
  // 2026-07-02 新增：例会列表（带成员的参会状态，便于 UI 一并渲染）
  // 复用上面 totalHours 计算时已经取过的 monthMeetings + meetingsAttendedForTotal
  const meetings = monthMeetings.map(m => ({
    week: m.week,
    date: m.date,
    hours: m.hours,
    attended: !!meetingsAttendedForTotal[m.week],
    attendedHours: meetingsAttendedForTotal[m.week] ? (m.hours || 0) : 0
  }))

  return {
    totalHours,
    totalPay,
    workByDate,
    workDays: Object.keys(workByDate).length,
    daily,
    monthSummary: { completedDays: completedCount, incompleteDays: incompleteCount, overtimeDays: overtimeCount, absentDays: absentCount, daysInMonth },
    meetings,
  }
}

function timeToMinutes(timeStr) {
  if (!timeStr) return 0
  // 兼容三种格式：
  //   "HH:MM"            （如 "08:32"）
  //   "HH:MM:SS"         （如 "08:32:00"，补签退记录，已经本地时间）
  //   "YYYY-MM-DDTHH:MM:SS.sssZ"  （普通打卡存的是 now.toISOString()，UTC）
  // 2026-07-02 修复：ISO 时间是 UTC，需 +8h 转 Beijing；非 ISO 已经是本地时间
  const isoIdx = timeStr.indexOf('T')
  if (isoIdx >= 0) {
    const d = new Date(timeStr)
    if (!isNaN(d.getTime())) {
      const beijingMs = d.getTime() + 8 * 3600 * 1000
      const bj = new Date(beijingMs)
      return bj.getUTCHours() * 60 + bj.getUTCMinutes()
    }
    return 0
  }
  const [h, m] = timeStr.split(':').map(Number)
  if (isNaN(h) || isNaN(m)) return 0
  return h * 60 + m
}

// ========== 工时申报导出 .docx ==========

// 管理员：导出单个成员的考勤表 .docx
app.get('/api/admin/worktime-claim/export/:name', async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name)
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    
    if (!wtc.year || !wtc.month) {
      return res.status(400).json({ ok: false, msg: '当前没有开放的申报周期' })
    }
    
    const submission = wtc.submissions[name]
    if (!submission) {
      return res.status(404).json({ ok: false, msg: '该成员尚未提交申报' })
    }
    
    // 计算工时数据（按日期+时段）
    const workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
    
    // 生成 docx
    const docBuffer = await generateAttendanceDocx(wtc.year, wtc.month, submission, workData, store)
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}_${wtc.year}年${wtc.month}月_勤工助学考勤表.docx`)
    res.send(docBuffer)
  } catch (e) {
    console.error('导出考勤表错误:', e)
    res.status(500).json({ ok: false, msg: '导出失败: ' + e.message })
  }
})

// 管理员：一键导出所有已提交成员的考勤表（zip）
app.get('/api/admin/worktime-claim/export-all', async (req, res) => {
  try {
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    
    if (!wtc.year || !wtc.month) {
      return res.status(400).json({ ok: false, msg: '当前没有开放的申报周期' })
    }
    
    const submittedNames = Object.keys(wtc.submissions).filter(k => wtc.submissions[k])
    if (submittedNames.length === 0) {
      return res.status(400).json({ ok: false, msg: '暂无已提交的申报' })
    }
    
    // 如果只有一个成员，直接返回单个文件
    if (submittedNames.length === 1) {
      const name = submittedNames[0]
      const submission = wtc.submissions[name]
      const workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
      const docBuffer = await generateAttendanceDocx(wtc.year, wtc.month, submission, workData, store)
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${wtc.year}年${wtc.month}月_全部考勤表.docx`)
      return res.send(docBuffer)
    }
    
    // 多个成员：需要 archiver 生成 zip，暂时逐个导出提示
    // 这里简化为返回第一个的下载链接列表
    res.json({ 
      ok: true, 
      msg: '请点击每个成员的「导出」按钮单独下载',
      names: submittedNames,
      exportUrls: submittedNames.map(n => `/api/admin/worktime-claim/export/${encodeURIComponent(n)}`)
    })
  } catch (e) {
    console.error('批量导出错误:', e)
    res.status(500).json({ ok: false, msg: '导出失败: ' + e.message })
  }
})

// 管理员：按模板导出全部成员的工时名单（xlsx）
// 规则：所有成员都导出；已提交的填工时，未提交的工时留空
app.get('/api/admin/worktime-claim/export-roster', async (req, res) => {
  try {
    const store = await readStore()
    const wtc = store.workTimeClaim || { year: null, month: null, isOpen: false, submissions: {} }
    const members = Array.isArray(store.members) ? store.members : []
    if (members.length === 0) {
      return res.status(400).json({ ok: false, msg: '暂无成员数据' })
    }

    const wb = new ExcelJS.Workbook()
    try {
      await wb.xlsx.readFile(ROSTER_TEMPLATE_PATH)
    } catch (e) {
      console.error('[export-roster] 读取模板失败:', e.message)
      return res.status(500).json({ ok: false, msg: '读取导出模板失败: ' + e.message })
    }
    const ws = wb.getWorksheet('Sheet0') || wb.worksheets[0]
    if (!ws) return res.status(500).json({ ok: false, msg: '导出模板无工作表' })

    // 模板第 2 行是示例行（红色字体 = 待填写占位）。
    // 数据行统一采用模板的"预设数据行格式"：等线 11、居中、黑色；
    // 学号列保持文本格式 @（防止 12 位学号变形），申报工时列用数字格式（方便对方 SUM）。
    const STYLE_ROW = 2
    const dataStyle = {
      font: { name: '等线', size: 11, color: { argb: 'FF000000' } },
      alignment: { horizontal: 'center', vertical: 'middle' },
    }

    const submissions = wtc.submissions || {}
    members.forEach((name, idx) => {
      const rowNo = STYLE_ROW + idx
      const row = ws.getRow(rowNo)
      for (let c = 1; c <= 5; c++) {
        const cell = row.getCell(c)
        cell.style = JSON.parse(JSON.stringify(dataStyle))
        cell.numFmt = (c === 5) ? 'General' : '@'
      }
      const sub = submissions[name]
      const profile = (store.memberProfiles && store.memberProfiles[name]) || {}
      const studentId = String((profile.studentId || (sub && sub.studentId) || '')).trim()
      const hours = sub ? Number(sub.totalHours) : null

      row.getCell(1).value = name
      row.getCell(2).value = studentId
      row.getCell(3).value = ROSTER_POST_TYPE
      row.getCell(4).value = ROSTER_POST_NAME
      // 未提交 → 工时留空（null），已提交 → 数值
      row.getCell(5).value = (hours === null || hours === undefined || Number.isNaN(hours)) ? null : hours
      row.height = 17
    })

    // 清掉模板可能残留的多余行（成员数少于模板示例行数时不会有，这里兜底）
    const buffer = await wb.xlsx.writeBuffer()
    const year = wtc.year || new Date().getFullYear()
    const month = wtc.month || (new Date().getMonth() + 1)
    const fileName = `${year}年${month}月_助理工时考勤名单.xlsx`
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="roster-${year}-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
    res.send(Buffer.from(buffer))
  } catch (e) {
    console.error('[export-roster] 导出失败:', e)
    res.status(500).json({ ok: false, msg: '导出失败: ' + e.message })
  }
})

// ========== 值班搭子留言 ==========

app.post('/api/partner-message', async (req, res) => {
  try {
    const store = await readStore()
    const { from, to, message } = req.body
    if (!from || !to || !message) return res.status(400).json({ ok: false, msg: '参数不完整' })
    if (message.length > 200) return res.status(400).json({ ok: false, msg: '留言不能超过200字' })
    const msg = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      from, to, message,
      createdAt: new Date().toISOString(),
      read: false
    }
    if (!store.partnerMessages) store.partnerMessages = []
    store.partnerMessages.push(msg)
    await writeStore({ partnerMessages: store.partnerMessages })
    res.json({ ok: true, msg: '留言发送成功' })
  } catch (e) {
    console.error('留言保存失败:', e)
    res.status(500).json({ ok: false, msg: '保存失败' })
  }
})

app.get('/api/partner-messages', async (req, res) => {
  const store = await readStore()
  const name = req.query.name
  if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })
  // 返回发给该用户和该用户发出的所有留言（按时间倒序）
  const msgs = (store.partnerMessages || []).filter(m => m.to === name || m.from === name)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  res.json({ ok: true, messages: msgs })
})

app.put('/api/partner-message/:id/read', async (req, res) => {
  try {
    const store = await readStore()
    const id = req.params.id
    const msg = (store.partnerMessages || []).find(m => m.id === id)
    if (!msg) return res.status(404).json({ ok: false, msg: '留言不存在' })
    msg.read = true
    await writeStore({ partnerMessages: store.partnerMessages })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, msg: '操作失败' })
  }
})



// ========== 补签退申请 (v4.2) ==========
app.post('/api/supp-checkout', async (req, res) => {
  try {
    const { name, date, time, reason } = req.body
    if (isWebFeatureBlocked(req, 'suppCheckout')) {
      return res.json({ ok: false, maintenance: true, msg: WEB_CHECKIN_MAINTENANCE.notice })
    }
    if (!name || !date || !time) return res.json({ ok: false, msg: '参数不完整' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return res.json({ ok: false, msg: '日期格式不正确' })
    if (!/^\d{1,2}:\d{2}$/.test(String(time))) return res.json({ ok: false, msg: '时间格式不正确' })
    const [hh, mm] = String(time).split(':').map(Number)
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return res.json({ ok: false, msg: '时间范围不正确' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })
    if (!store.suppCheckouts) store.suppCheckouts = []
    const dup = store.suppCheckouts.find(c => c.name === name && c.date === date && c.status === 'pending')
    if (dup) return res.json({ ok: false, msg: '该日期已有待审核的补签退申请' })
    const record = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      name, date, time, reason: reason || '',
      status: 'pending',
      createdAt: new Date().toISOString(),
      reviewedAt: null,
      reviewedBy: null,
      comment: ''
    }
    store.suppCheckouts.push(record)
    await writeStore(store)
    res.json({ ok: true, msg: '申请已提交' })
  } catch (e) { res.json({ ok: false, msg: '服务器错误' }) }
})

// 成员：选班页数据（是否开放选班 + 各时段已选情况 + 我的选择）
// 小程序「选班」页一次拉齐，避免多次请求
app.get('/api/member/select-status', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })
    const store = await readStore()
    if (!store.members.includes(name)) return res.json({ ok: false, msg: '成员不存在' })

    const confirmed = !!(store.scheduleStart && store.scheduleEnd)
    const beforeStart = isBeforeStartTime(store)
    let selectOpen = true
    let reason = ''
    if (confirmed) {
      selectOpen = false
      reason = '排班表已确认生效，暂不可修改'
    } else if (beforeStart) {
      selectOpen = false
      reason = '排班尚未开始，请等待管理员设置开始时间'
    }

    const schedule = store.schedule || {}
    const timeSlots = store.timeSlots || defaultStore().timeSlots
    const days = store.days || ['周一', '周二', '周三', '周四', '周五']

    // 我已选的时段
    const mySlots = []
    days.forEach(day => {
      const dayData = schedule[day]
      if (!dayData || typeof dayData !== 'object') return
      Object.keys(dayData).forEach(slotId => {
        const list = dayData[slotId]
        if (Array.isArray(list) && list.includes(name)) mySlots.push(day + '|' + slotId)
      })
    })

    // 我的候补
    const myWaitlist = (store.waitlist || [])
      .filter(w => w.name === name)
      .map(w => ({ day: w.day, slotId: w.slotId, time: w.time }))

    res.json({
      ok: true,
      selectOpen,
      reason,
      startTime: store.startTime || null,
      scheduleStart: store.scheduleStart || null,
      scheduleEnd: store.scheduleEnd || null,
      confirmed,
      maxPerSlot: normalizeMaxPerSlot(store.maxPerSlot),
      timeSlots,
      days,
      schedule,
      mySlots,
      myWaitlist
    })
  } catch (e) {
    console.error('[member/select-status] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// ========== 课室占用看板（v8.11） ==========
// 数据源是学院教务系统的课室占用看板，只在校内网能看，且没有 CORS 头。
// 所以由后端抓取并解析成 JSON，网页端 / 小程序端都通过这里取。
//
// GET /api/ks/rooms?date=YYYY-MM-DD[&building=楼名][&free=1]
//   date     —— 任意日期，内部归一到所在周的周一
//   building —— 可选，按教学楼过滤
//   free     —— 可选，1 = 只返回「当天全部时段都空闲」的课室
//
// 返回：{ ok, weekStart, weekEnd, days, buildings, rooms, stats, fetchedAt, cached }
// 失败：{ ok:false, code, msg }
//   code=UNREACHABLE —— 连不上教务系统（服务端出网被墙 / 教务系统改版 / 临时故障）
//   code=PARSE_FAILED —— 连上了但页面结构变了
//
// 关于「不在校园网」提示：抓取发生在服务端（Render），与用户所在网络无关，
// 所以正常情况下所有人都能拿到数据。只有服务端真的连不上时才会返回错误码。
app.get('/api/ks/rooms', async (req, res) => {
  try {
    const date = String(req.query.date || '').trim()
    const building = String(req.query.building || '').trim()
    const freeOnly = String(req.query.free || '') === '1'
    const result = await ksBoard.getOccupancy(date)
    if (!result || !result.ok || !result.data) {
      return res.json({ ok: false, code: 'FETCH_FAILED', msg: '课室数据获取失败' })
    }
    const data = result.data

    // 按楼过滤
    let buildings = data.buildings
    if (building) {
      buildings = buildings.filter(b => b.name === building)
    }

    // 展平成课室列表（方便前端直接渲染）
    const rooms = []
    buildings.forEach(b => {
      b.rooms.forEach(r => {
        const busyCount = r.slots.filter(s => s.busy).length
        rooms.push({
          building: b.name,
          name: r.name,
          desc: r.desc,
          seats: r.seats,
          busyCount: busyCount,
          totalSlots: r.slots.length,
          freeSlots: r.slots.length - busyCount,
          allFree: busyCount === 0,
          slots: r.slots
        })
      })
    })

    // free=1：只保留整周全空闲的课室
    const filtered = freeOnly ? rooms.filter(r => r.allFree) : rooms

    res.json({
      ok: true,
      weekStart: data.weekStart,
      weekEnd: data.weekEnd,
      days: data.days,
      buildings: buildings.map(b => ({ name: b.name, roomCount: b.rooms.length })),
      rooms: filtered,
      stats: {
        roomCount: rooms.length,
        freeRoomCount: rooms.filter(r => r.allFree).length,
        busyRoomCount: rooms.filter(r => r.busyCount > 0).length,
        filteredCount: filtered.length
      },
      fetchedAt: data.fetchedAt,
      cached: !!result.cached,
      // v8.11.1：数据来源。collector = 校园网采集器推送；direct = Render 自己抓的；
      //            stale = 用的旧缓存（采集器可能停了）
      source: result.source || data.source || 'unknown',
      stale: !!result.stale,
      staleMinutes: result.staleMinutes || 0
    })
  } catch (e) {
    console.error('[ks/rooms] error:', e.code || '', e.message)
    const code = e.code === 'UNREACHABLE' ? 'UNREACHABLE'
      : (e.code === 'PARSE_FAILED' ? 'PARSE_FAILED' : 'FETCH_FAILED')
    const msg = code === 'UNREACHABLE'
      ? '暂时无法连接学院教务系统，请稍后重试'
      : (code === 'PARSE_FAILED'
        ? '课室看板数据格式有变化，暂时无法读取'
        : '课室数据获取失败，请稍后重试')
    res.json({ ok: false, code: code, msg: msg })
  }
})

// ========== 采集器推送接口（v8.11.1） ==========
// 为什么需要这个：教务系统属于中国教育和科研网（CERNET），Render 在境外访问不到，
// 浏览器/小程序端又受 CORS 和域名白名单限制不能直连。
// 所以由一台**校园网内**的机器定时抓取后推送到这里，网页端和小程序端照常读。
//
// POST /api/ks/push
//   body: { weekStart, days, buildings }   —— 已解析的结构
//   或:   { weekStart, html }              —— 原始 HTML（服务器来解析）
//   header: X-KS-Push-Token（若服务端配了 KS_PUSH_TOKEN 则必须带对）
app.post('/api/ks/push', async (req, res) => {
  try {
    const token = req.headers['x-ks-push-token'] || (req.body && req.body.token) || ''
    if (!ksBoard.checkPushToken(token)) {
      return res.status(401).json({ ok: false, msg: '推送密钥不正确' })
    }
    const body = req.body || {}
    const weekStart = String(body.weekStart || '').trim()
    if (!weekStart) return res.status(400).json({ ok: false, msg: '缺少 weekStart' })

    // 方式 ①：推原始 HTML（推荐 —— 解析逻辑只维护一份，在服务器端）
    if (body.html) {
      const r = ksBoard.pushRawHtml(weekStart, String(body.html))
      if (!r.ok) return res.status(400).json(r)
      console.log('[ks/push] 已接收原始 HTML:', weekStart, r.roomCount, '个课室')
      return res.json(r)
    }
    // 方式 ②：推已解析的 JSON
    const r = ksBoard.pushFromCollector(body)
    if (!r.ok) return res.status(400).json(r)
    console.log('[ks/push] 已接收 JSON:', weekStart, r.roomCount, '个课室')
    res.json(r)
  } catch (e) {
    console.error('[ks/push] error:', e)
    res.status(500).json({ ok: false, msg: '服务器错误' })
  }
})

// 楼名列表（前端下拉框用）
app.get('/api/ks/buildings', async (req, res) => {
  try {
    const result = await ksBoard.getOccupancy(String(req.query.date || '').trim())
    if (!result || !result.ok || !result.data) {
      return res.json({ ok: false, code: 'FETCH_FAILED', msg: '课室数据获取失败' })
    }
    res.json({
      ok: true,
      buildings: result.data.buildings.map(b => ({ name: b.name, roomCount: b.rooms.length })),
      weekStart: result.data.weekStart,
      weekEnd: result.data.weekEnd,
      cached: !!result.cached
    })
  } catch (e) {
    console.error('[ks/buildings] error:', e.code || '', e.message)
    res.json({ ok: false, code: e.code === 'UNREACHABLE' ? 'UNREACHABLE' : 'FETCH_FAILED', msg: '课室数据获取失败' })
  }
})

// 手动刷新（清缓存后重新抓）—— 给「数据太旧」时用
app.post('/api/ks/refresh', async (req, res) => {
  try {
    ksBoard.clearCache()
    const result = await ksBoard.getOccupancy(String((req.body && req.body.date) || '').trim())
    res.json({ ok: true, weekStart: result.data.weekStart, fetchedAt: result.data.fetchedAt })
  } catch (e) {
    console.error('[ks/refresh] error:', e.code || '', e.message)
    res.json({ ok: false, code: e.code === 'UNREACHABLE' ? 'UNREACHABLE' : 'FETCH_FAILED', msg: '刷新失败' })
  }
})

// 成员：获取补签退列表（管理员）
app.get('/api/supp-checkouts', async (req, res) => {
  try {
    const store = await readStore()
    res.json({ ok: true, list: store.suppCheckouts || [] })
  } catch (e) { res.json({ ok: false, msg: '服务器错误' }) }
})

// 成员：查询自己的补签退申请（小程序「工时申报」页提醒用）
app.get('/api/supp-checkouts/mine', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return res.status(400).json({ ok: false, msg: '缺少name参数' })
    const store = await readStore()
    const list = (store.suppCheckouts || [])
      .filter(c => c.name === name)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    res.json({ ok: true, list })
  } catch (e) { res.json({ ok: false, msg: '服务器错误' }) }
})

// 审核补签退（管理员）
app.put('/api/supp-checkout/:id/review', async (req, res) => {
  try {
    const { id } = req.params
    const { action, comment } = req.body
    if (!['approve', 'reject'].includes(action)) return res.json({ ok: false, msg: '无效操作' })
    const store = await readStore()
    const item = (store.suppCheckouts || []).find(c => c.id === id)
    if (!item) return res.json({ ok: false, msg: '记录不存在' })
    if (item.status !== 'pending') return res.json({ ok: false, msg: '该申请已审核' })
    item.status = action === 'approve' ? 'approved' : 'rejected'
    item.reviewedAt = new Date().toISOString()
    item.reviewedBy = req.body.adminName || 'admin'
    item.comment = comment || ''
    if (action === 'approve') {
      if (!store.checkins) store.checkins = []
      store.checkins = store.checkins.filter(c => !(c.name === item.name && c.date === item.date && c.autoCheckout))
      store.checkins.push({
        id: 'supp_' + item.id,
        name: item.name,
        date: item.date,
      time: String(item.time).length === 5 ? item.time + ':00' : item.time,
        type: 'out',
        isSupp: true,
        latitude: null,
        longitude: null,
        createdAt: new Date().toISOString()
      })
    }
    await writeStore(store)
    res.json({ ok: true, msg: action === 'approve' ? '已通过' : '已拒绝' })
  } catch (e) { res.json({ ok: false, msg: '服务器错误' }) }
})
// 生成勤工助学考勤表 docx
async function generateAttendanceDocx(year, month, submission, workData, store) {
  const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, 
          WidthType, AlignmentType, BorderStyle } = require('docx')
  
  // 时段映射：将打卡时间归类到上午/下午/晚上
  function classifySlot(timeStr) {
    if (!timeStr) return ''
    const h = parseInt(timeStr.split(':')[0])
    if (h >= 6 && h < 12) return '上午'
    if (h >= 12 && h < 18) return '下午'
    if (h >= 18 && h <= 23) return '晚上'
    return ''
  }
  
  // 构建日期→时段映射
  const dateSlots = {}
  Object.entries(workData.workByDate || {}).forEach(([date, info]) => {
    dateSlots[date] = { am: '', pm: '', eve: '' }
    ;(info.slots || []).forEach(s => {
      if (s.overtime) {
        // 补报：根据内容或默认填入
        if (!dateSlots[date].am) dateSlots[date].am = '补报'
        else if (!dateSlots[date].pm) dateSlots[date].pm = '补报'
        else if (!dateSlots[date].eve) dateSlots[date].eve = '补报'
      } else {
        const period = classifySlot(s.in)
        const slotStr = s.in + '-' + s.out
        if (period === '上午' && !dateSlots[date].am) dateSlots[date].am = slotStr
        else if (period === '下午' && !dateSlots[date].pm) dateSlots[date].pm = slotStr
        else if (period === '晚上' && !dateSlots[date].eve) dateSlots[date].eve = slotStr
      }
    })
  })
  
  // 当月天数
  const daysInMonth = new Date(year, month, 0).getDate()
  
  // ========== 构建 Word 文档内容 ==========
  const children = []
  
  // 标题
  children.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { after: 200 },
    children: [new TextRun({ text: `（${year}）年（${month}）月勤工助学考勤表`, bold: true, size: 32 })]
  }))
  
  // 空行
  children.push(new Paragraph({ children: [new TextRun('')] }))
  
  // 个人信息表
  children.push(new Paragraph({
    spacing: { after: 100 },
    children: [new TextRun({ text: '个人信息', bold: true, size: 24 })]
  }))
  
  const infoTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: [
          cell('姓名', true), cell(submission.name || ''),
          cell('院系', true), cell(submission.department || '岭南学院'),
        ]
      }),
      new TableRow({
        children: [
          cell('学号', true), cell(submission.studentId || ''),
          cell('银行账号', true), cell(submission.bankAccount || ''),
        ]
      }),
      new TableRow({
        children: [
          cell('宿舍', true), cell(submission.dorm || ''),
          cell('联系电话', true), cell(submission.phone || ''),
        ]
      }),
    ]
  })
  children.push(infoTable)
  children.push(new Paragraph({ children: [new TextRun('')] }))
  
  // 固定信息表
  children.push(new Paragraph({
    spacing: { after: 100 },
    children: [new TextRun({ text: '工作信息', bold: true, size: 24 })]
  }))
  
  const fixedTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: [
          cell('工作单位', true), cell('岭南学院'),
          cell('工作部门', true), cell('学工办'),
        ]
      }),
      new TableRow({
        children: [
          cell('工作岗位', true), cell('学生助理'),
          cell('报酬标准', true), cell('25元/小时'),
        ]
      }),
      new TableRow({
        children: [
          cell('工作主要内容', true), 
          new TableCell({ ...cellOpts(), columnSpan: 3, children: [new Paragraph({ children: [new TextRun('学生助理')] })] }),
        ]
      }),
    ]
  })
  children.push(fixedTable)
  children.push(new Paragraph({ children: [new TextRun('')] }))
  
  // 工作时间表（按模板分三列：1-11, 12-22, 23-31）
  children.push(new Paragraph({
    spacing: { after: 100 },
    children: [new TextRun({ text: '工作时间记录', bold: true, size: 24 })]
  }))
  
  // 表头行
  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      cell('日期', true), cell('上午', true), cell('日期', true), cell('下午', true), cell('日期', true), cell('晚上', true),
    ]
  })
  
  const dataRows = []
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    const slots = dateSlots[dateStr] || {}
    
    if (d <= 11) {
      // 第一列组：日期 1-11
      dataRows.push(new TableRow({
        children: [
          cell(String(d)), cell(slots.am || ''),
          cell(''), cell(''),
          cell(''), cell(''),
        ]
      }))
    } else if (d <= 22) {
      // 第二列组：日期 12-22
      dataRows.push(new TableRow({
        children: [
          cell(''), cell(''),
          cell(String(d)), cell(slots.pm || slots.am || ''),
          cell(''), cell(''),
        ]
      }))
    } else {
      // 第三列组：日期 23-31
      dataRows.push(new TableRow({
        children: [
          cell(''), cell(''),
          cell(''), cell(''),
          cell(String(d)), cell(slots.eve || slots.pm || slots.am || ''),
        ]
      }))
    }
  }
  
  const workTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [headerRow, ...dataRows]
  })
  children.push(workTable)
  children.push(new Paragraph({ children: [new TextRun('')] }))
  
  // 汇总
  children.push(new Paragraph({
    spacing: { after: 100 },
    children: [new TextRun({ text: '汇总', bold: true, size: 24 })]
  }))
  
  const summaryTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: [
          cell('月工作时间总计（小时）', true), 
          new TableCell({ ...cellOpts(), children: [new Paragraph({ children: [new TextRun((workData.totalHours || 0).toFixed(1))] })] }),
          cell('月劳动报酬总计（元）', true),
          new TableCell({ ...cellOpts(), children: [new Paragraph({ children: [new TextRun((workData.totalPay || 0).toFixed(1))] })] }),
        ]
      }),
      new TableRow({
        children: [
          cell('所在单位考评意见', true),
          new TableCell({ ...cellOpts(), columnSpan: 3, children: [new Paragraph({ children: [new TextRun('')] })] }),
        ]
      }),
      new TableRow({
        children: [
          cell('备注', true),
          new TableCell({ ...cellOpts(), columnSpan: 3, children: [new Paragraph({ children: [new TextRun('')] })] }),
        ]
      }),
    ]
  })
  children.push(summaryTable)
  
  const doc = new Document({ sections: [{ children }] })
  const buffer = await Packer.toBuffer(doc)
  return buffer
}

// 辅助函数：创建表格单元格
function cell(text, isHeader = false) {
  return new TableCell({
    ...cellOpts(isHeader),
    children: [new Paragraph({ children: [new TextRun({ text: String(text), bold: isHeader, size: isHeader ? 22 : 20 })] })]
  })
}

function cellOpts(isHeader = false) {
  return {
    width: { size: isHeader ? 16.66 : 16.66, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 1 },
      bottom: { style: BorderStyle.SINGLE, size: 1 },
      left: { style: BorderStyle.SINGLE, size: 1 },
      right: { style: BorderStyle.SINGLE, size: 1 },
    },
    shading: isHeader ? { fill: 'F0F0F0' } : undefined,
    verticalAlign: 'center',
  }
}

// v8.9 冷启动优化：先 listen 再连 MongoDB（dbReady / waitForDb 定义见文件上方）
async function initDatabase() {
  const connected = await connectMongo()
  if (!connected) {
    console.log('[warn] MongoDB 连接失败，回退到文件存储模式')
    useFileFallback = true
    loadFromFile()
    ensureMembers()
    console.log('[db] 文件持久化已启用 (data/store.json)')
  }
  dbReady = true
  if (dbReadyPromise) {
    const r = dbReadyPromise
    dbReadyPromise = null
    r()
  }
  console.log(useFileFallback ? '[db] 文件持久化已启用' : '[db] MongoDB 持久化已启用')
}

async function start() {
  // 关键：先把端口开出来，数据库在后台连
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`排班系统运行中: http://localhost:${PORT}`)
    console.log('[boot] 端口已就绪，正在后台连接 MongoDB…')
  })

  try {
    await initDatabase()
  } catch (e) {
    console.error('[fatal] 数据库初始化失败:', e.message)
  }

  startAttendanceReminderScheduler()
  console.log('[wechat-reminder] 签到/签退自动提醒已启用')
}

if (require.main === module) {
  start().catch(e => {
    console.error('[fatal] 启动失败:', e.message)
    process.exit(1)
  })
}

// ========== v5.1 邮件模块（多 provider，自动 fallback）============
// 设计：Render 平台出站 SMTP 端口被黑洞（ETIMEDOUT/ENETUNREACH）。
//       改用 HTTP API（443 端口）可绕过。四个 provider 自动选择：
//         1) SENDGRID_API_KEY 设置 → 走 SendGrid HTTP API（推荐，支持 163.com 等免费邮箱作为 Single Sender）
//         2) BREVO_API_KEY 设置    → 走 Brevo HTTP API（需要自有域名，免费邮箱被拒）
//         3) RESEND_API_KEY 设置   → 走 Resend HTTP API（需先 verify 域才能群发）
//         4) 都没设                → 走 nodemailer/SMTP（兼容老配置，本地调试用）
//       可用 MAIL_PROVIDER 强制指定，否则按 env 自动判定。

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY  // SG.xxx（注意保密）
const SENDGRID_FROM    = process.env.SENDGRID_FROM     // 已验证的发件邮箱
const BREVO_API_KEY    = process.env.BREVO_API_KEY     // xkeysib-xxx
const BREVO_FROM       = process.env.BREVO_FROM        // 已 verify 域的发件邮箱
const RESEND_API_KEY   = process.env.RESEND_API_KEY    // re_xxx
const RESEND_FROM      = process.env.RESEND_FROM       // 'noreply@yourdomain.com'

function pickProvider() {
  if (process.env.MAIL_PROVIDER === 'sendgrid' && SENDGRID_API_KEY) return 'sendgrid'
  if (process.env.MAIL_PROVIDER === 'brevo'    && BREVO_API_KEY)    return 'brevo'
  if (process.env.MAIL_PROVIDER === 'resend'   && RESEND_API_KEY)   return 'resend'
  if (process.env.MAIL_PROVIDER === 'smtp')                         return 'smtp'
  // auto: 优先 sendgrid > brevo > resend > smtp
  if (SENDGRID_API_KEY) return 'sendgrid'
  if (BREVO_API_KEY)    return 'brevo'
  if (RESEND_API_KEY)   return 'resend'
  return 'smtp'
}

// Brevo（原 Sendinblue）HTTP API — 免费 300 封/天，无需自有域名，只需 verify 发件邮箱
// SendGrid HTTP API — 免费 100 封/天，支持 Single Sender Verification（可用 163.com 等免费邮箱）
async function sendViaSendGrid(opts) {
  const payload = {
    personalizations: [{ to: [{ email: opts.to }] }],
    from: { email: SENDGRID_FROM, name: MAIL_FROM_NAME },
    subject: opts.subject || '',
    content: [
      { type: 'text/plain', value: opts.text || '' },
      { type: 'text/html',  value: opts.html || '' }
    ]
  }
  const r = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${SENDGRID_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  })
  // SendGrid 成功时返回 202 + 空 body，不要 try parse JSON
  if (r.status === 202) return { messageId: r.headers.get('x-message-id') || '' }
  const body = await r.text()
  throw new Error(`SendGrid HTTP ${r.status}: ${body}`)
}

async function sendViaBrevo(opts) {
  const payload = {
    sender: { name: MAIL_FROM_NAME, email: BREVO_FROM },
    to: [{ email: opts.to }],
    subject: opts.subject || '',
    htmlContent: opts.html || '',
    textContent: opts.text || ''
  }
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': BREVO_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(payload)
  })
  if (!r.ok) {
    const body = await r.text()
    throw new Error(`Brevo HTTP ${r.status}: ${body}`)
  }
  return await r.json()
}

// Resend HTTP API — 免费 100/天 + 3000/月，免费测试域只发给账户持有人，需 verify 域才能群发
async function sendViaResend(opts) {
  const payload = {
    from: `${MAIL_FROM_NAME} <${RESEND_FROM}>`,
    to: opts.to,
    subject: opts.subject || '',
    html: opts.html || '',
    text: opts.text || ''
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  })
  if (!r.ok) {
    const body = await r.text()
    throw new Error(`Resend HTTP ${r.status}: ${body}`)
  }
  return await r.json()
}

async function resolveSmtpHost() {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(SMTP_HOST)) return SMTP_HOST
  try {
    const addresses = await dns.promises.resolve4(SMTP_HOST)
    if (addresses && addresses.length > 0) return addresses[0]
  } catch (_) {}
  return SMTP_HOST
}

async function sendViaSmtp(opts) {
  if (!SMTP_USER || !SMTP_PASS) {
    throw new Error('未配置 SMTP_USER/SMTP_PASS。建议使用 Brevo/SendGrid/Resend HTTP API。')
  }
  const connectHost = await resolveSmtpHost()
  const mailer = nodemailer.createTransport({
    host: connectHost,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    family: 4,
    pool: false,
    tls: { servername: SMTP_HOST },
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 15000,
    greetingTimeout:  15000,
    socketTimeout:    30000,
  })
  try {
    return await mailer.sendMail({
      from: `"${SMTP_FROM_NAME}" <${SMTP_USER}>`,
      to: opts.to,
      subject: opts.subject || '',
      text: opts.text || '',
      html: opts.html || '',
    })
  } finally {
    try { mailer.close() } catch (_) {}
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isMailNetworkError(errorText) {
  return /ENETUNREACH|ETIMEDOUT|ECONNREFUSED|ECONNRESET|network|timeout/i.test(String(errorText || ''))
}

// 核心发送：调用后阻塞异步发送，并把结果写入 store.emailLogs
// opts: { to, subject, html, text, fromName? }
// 返回: { ok, info?, error?, provider? }
async function sendEmail(opts) {
  const store = await readStore()
  if (!opts || !opts.to) return { ok: false, error: '缺少收件人' }
  const provider = pickProvider()
  const log = {
    id: `mail_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    at: getBeijingDateTimeString(),
    to: opts.to,
    subject: opts.subject || '',
    status: 'pending',
    provider,
  }
  async function saveLog(entry) {
    store.emailLogs = Array.isArray(store.emailLogs) ? store.emailLogs : []
    const cleanEntry = { ...entry }
    const idx = store.emailLogs.findIndex(l => l && l.id === cleanEntry.id)
    if (idx >= 0) store.emailLogs[idx] = cleanEntry
    else store.emailLogs.unshift(cleanEntry)
    if (store.emailLogs.length > 200) store.emailLogs.length = 200
    await writeStore({ emailLogs: store.emailLogs })
  }
  await saveLog(log)
  try {
    let info
    if (provider === 'sendgrid') {
      info = await sendViaSendGrid(opts)
    } else if (provider === 'brevo') {
      info = await sendViaBrevo(opts)
    } else if (provider === 'resend') {
      info = await sendViaResend(opts)
    } else {
      info = await sendViaSmtp(opts)
    }
    log.status = 'ok'
    log.messageId = (info && (info.messageId || info.id)) || ''
    await saveLog(log)
    return { ok: true, info, provider }
  } catch (e) {
    log.status = 'fail'
    log.error = (e && (e.message || String(e))) || '未知错误'
    // v5.0.2：ETIMEDOUT/ENETUNREACH 常见是部署平台到 SMTP 服务器的网络问题（不是配置问题），给运维提示
    if (e && (e.code === 'ETIMEDOUT' || e.code === 'ENETUNREACH' || e.code === 'ECONNREFUSED')) {
      log.error = log.error + ' ｜ 诊断：部署平台（如 Render）到 ' + SMTP_HOST + ':' + SMTP_PORT + ' 的出站网络不通。建议换 Brevo/Resend/SendGrid 等 HTTP API 服务。'
    }
    // Brevo/Resend 401/403提示凭据问题
    if (typeof log.error === 'string' && /\b(401|403)\b/.test(log.error)) {
      log.error = log.error + ' ｜ 诊断：API Key 无效或发件邮箱未 verify。Brevo 需在 Brevo 控制台 verify 发件邮箱；Resend 免费 plan 需 verify 自有域。'
    }
    await saveLog(log)
    return { ok: false, error: log.error, provider }
  }
}

// ========== v5.0 称号算法 ==========
// 评定一个成员在某月获得的称号（数组），可叠加

// 某成员的月度累计工时（按 store.allLogs 计算，跨月累计）
function getMemberTotalHours(store, name) {
  let total = 0
  const months = new Set()
  // 用 allLogs 是更优雅但没存，就用 submissions[name] 不全
  // 简化为：从各月 workTimeClaim.submissions 累加；如果没值则返回 0
  if (store.workTimeClaim && store.workTimeClaim.submissions && store.workTimeClaim.submissions[name]) {
    total = store.workTimeClaim.submissions[name].totalHours || 0
  }
  // 退路：用 overtime approved 累加
  if (store.overtimes) {
    store.overtimes.forEach(ot => {
      if (ot.name === name && ot.status === 'approved') total += (ot.hours || 0)
    })
  }
  // 也累加上已批准 schedule hours / 没有好源数据时跳过
  return total
}

// 计算某成员当月 day-detail（用于称号判定）
function computeMemberMonthlyAchievements(store, name, year, month) {
  const achs = []
  if (!store.workTimeClaim || !store.workTimeClaim.year || !store.workTimeClaim.month) {
    return achs
  }
  const wtc = store.workTimeClaim
  // 复用之前的 calculateMemberWorkTime
  let workData
  try {
    workData = calculateMemberWorkTime(store, name, wtc.year, wtc.month)
  } catch (_) {
    workData = {}
  }
  const ms = workData.monthSummary || {}
  const daily = workData.daily || []
  const meetings = workData.meetings || []

  //  全勤达人：本月所有排班天都完成（completed），且至少有一天排班
  const scheduledDays = daily.filter(d => d.scheduled && d.scheduled.length > 0)
  const completedDays = scheduledDays.filter(d => d.status === 'completed' || d.status === 'incomplete')
  if (scheduledDays.length >= 3 && completedDays.length === scheduledDays.length) {
    achs.push({ id: 'full_attend', icon: '', name: '本月全勤达人', desc: '本月所有排班天都准时打卡' })
  }

  //  例会全勤：本月所有例会都参会
  if (meetings.length > 0 && meetings.every(m => m.attended)) {
    achs.push({ id: 'meeting_full', icon: '', name: '例会全勤', desc: '本月所有例会都参会了' })
  }

  // ⏰ 守时之神：本月 5 天以上签到记录时间在 [班次-15min, 班次+5min] 范围内（v1 简化：要求所有有数据的签到都守时）
  // 这里略复杂：暂不实现，v2 时再做

  //  学习标兵（v1 临时用例会时长达到阈值的标签）
  const meetingHours = meetings.reduce((s, m) => s + (m.attendedHours || 0), 0)
  if (meetingHours >= 1.5) {
    achs.push({ id: 'learner', icon: '', name: '学习标兵', desc: '本月例会参会 ≥ ' + meetingHours.toFixed(1) + ' 小时' })
  }

  //  深夜值班：本月有至少 2 次 pm2 班次打卡
  const lateShifts = daily.filter(d =>
    d.scheduled && d.scheduled.some(s => s.slotId === 'pm2') && (d.status === 'completed' || d.status === 'incomplete')
  ).length
  if (lateShifts >= 2) {
    achs.push({ id: 'late_shift', icon: '', name: '深夜守护者', desc: '本月完成 ' + lateShifts + ' 个 pm2 班次' })
  }

  // ⭐ 累计里程碑（100h/200h/500h/1000h）—— 跨月累计
  const totalHours = getMemberTotalHours(store, name)
  const milestones = [100, 200, 500, 1000]
  milestones.forEach(ms_val => {
    if (totalHours >= ms_val && totalHours < ms_val + 10) {  // 只在刚跨过节点那一周给
      // v1 简化：每个里程碑都展示（不要求"首次跨过"）
      achs.push({
        id: 'milestone_' + ms_val,
        icon: '',
        name: '累计 ' + ms_val + ' 小时',
        desc: '你已累计值班 ' + totalHours.toFixed(1) + ' 小时',
      })
    }
  })

  //  单日标准：本月有 1 天以上达到当天 3h+ 班次（勤奋型）
  const heavyDays = daily.filter(d => (d.totalHours || 0) >= 3).length
  if (heavyDays >= 1) {
    achs.push({ id: 'hard_worker', icon: '', name: '勤奋之星', desc: '本月有 ' + heavyDays + ' 天超过 3 小时' })
  }

  //  早起鸟：本月有 am1 或 am2 班次打卡（前提 am 班）
  const morningShifts = daily.filter(d =>
    d.scheduled && d.scheduled.some(s => s.slotId === 'am1' || s.slotId === 'am2') && (d.status === 'completed' || d.status === 'incomplete')
  ).length
  if (morningShifts >= 1) {
    achs.push({ id: 'early_bird', icon: '', name: '早起鸟', desc: '本月完成 ' + morningShifts + ' 个早班' })
  }

  //  满勤+例会双满：本月全勤 + 例会全勤 都达成
  const hasFull = achs.some(a => a.id === 'full_attend')
  const hasMeetFull = achs.some(a => a.id === 'meeting_full')
  if (hasFull && hasMeetFull) {
    achs.push({ id: 'double_perfect', icon: '', name: '双满贯', desc: '本月值班 + 例会双全勤' })
  }

  return achs
}

// ========== v5.0 邮件模板 ==========

// 月度总结邮件 HTML 模板
function buildMonthlySummaryEmail(store, name, year, month) {
  let workData
  try { workData = calculateMemberWorkTime(store, name, year, month) } catch (_) { workData = {} }
  const totalHours = workData.totalHours || 0
  const totalPay = workData.totalPay || 0
  const days = (workData.daily || []).filter(d => (d.totalHours > 0) || (d.scheduled && d.scheduled.length > 0))
  const meetings = workData.meetings || []
  const achs = computeMemberMonthlyAchievements(store, name, year, month)

  // 日历字符串
  const monthLabel = year + ' 年 ' + month + ' 月'
  const subject = `【${SMTP_FROM_NAME}】${name} · ${monthLabel} 工时与荣誉总结`

  // 行（每天）：简洁
  const dayRows = days.map(d => {
    const statusCls = d.status === 'completed' ? '#d1fae5' : d.status === 'incomplete' ? '#dbeafe' : d.status === 'overtime' ? '#fef3c7' : d.status === 'absent' ? '#fee2e2' : '#f3f4f6'
    const statusText = ({completed:'已完成', incomplete:'待补', overtime:'补报', 'overtime-pending':'待审', absent:'缺勤', none:'—'})[d.status] || d.status
    return `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;color:#444">${d.date.slice(5)} ${d.weekday || ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;text-align:center">
        <span style="padding:2px 8px;border-radius:10px;font-size:12px;background:${statusCls}">${statusText}</span>
      </td>
      <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;text-align:right;font-weight:600">${(d.totalHours || 0).toFixed(1)}h</td>
    </tr>`
  }).join('')

  // 称号行
  const achRows = achs.map(a => `
    <tr><td style="padding:14px 18px;font-size:28px;width:60px;vertical-align:top">${a.icon}</td>
    <td style="padding:14px 18px;vertical-align:top">
      <div style="font-size:15px;font-weight:700;color:#7c3aed;margin-bottom:4px">${a.name}</div>
      <div style="font-size:13px;color:#666">${a.desc}</div>
    </td></tr>`).join('')

  // 例会行
  const meetRows = meetings.map(m => `
    <tr>
      <td style="padding:6px 12px;border-bottom:1px solid #f0f0f0">第 ${m.week} 周 · ${m.date}</td>
      <td style="padding:6px 12px;border-bottom:1px solid #f0f0f0;text-align:right;color:${m.attended ? '#166534' : '#9ca3af'}">${m.attended ? '参会 · ' + m.hours + 'h' : '未参会 · ' + m.hours + 'h'}</td>
    </tr>`).join('')

  const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#f6f7f9;font-family:'Microsoft YaHei',Arial,sans-serif;color:#333">
  <div style="max-width:680px;margin:24px auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.06)">
    <div style="background:linear-gradient(135deg,#8B1A1A,#c9302c);color:#fff;padding:28px 36px;text-align:center">
      <div style="font-size:13px;opacity:0.85;letter-spacing:2px">中山大学岭南学院 · 学工办助理</div>
      <h1 style="margin:8px 0 0;font-size:24px;font-weight:600">${monthLabel} 工时与荣誉总结</h1>
    </div>

    <div style="padding:24px 36px">
      <div style="font-size:15px;line-height:1.7;margin-bottom:6px">亲爱的 <b style="color:#8B1A1A">${name}</b> 同学：</div>
      <div style="font-size:14px;line-height:1.7;color:#555;margin-bottom:20px">这是你 ${monthLabel} 的勤工助学值班总结，请查收。</div>

      <div style="display:flex;gap:14px;margin-bottom:24px;text-align:center">
        <div style="flex:1;padding:18px;background:linear-gradient(135deg,#fef3c7,#fde68a);border-radius:10px">
          <div style="font-size:13px;color:#92400e">累计工时</div>
          <div style="font-size:28px;font-weight:700;color:#92400e;margin-top:4px">${totalHours.toFixed(1)}<span style="font-size:14px">h</span></div>
        </div>
        <div style="flex:1;padding:18px;background:linear-gradient(135deg,#fce7f3,#fbcfe8);border-radius:10px">
          <div style="font-size:13px;color:#9d174d">本月报酬</div>
          <div style="font-size:28px;font-weight:700;color:#9d174d;margin-top:4px">¥${totalPay.toFixed(1)}</div>
        </div>
        <div style="flex:1;padding:18px;background:linear-gradient(135deg,#dbeafe,#bfdbfe);border-radius:10px">
          <div style="font-size:13px;color:#1e40af">值班天数</div>
          <div style="font-size:28px;font-weight:700;color:#1e40af;margin-top:4px">${ms_days(workData)}<span style="font-size:14px">天</span></div>
        </div>
      </div>

      ${achs.length > 0 ? `
      <h2 style="font-size:17px;margin:24px 0 12px;color:#8B1A1A;letter-spacing:1px">本月获得的荣誉</h2>
      <table style="width:100%;border-collapse:collapse;background:#faf6ff;border:1px solid #e9d5ff;border-radius:10px;overflow:hidden">${achRows}</table>
      ` : `
      <div style="margin:20px 0;padding:14px;background:#f9fafb;border-radius:8px;color:#666;font-size:14px;text-align:center"> 本月暂未获得荣誉称号，继续加油！</div>
      `}

      ${meetings.length > 0 ? `
      <h2 style="font-size:17px;margin:24px 0 12px;color:#8B1A1A;letter-spacing:1px">本月例会参会</h2>
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden"><tbody>${meetRows || '<tr><td style="padding:14px;text-align:center;color:#999" colspan="2">本月无例会</td></tr>'}</tbody></table>
      ` : ''}

      <h2 style="font-size:17px;margin:24px 0 12px;color:#8B1A1A;letter-spacing:1px">每日明细</h2>
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;font-size:13px">
        <thead><tr style="background:#f8fafc"><th style="padding:10px 12px;text-align:left;border-bottom:1px solid #e5e7eb">日期</th><th style="padding:10px 12px;border-bottom:1px solid #e5e7eb">状态</th><th style="padding:10px 12px;text-align:right;border-bottom:1px solid #e5e7eb">工时</th></tr></thead>
        <tbody>${dayRows || '<tr><td colspan="3" style="padding:20px;text-align:center;color:#999">本月无排班和打卡记录</td></tr>'}</tbody>
      </table>

      <div style="margin-top:28px;padding:16px;background:#fef9c3;border-left:4px solid #facc15;border-radius:6px;font-size:13px;color:#713f12;line-height:1.6">
        <b>温馨提示</b>：如有疑问或数据不符，请登录系统核对每周打卡记录，或在工作群联系管理员。
      </div>
    </div>

    <div style="padding:18px 36px;background:#f9fafb;border-top:1px solid #eef0f3;font-size:12px;color:#888;text-align:center;line-height:1.6">
      ${SMTP_FROM_NAME}<br>
      本邮件由系统自动发送，请勿直接回复
    </div>
  </div>
</body></html>`

  const text = `${monthLabel} 工时与荣誉总结\n姓名：${name}\n累计工时：${totalHours.toFixed(1)}h\n本月报酬：¥${totalPay.toFixed(1)}\n荣誉：${achs.map(a => a.name).join('、') || '无'}`
  return { subject, html, text }
}

function ms_days(workData) {
  const ms = (workData && workData.monthSummary) || {}
  return (ms.completedDays || 0) + (ms.overtimeDays || 0)
}

// 其他通用模板
function buildScheduleConfirmEmail(store, scheduleStart, scheduleEnd, days, slotCount) {
  const subject = `【${SMTP_FROM_NAME}】${formatMonth(new Date(scheduleStart))}排班已开启，请尽快选班`
  const html = `
<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f6f7f9;font-family:'Microsoft YaHei',Arial,sans-serif">
<div style="max-width:600px;margin:24px auto;background:#fff;border-radius:10px;padding:32px">
  <h2 style="color:#8B1A1A;margin:0 0 18px">排班已开启</h2>
  <p style="line-height:1.7;color:#444">新一轮排班表已发布，请尽快登录系统选班。</p>
  <div style="padding:16px;background:#fef3c7;border-radius:8px;margin:18px 0">
    <div><b>排班周期：</b>${scheduleStart} ~ ${scheduleEnd}</div>
    <div><b>已排时段数：</b>${slotCount}</div>
  </div>
  <p style="color:#888;font-size:13px">${SMTP_FROM_NAME} · 自动通知</p>
</div>
</body></html>`
  return { subject, html, text: `排班已开启：${scheduleStart} ~ ${scheduleEnd}` }
}

function buildWorktimeClaimOpenEmail(store, year, month) {
  const subject = `【${SMTP_FROM_NAME}】${year} 年 ${month} 月工时申报已开放`
  const html = `
<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f6f7f9;font-family:'Microsoft YaHei',Arial,sans-serif">
<div style="max-width:600px;margin:24px auto;background:#fff;border-radius:10px;padding:32px">
  <h2 style="color:#8B1A1A;margin:0 0 18px">月度工时申报已开放</h2>
  <p style="line-height:1.7;color:#444">${year} 年 ${month} 月工时申报已开放，请登录系统核对工时并提交。</p>
  <div style="padding:16px;background:#dbeafe;border-radius:8px;margin:18px 0;color:#1e40af">
    ⏰ 请在管理员关闭申报之前提交
  </div>
  <p style="color:#888;font-size:13px">${SMTP_FROM_NAME} · 自动通知</p>
</div>
</body></html>`
  return { subject, html, text: `${year} 年 ${month} 月工时申报已开放` }
}

function buildPasswordResetEmail(name, newPassword) {
  const subject = `【${SMTP_FROM_NAME}】密码已重置通知`
  const html = `
<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f6f7f9;font-family:'Microsoft YaHei',Arial,sans-serif">
<div style="max-width:600px;margin:24px auto;background:#fff;border-radius:10px;padding:32px">
  <h2 style="color:#8B1A1A;margin:0 0 18px">密码已重置</h2>
  <p style="line-height:1.7;color:#444">管理员已为账号 <b style="color:#8B1A1A">${name}</b> 重置登录密码：</p>
  <div style="padding:18px;background:#f3f4f6;border-radius:8px;margin:18px 0;text-align:center">
    <div style="font-size:28px;font-weight:700;letter-spacing:4px;color:#8B1A1A;font-family:Consolas,Monaco,monospace">${newPassword}</div>
  </div>
  <p style="line-height:1.7;color:#666;font-size:13px">请尽快登录系统并在"修改密码"中重置成自己的密码。如非本人操作请及时联系管理员。</p>
  <p style="color:#888;font-size:13px">${SMTP_FROM_NAME} · 自动通知</p>
</div>
</body></html>`
  return { subject, html, text: `账号 ${name} 密码已重置为：${newPassword}` }
}

function formatMonth(d) {
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月'
}

module.exports = {
  addMemberToStore,
  autoCloseExpiredCheckins,
  calculateAutoOvertimeHours,
  calculateMemberWorkTime,
  checkinDistanceMeters,
  buildMemberWeekSchedule,
  defaultStore,
  getMemberTodayStatus,
  getEffectiveShiftsForMember,
  removeMemberRelatedData,
  normalizeWechatSubscriptionSettings,
  normalizeMaxPerSlot,
  slotOverlapMinutes,
  timeToMinutes,
  wgs84ToGcj02
}
