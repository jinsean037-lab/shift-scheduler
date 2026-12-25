# shift-scheduler-v4 — 学工办助理排班管理系统

## 关键数据模型怪癖

**补签退（supp checkout）记录没有 `slotId` 字段。**

`POST /api/supp-checkout` 只接收 `name/date/time/reason`，管理员批准后 push 到 `store.checkins` 的记录：
```js
{ id: 'supp_' + item.id, name, date, time: item.time + ':00', type: 'out', isSupp: true }
// 没有 slotId，没有 lat/lng
```

**任何过滤 `c.slotId === someSlot` 的代码都会悄悄把补签退排除掉。** 这就是 2026-06-03 修的几个 bug 的根因：
- 月度状态判断时补签退被判成"缺勤"或"进行中"
- `loadAdminCheckins` 算不出工时（因为把 `outs` 过滤成了 `!c.isSupp`）
- `calculateMemberWorkTime` 同上

修复方式：补签退应通过 `SLOT_WINDOWS` 时间窗反查所属 slot（`server.js:1305-1310`）：
```js
const SLOT_WINDOWS = {
  am1: { start: '07:45', end: '10:15' },
  am2: { start: '09:45', end: '12:15' },
  pm1: { start: '14:15', end: '16:15' },
  pm2: { start: '15:45', end: '17:45' }  // ±15min tolerance
}
// supp time slice(0,5) 落在哪个窗口就归哪个 slot
```

配对时也要把补签退当作签退的"回退选项"——先配正常签退，没有时再用补签退。

## 补签退时间窗必须比签到窗口更宽

补签退是成员声明的"实际离开时间"，**可能晚于 slot 结束时间（加班）**。所以匹配时要用单独的 `SUPP_WINDOWS`（`server.js:1311-1317`）：
```js
const SUPP_WINDOWS = {
  am1: { start: '08:00', end: '11:00' },  // slot 10:00 + 60min 加班容忍
  am2: { start: '10:00', end: '13:00' },
  pm1: { start: '14:30', end: '17:00' },
  pm2: { start: '16:00', end: '18:30' }
}
```
不要用 `SLOT_WINDOWS`（签到窗口）来匹配 supp——会漏掉 10:00 之后才补签的加班情况。

## 跨天记录配对必须按日期过滤

`loadAdminCheckins` 按名字分组（不是按天），所以一个成员的 ins/outs 可能来自不同日期。配对时 **必须** 先 `o.date === iDate` 过滤，否则会把昨天 18:30 的签退错配给今天 8:30 的签到 → 算出 10h（实际只有 2h）。`calculateMemberWorkTime` 已经是先按日期 group 了所以没问题。

## 补签退的优先级

在 `loadAdminCheckins` 配对时，**supp 优先于 normal out**——supp 是成员声明的"实际离开时间"，意图就是覆盖缺失的签退。如果当日既有 normal out 又有 supp，用 supp 的时间（即使 normal out 更晚）。

## 部署

用户手动 `git push` → Render 自动部署。生产用 MongoDB (`MONGO_URI` 环境变量)，本地/回退用 `data/store.json`。

## 主页面布局（2026-06-30 修过）

`.main-page` 是 flex column，包含 `.app-header`（sticky top:0 z-index:100 高 56px）和 `.app-body`（CSS Grid 220px 1fr 两列）。

**结构**：
- `.app-body { display: grid; grid-template-columns: 220px 1fr; grid-template-areas: "sidebar main"; }`
- `.app-body > .sidebar { grid-area: sidebar; }`
- `.app-body > .main-content { grid-area: main; }`

**最致命的坑（2026-06-30 找到）**：HTML 嵌套错误会导致 view 跑出 main-content 之外。
- 如果 `<div class="page-view">` 内部多了**一个多余的 `</div>`**，HTML 解析器会提前关闭外层的 `<main>`，让后续所有 view 变成 mainPage 的直接子元素
- 表现：sidebar 正常在左，但"主内容"渲染在 main 之外、app-body 之下，看起来"跑到了下面"
- 诊断方法：在浏览器 DevTools 选中 view，查看 `path` 或 `parentElement`——如果直接挂在 `#mainPage` 而不是 `main#mainContent`，就是这个问题
- 修法：用 grep 数 `<div` 和 `</div>` 的数量，必须严格相等

**修 admin 页面布局错位时优先检查**：
1. 选中 view 看是否真的在 `main.main-content` 里（不是 mainPage 直接子）
2. 用 `grep -c '<div' file.html` 和 `grep -c '</div>' file.html` 全文数 div 平衡
3. 检查 mainContent 的 `getBoundingClientRect().height` —— 正常应该接近 viewport 高度减去 header，如果只有几十 px 说明里面的 view 都空了

## 文件结构（避免重复探索）

- `backend/server.js` — 单文件 Express 服务，~2400 行，所有 API + 业务逻辑
- `backend/public/index.html` — 单文件 SPA，~4800 行，登录+成员端+管理员端全在一起
- 管理员子菜单项 → 页面 view 容器 → `loadAdminXxx()` 函数，命名三件套要保持一致

## 工时申报日历视图（2026-07-02 新增 v4.2）

成员端"工时申报"页用日历替代原来的纯数字统计，方便核对每天工时。

**后端** (`server.js` 的 `calculateMemberWorkTime`)：
- 在原有 `workByDate`（docx 导出仍用）之外，新增返回字段 `daily: [...]` 和 `monthSummary: {...}`
- `daily[i]` 是按月顺序的每日对象，含 `date / weekday / isToday / scheduled / checkinSlots / approvedOvertimes / pendingOvertimes / totalHours / status`
- `status` 枚举（**关键业务规则——补报覆盖缺勤**）：
  - `completed` — 有打卡（不论是否同时有补报）
  - `overtime` — 无打卡但有**通过补报**（覆盖原本的缺勤，或无排班的额外工作）
  - `overtime-pending` — 无打卡但有**待审核**补报（不算缺勤也不算完成，仅显示）
  - `absent` — 有排班且无打卡且无任何补报
  - `none` — 无排班无工作
- `monthSummary`：`completedDays / overtimeDays / absentDays / daysInMonth`

**前端** (`backend/public/index.html`)：
- `loadWorkTimeClaim()` 改为渲染 7×5 日历网格 + 5 张色卡汇总（已完成/仅补报/缺勤/总工时/报酬）
- 点击日期 → `showWtDayDetail(dateStr)` 弹 modal，显示排班/打卡/补报明细 + 状态说明
- 缺勤日期的格子右下角显示红色"去补报"按钮 → `wtGoOvertime(dateStr)` 切到 `checkinView` 并预填 `#otDate`
- CSS 在 `.worktime-calendar / .wt-cal-* / .wt-summary-* / .wt-modal-*` 一组类名下，按 status 着色（绿/黄/橙/红/灰）

**修改时注意**：
- 不要破坏 `workByDate[date]` 现有的 `slots / hours / finalHours` 字段（docx 生成器 `generateAttendanceDocx` 仍依赖它们）
- 新增 `checkinHours / overtimeHours` 字段是**追加**的，向后兼容
- 如果要改状态判定逻辑，集中在 `calculateMemberWorkTime` 末尾的"状态判定"块（约 server.js:2030 附近），别在多处重复
- **状态枚举（v4.2 含 incomplete）**：
  - `completed` ✓ 已打卡（有配对的 in/out）
  - `incomplete` 🕐 已签到未签退（有签到但没签退，按2h估算，**不算缺勤**）—— 2026-07-02 加的，修"有2h但归缺勤"的bug
  - `overtime` 📝 补报（无打卡但有通过补报，覆盖缺勤）
  - `overtime-pending` ⏳ 补报待审
  - `absent` ⚠️ 缺勤（排班未到，无签到无补报）
  - `none` — 无排班无工作

**UI 行为**：
- 日历头部有"🔄 刷新"按钮（成员提交补报后回来看，可手动刷新状态）
- 所有详情 modal 都补了一个"关闭"按钮（包括缺勤），不会卡住弹窗
- incomplete 状态的 modal 有"📍 去补签退"按钮，跳转到打卡页
- 月汇总卡新增"签到未签退"蓝色统计卡

## 工时计算的几个时区/格式陷阱（2026-07-02 集中修过）

**打卡记录 `time` 字段三种格式共存**：
- 普通签到/签退：`now.toISOString()` → `"2026-06-01T08:32:00.000Z"`（**UTC**）
- 补签退（admin 批准后写入）：`item.time + ':00'` → `"10:05:00"`（**已经是本地时间**）
- 早期可能直接是 `"HH:MM"`

任何用到 `timeToMinutes` 或显示时间的地方都要先归一化：
- `timeToMinutes(timeStr)`（`server.js:2130`）：如果含 `T`，parse ISO 转 Beijing（+8h）；非 ISO 已经是本地直接用
- `normalizeHHMM(timeStr)`（`server.js:1883`）：同上逻辑，用于 modal/详情里给用户看
- 前端的 `timeStrToMinutes`（`index.html:3750`）已经做得对（regex 提取 + new Date 回退）

**修复历史 bug**：
- 之前 `timeToMinutes` 只支持 `HH:MM`，普通签退的 ISO 时间解析为 NaN → 配对失败 → 误判"已签到未签退"，且 modal 显示 "00:24" 这种 UTC 时间（差 8h）
- 症状：日历上一堆"已签到未签退"蓝色格子，modal 显示 00:24 这种错位时间，工时偏高（如陈宇涵 30h）

## incomplete 估算用 slot 实际时长（2026-07-02）

`SLOT_HOURS`（`server.js:1222`）定义每个 slot 的标准时长：
- `am1`: 2h (8:00-10:00)
- `am2`: 2h (10:00-12:00)
- `pm1`: 1.5h (14:30-16:00)
- `pm2`: 1.5h (16:00-17:30)

`calculateMemberWorkTime` 估算"无签退"时，按 `inRec.slotId` 查 SLOT_HOURS 求和（之前固定 2h/slot，导致 pm1/pm2 重复计费 +1h）

## 配对截断规则（防止工时偏高，2026-07-02）

业务规则：**成员当天有 X 小时排班，正常签到签退最多获得 X 小时**，超出部分必须靠补报。

`calculateMemberWorkTime` 配对合并组后两道截断：
1. **跨天错配截断**：`MAX_PAIR_DURATION_MIN = 240` 分钟，配对时长超过 4h 视为错配（典型场景：成员补签退时间填错成 00:00）。原始时长仍记在 `slots[].originalDuration` 字段供排查。
2. **slot 时长截断**：按 `inRec.slotId` 或 `slotByInTime(inTime)` 推断 slot，`diffMinutes = min(diffMinutes, SLOT_HOURS[slot]*60)`。设置 `slots[].cappedBySlot = true` 标记。

**触发案例**：
- 陈宇涵 6/9 10:16 签到 + 00:00 补签退（管理员错审） → 原 14h → 截断 2h
- 陈宇涵 6/3 09:52-12:02 → 原 2h10m → 四舍五入 2.5h → 截断 2h

**为什么用 cap 而不是 reject**：晚班跨天（10:30 → 00:30 次日）属于正常用法，cap 让工时停在 slot 内即可，超出需补报。完全拒绝会让合法情况受影响。

## 同日多班连打工时分配（2026-07-02 修复）

业务规则：**成员同一天有多个排班 slot（如 pm1+pm2 连在一起），打一次卡（最早 in + 最晚 out）也算多班合计**。 
补签退逻辑同理——只在最开始和最后分别打一次，按 slot 边界拆分。

`calculateMemberWorkTime` Step 3 重写后的三档逻辑（在每档前先把 `getMemberScheduledSlots(store, date, name)` 拿到当天排班的 slot 列表）：
- **0 个排班 slot**：回退到原来逻辑——按 `slotByInTime` 推断 + cap 到单 slot
- **1 个排班 slot**：cap 在该 slot 的标准时长（防止溢出 + 避免重复 cap）
- **多个排班 slot**：对每个排班 slot，判定 `isPairCoveringSlot(inMin, outMin, slotStart, slotEnd, 15)`，覆盖则计该 slot 完整时长（不在合并组时再按 diffMinutes cap）

`SLOT_STANDARD_WINDOWS`（`server.js:1238-1243`）定义每个 slot 的标准时段边界：
```js
am1: { startMin:  480, endMin:  600 },  // 8:00-10:00
am2: { startMin:  600, endMin:  720 },  // 10:00-12:00
pm1: { startMin:  870, endMin:  960 },  // 14:30-16:00
pm2: { startMin:  960, endMin: 1050 },  // 16:00-17:30
```

**判定覆盖**：in 在 slotEnd+15min 之前 AND out 在 slotStart-15min 之后（buffer=15 与 slotByInTime 对齐）。**buffer 不要乱改**——改 buffer 会同时影响 slot 边界匹配的严苛度。

**触发案例**：
- 张新源 6/2 (pm1+pm2 一对 in/out：15:11-17:30) → 1.5 + 1.5 = 3h（之前错误显示 1.5h）

**修改时注意**：
- 新增的 `SLOT_STANDARD_WINDOWS` 名字不要跟 `SLOT_WINDOWS`（±15min 签到窗口）混了
- `isPairCoveringSlot` 是核心辅助函数，改覆盖逻辑时优先改它
- 复用了老的 cap 逻辑——单 slot 还是 cap，多 slot 不 cap（因为只要覆盖就意味着参会完整）

## 每周例会（2026-07-02 上线）

业务规则：**每周例会按"本月第 x 周例会"组织，时长由管理员单独设定（可以 0.5h 或 1h 等）；成员月度申报时一次性勾选参会情况，不参会不扣**。

数据模型：`store.meetings` 按月键存储 `{ '2026-07': { weeks: [{ week, date, hours }] } }`。hours=0 表示本次例会无工时但仍然显示在勾选列表（让成员知道自己有这次例会选项）。

**API**：
- `GET /api/admin/meetings?year=&month=` — 管理员读本月例会定义
- `POST /api/admin/meetings` body `{ year, month, weeks: [{week, date, hours}] }` — 替换式保存
- `GET /api/meetings?year=&month=&name=` — 成员读本月例会 + 自己已勾选状态

**工时叠加**：`calculateMemberWorkTime` 在计算完打卡+补报工时后，从 `store.workTimeClaim.submissions[name].meetingsAttended`（`{ week: bool }`）读参会勾选，按本月 list 遍历：参会 → 累加该例会的 hours；不参会 → 0。最终 totalHours = 打卡+补报 + ∑参会例会 hours。

**前端**：
- 管理员侧栏新增"例会设置"子菜单 → `adminMeetingsView` 容器 + `loadAdminMeetings(deltaMonth)` 函数（可前后翻月，表格编辑 + 保存）
- 成员"工时申报"页表单新增"📅 本月例会参会确认"区块（grid 卡片勾选 + 实时汇总参会工时）
- 管理员"查看明细" modal（`showAdminMemberDetail`）新增紫色"📅 本月例会参会"区块，显示每次例会的参会状态 chip

**修改时注意**：
- `meetingsAttended` 在 `calculateMemberWorkTime` 里读一次、在返回 `meetings` 列表里读一次——共享 `meetingsAttendedForTotal` 别重新读两次
- POST 清洗时只接受本月例会列表里出现过的 week（防前端塞无效 week）

## 管理员查看成员明细（排查统计异常）

管理员端 `loadAdminWorktime` 表格新增"🔍 查看明细"按钮，每行一个，点击调 `showAdminMemberDetail(name)` 打开 modal，显示该成员当月每日详情（打卡时段 + 补报内容 + 状态 + 工时）。便于排查"工时偏高"等问题。

前端无新接口，复用 `/api/worktime-claim/my-data?name=xxx`（已包含 daily/monthSummary）。modal 在 `index.html` 的 `#adminMemberDetailModal`。

## 时间字段规范（2026-07-02 避免少加 8h）

**展示给用户看的时间字段一定要存 Beijing 本地时间字符串**，不要用 `new Date().toISOString()`（那是 UTC，会少 8 小时）。

后端：
- **存** 用 `getBeijingDateTimeString(date)`（`server.js:509`），返回 `"YYYY-MM-DD HH:MM:SS"`
- **读时** 用 `getBeijingDateString()`（"YYYY-MM-DD"）和 `getBeijingTimeHHMM()`（"HH:MM"）
- 不要再用 `.toISOString()` 做持久化展示字段

前端：
- **展示** 用户可见的时间字段统一调 `formatSubmittedAt(t)`（`index.html:3794`）：自动识别 Beijing 字符串直接截取，识别 UTC ISO 则 +8h 转 Beijing 后再展示
- 新代码直接拿后端 Beijing 字符串用，无须前端再转

**改动时注意**：
- 旧数据用了 UTC ISO，前端 `formatSubmittedAt` 已兼容
- 不要把现有 UTC ISO 字段再覆盖新逻辑（白名单内的字段才走 getBeijingDateTimeString）—— 目前已修：`workTimeClaim.submissions[name].submittedAt` 和补签退 `reviewedAt`（前端 helper 兼容）
- 现在存的是 Beijing 字符串（无 `T`/`Z`），存进去就别再覆回 `.toISOString()`

**前端 `timeStrToMinutes` 也走 Beijing**（`index.html:3831`）：原来的 regex 优先匹配，把 ISO 串里的 UTC "08:58" 当成小时分钟返回，差 8h。ISO 串必须先 parse UTC Date +8h 再取小时分钟。该函数被 19 处调用，包括 `loadAdminCheckins` 的工时配对、`loadCheckinStatus` 的今日签退判定——一处修，全局生效。

## v5.0 邮件模块（2026-07-02 上线）

业务规则：**邮件作为系统通知的统一通道**，密码重置 / 排班开启 / 申报开启 / 月度总结 4 个自动触发点都自动发邮件；月度总结邮件含荣誉称号列表。管理员可在「邮件配置」页测试连通 + 查看发送日志。

**SMTP 配置**：163 邮箱 SMTP（`smtp.163.com:465` SSL），授权码写在 `server.js` 顶部常量（`SMTP_PASS`），优先读环境变量 `SMTP_PASS/SMTP_USER/SMTP_HOST/SMTP_PORT/SMTP_SECURE/SMTP_FROM_NAME`，默认值是 dev 本地配置。

**触发场景**：
| 场景 | API | 触发时机 |
|---|---|---|
| 修改密码 | `/api/admin/reset-password` | 管理员重置后发 |
| 排班开启 | `/api/admin/schedule-confirm` | 归档时发全员 |
| 申报开启 | `/api/admin/worktime-claim/toggle` | isOpen=true 时发全员 |
| 月度总结 | `/api/admin/email/monthly-summary` | 管理员手动触发（`name='all'` 一键全发）|

**数据模型**：
- `store.memberEmails: { name: email }`（所有 21 位成员已 seed，参考 `backend/data/store.json`）
- `store.memberProfiles: { name: { bankAccount, department, studentId, dorm, phone } }`（独立维护的成员个人信息）
- `store.emailLogs: [{ at, to, subject, status, error?, messageId? }]`（最近 200 条滚动）

**前后端 API**：
- `GET /api/member/email?name=xx` / `PUT /api/member/email { name, email }` — 邮箱读写（成员改自己 / 管理员代改）
- `GET /api/member/profile?name=xx` / `PUT /api/member/profile { name, profile }` — 个人信息读写
- `GET /api/member/achievements?name=xx` — 荣誉墙数据
- `GET /api/admin/email/members` — 所有成员邮箱映射
- `GET /api/admin/email/logs` — 最近 100 条发送日志
- `POST /api/admin/email/test { to }` — 测试邮件发送
- `POST /api/admin/email/monthly-summary { year, month, name? }` — 月度总结（名称或 'all'）

**前端**：
- 成员侧栏新增「📋 我的信息」子页面（loadMyProfile + saveMyProfile）— **新成员首次必须完善**银行账号 / 学号 / 联系电话 / 邮箱，缺项时顶部黄色 banner 提醒
- 成员侧栏新增「🏅 我的荣誉」子页面（loadMyAchievements）— 按月聚合所有获得的荣誉
- 成员工时申报页：`个人信息确认` 区块标注"已从『我的信息』自动填入"，缺项时顶部补 banner
- 管理员侧栏新增「📧 邮件配置」子页面 — SMTP 配置展示 + 测试按钮 + 成员邮箱表（每行可编辑）+ 日志
- 管理员工时申报管理：新增顶部紫色「📧 月度总结邮件」区块（一键全发），每行也有单发按钮

**业务规则：成员首次使用**
- 进入系统后第一步引导去「📋 我的信息」填完所有必填项（银行账号 / 学号 / 联系电话 / 邮箱）
- 缺任何一项时工时申报页顶部会显示 banner 提醒
- 保存后工时申报自动填入，无需月度手填

**修改时注意**：
- 授权码默认写在 server.js 顶部常量里，仅本地开发用；生产部署请改用环境变量
- SMTP_PASS 默认值是调试用，上线前一定要换成环境变量
- 所有 sendEmail 调用都用 fire-and-forget `.catch()`，不阻塞 HTTP 响应
- 月度总结邮件模板有完整 HTML + 纯文本回退版本

## 荣誉称号算法（v5.0，8 个）

`computeMemberMonthlyAchievements(store, name, year, month)` 计算一个成员在某月获得的称号列表（**可叠加**）：

| ID | 显示 | 判定 |
|---|---|---|
| `full_attend` | 🏆 本月全勤达人 | 当月所有排班都完成（≥3 天） |
| `meeting_full` | 🌟 例会全勤 | 本月所有例会都参会 |
| `learner` | 📚 学习标兵 | 本月例会参会 ≥ 1.5h |
| `late_shift` | 🌙 深夜守护者 | 本月完成 ≥ 2 个 pm2 班次 |
| `early_bird` | 🐦 早起鸟 | 本月完成 ≥ 1 个 am1/am2 班次 |
| `hard_worker` | 💪 勤奋之星 | 本月有 ≥ 1 天工时 ≥ 3h |
| `milestone_100/200/500/1000` | 🥇 累计X小时 | 跨月总工时达到里程碑 |
| `double_perfect` | 🌈 双满贯 | 当月既全勤又例会全勤 |

**累计工时来源**：当前仅累加 `workTimeClaim.submissions[name].totalHours` + `overtimes[name].hours`，没有打卡历史的累加（v2 待做）

## 调试快捷方式

- 后端改完需要重启 server（`node server.js`，端口 3000）。前端 SPA 无需重启，浏览器刷新即可
- 本地种子数据脚本参考对话历史（不要把测试脚本留在仓库里）
- Playwright MCP 可用：`mavis mcp call playwright browser_navigate` 等；工具调用用 `--file` 传 JSON 参数

## 工时名单 xlsx 导出（v7.1，2026-11-09）

管理员端「工时申报管理」页新增「工时名单导出」区块，导出**一个 xlsx 名单**（不是每人一个文件）。

**API**：`GET /api/admin/worktime-claim/export-roster`
- 走全局 `/api/admin/` 中间件鉴权（`adminToken` 走 header 或 query）
- 返回 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
- `Content-Disposition` 同时给 ASCII fallback 和 `filename*=UTF-8''` 中文名（`2026年6月_助理工时考勤名单.xlsx`）

**模板文件**：`backend/templates/roster-template.xlsx`
- 用 `exceljs` **读模板**再填数据 → 表头、列宽（A=20 / C=40 / E=10 / F=22.625）、行高全部自动继承
- 模板第 2 行是示例行（红色字体 = 待填写占位），导出时覆盖成数据
- **模板文件要进 git**（`.gitignore` 没排除 `backend/templates/`）

**导出规则**（2026-11-09 用户确认）：
- 岗位类型固定 `固定岗`、岗位名称固定 `学工部103学生助理`（`server.js` 顶部 `ROSTER_POST_TYPE` / `ROSTER_POST_NAME` 常量）
- 导出**全部成员**；已提交的填 `totalHours`，**未提交的工时留空**（`null`）
- 学号来源：`store.memberProfiles[name].studentId`，回退到 `submissions[name].studentId`

**样式坑**：
- 学号列必须 `numFmt='@'`（文本），否则 12 位学号被 Excel 当数字变形
- 申报工时列必须 `numFmt='General'`（数字）—— 不能跟学号一样用 `'@'`，否则对方无法 SUM
- **不要**逐列复制模板第 2 行的样式：exceljs 会把宋体 10.5 截成 10.0，且 D 列字体跟其他列不一致。数据行统一写 `等线 11 + 居中 + 黑色`（模板的"预设数据行格式"）
- exceljs 读模板时 D 列 `General` 会被读成 `'@'`，写回时列宽不受影响（已验证 A/C/E/F 宽度与模板完全一致）


## 小程序端四宫格 + 班次评价系统（v7.3，2026-11-27）

打卡页四宫格：**本月值班 / 总工时 / 预计薪酬 / 班次评价**（1–5 星，评价「这一班有多忙」）。

> v7.2 曾做过「明日天气」，已按用户要求**整体移除**：后端 `/api/weather`、小程序 `getWeather()` 与 `WEATHER_KEY` 缓存、`warmupService()` 里的自动抓取全部删掉。

### 后端新增 3 个接口

**`POST /api/member/rate-shift`** — 提交 / 更新评价
- body：`{ name, date, day, slotId, stars, comment }`
- 校验：`stars` 为 1–5 整数；`dateToWeekday(date) === day`；成员**确实值过该班次**
  （`wasMemberOnSlot()`：查当前 `schedule` 的生效名单 + `confirmedPeriods` 历史归档，两者都查才能覆盖往期班次）
- 同一成员对同一「日期+周几+时段」只有一条记录，重复提交 = 更新
- 返回 `{ ok, msg, rating, slotAvg, slotCount }`

**`GET /api/member/my-ratings?name=xxx`** → `{ ok, ratings, slotAverages }`
- `slotAverages` 是 `周几|slotId` → `{ day, slotId, count, sum, avg }` 的聚合表

**`GET /api/admin/shift-ratings`**（需管理员 token）→ `{ ok, ratings, slots }`
- `slots` = 5 天 × 4 时段全矩阵，每项 `{ day, slotId, label, avg, count }`，未评价的 `avg = null`
- `ratings` 每条带 `slotLabel`（时段名称）

### 数据模型与聚合口径

- `store.shiftRatings = [{ id, name, date, day, slotId, stars, comment, createdAt, updatedAt }]`
- 聚合按 **`day + slotId`**（不按日期）汇总平均星级 —— 用途是「下一次选班时看某个时段忙不忙」，不是评价某一次具体值班
- `GET /api/member/week-schedule` 的每个 slot 新增 `avgRating`（数字）与 `avgRatingCount`

### 小程序端改动

**`utils/api.js`**
- 新增 `rateShift(payload)` / `getMyRatings(name)`
- 删除 `getWeather()`、`WEATHER_KEY` 缓存、`warmupService()` 里的自动抓天气

**`pages/index/index.js`**
- `loadRating()` 并行调 `/member/today-status` + `/member/my-ratings` + `/member/week-schedule`
- 评价对象优先级：**今天的第一班** → 本周最近的**未评价**班次 → 本周最近的班次 → 最近一条历史评价
- `pickStar()` 点星即时提交（乐观更新 UI，失败回滚提示）
- `loadToday()` 不再保留 `scheduleNotice` 字段（两个提示框都已删）

**`pages/index/index.wxml` / `.wxss`**
- 第四格 = 「班次评价」：5 颗可点星 + 我的星级 + 该时段平均分与评价人数
- 删除今日班次下的提示框、删除页面底部「提示」卡片

**`pages/shifts/shifts.*`**
- 时段行右侧显示 `4.2★` 徽章（选班参考）

### v7.5 追加：标签改「班次评价（忙碌程度）」+「重评」按钮

- 后端新增 `POST /api/member/rate-shift/delete`：body `{ name, date, day, slotId }`，删除自己那条评价，返回 `{ ok, removed, slotAvg, slotCount }`
  - 记录不存在时返回 `removed: false`，不报错
- 小程序 `utils/api.js` 新增 `deleteShiftRating(payload)`
- 小程序 `pages/index/index.js` 新增 `reRate()`：调用删除接口 → `myStars` 归零、`slotAvg/slotCount` 用返回值刷新
- 小程序 `pages/index/index.wxml`：
  - 第四格标签改为 **班次评价（忙碌程度）**
  - 标题行右侧加「重评」按钮，**仅在已有评价时显示**（`wx:if="{{ratingTarget && myStars}}"`），点击即清除并可重新打分
- 小程序 `pages/index/index.wxss`：新增 `.stat-rate-head`（标题行 flex）、`.rate-reset`（紫色胶囊小按钮）
- 注意：**点星星是「即时提交/更新」**，所以改分只需直接点别的星；「重评」按钮的作用是**撤销这条评价**，让平均分重新计算

### 网页端改动

**`backend/public/index.html`**
- 「本月值班情况」页（`adminMonthlyView`）新增「班次评价（忙碌程度）」板块：
  - 上半部分卡片：各时段平均星级 + 评价人数
  - 下半部分表格：日期 / 星期 / 时段 / 成员 / 星级 / 备注
- 数据源 `GET /api/admin/shift-ratings`，随 `loadAdminMonthly()` 自动加载（管理员 token 由全局 fetch 包装器自动带 `X-Admin-Token`）

### 踩坑

- `aggregateSlotRatings()` 里 `Object.keys(map).forEach(k => ...)` 回调参数是 `k`，写成 `map[key]` 会抛 `ReferenceError: key is not defined`（只在有评价记录时才触发）

## 网页端打卡维护窗口（v7.4，2026-11-27 ~ 2026-12-04）

网页端**签到 / 签退**暂时停用一周，引导成员改用微信小程序打卡；**12 月 4 日自动恢复**，不需要再改代码。

### 后端 `backend/server.js`

- 新增常量与判断：
  - `WEB_CHECKIN_MAINTENANCE = { start: '2026-11-27', end: '2026-12-04', notice: '网页端打卡维护中（12 月 4 日恢复），请前往微信小程序打卡' }`
  - `isWebCheckinMaintenance()`：按**北京时间日期**判断，`today >= start && today < end`
  - `isWebClientRequest(req)`：body 里 `source === 'web'` / `client === 'web'`，或 header `X-Client: web`
- `POST /api/checkin` 与 `POST /api/checkout` 开头拦截：维护期内且判定为网页端 → 返回 `{ ok:false, maintenance:true, msg: notice }`
- 新增**公开**接口 `GET /api/web-maintenance` → `{ ok, maintenance, start, end, notice, qr: '/wechat-mini-qr.png' }`
- **小程序端不受影响**：小程序不传 `source`，走不到拦截
- 网页端的「申请补签退」「工作补报」**不拦**，仍然照常提交

### 前端 `backend/public/index.html`

- 「值班打卡」页顶部新增维护提示卡片 `#webCheckinMaintenance`（默认 `display:none`）
- 新增 `loadWebMaintenance()`：切到值班打卡页时调用；命中维护期则显示卡片（含小程序二维码），并隐藏 `btnCheckin` / `btnCheckout` / `btnRevokeOut`
- `sendCheckin()` / `sendCheckout()` 请求体加 `source: 'web'` —— 后端兜底拦截，防止绕过 UI 直接调接口
- 二维码图片放在 `backend/public/wechat-mini-qr.png`（`express.static` 直接暴露，无需额外路由）

### 恢复 / 调整方式

- 到 **2026-12-04** 自动恢复：`isWebCheckinMaintenance()` 返回 false，前端下次进页面时卡片自动隐藏、按钮自动回来
- 想提前恢复或延长：只改 `WEB_CHECKIN_MAINTENANCE.start` / `.end` 两个日期即可，前后端不用动

## 小程序端补签退 + 工作补报（v7.6，2026-11-28）

网页端维护期内关停了「签到/签退、申请补签退、工作补报」，成员统一改在小程序办理。

### 后端 `backend/server.js`

- `WEB_CHECKIN_MAINTENANCE.features = { checkin: true, suppCheckout: true, overtime: true }`（逐功能开关）
- 新增 `isWebFeatureBlocked(req, feature)`：维护期内 + 网页端来源 + 该功能开启 → 返回 `{ ok:false, maintenance:true, msg }`
- `POST /api/supp-checkout`、`POST /api/overtime` 加维护期拦截；**小程序不传 `source`，不受影响**
- `GET /api/web-maintenance` 额外返回 `features`

### 网页端 `backend/public/index.html`

- `submitOvertime()` / `submitSuppCheckout()` 请求体加 `source: 'web'`
- 维护期隐藏：`btnCheckin` / `btnCheckout` / `btnRevokeOut` / `btnSuppCheckout` / `webOvertimeCard`
- 维护提示卡片文案补充：签到/签退、申请补签退、工作补报均已停用，请去小程序

### 小程序 `miniprogram-member/pages/index/`

- 签到/签退按钮下方新增「补签退」「工作补报」两个次要按钮 + 弹层表单（`.modal-mask` / `.modal-box`）
- **补签退规则完全沿用网页端**：签到日期（picker，默认今天）+ 补签退时间（picker，默认 17:30）+ 备注说明 → `POST /api/supp-checkout`
  - 同一天已有 pending 申请会被后端拒绝：「该日期已有待审核的补签退申请」
- **工作补报规则沿用网页端**：日期 + 时长（>0 且 ≤24 小时）+ 工作内容 → `POST /api/overtime`
- `utils/api.js` 新增 `suppCheckout()` / `reportOvertime()`
- 两者提交后都进管理员端审核队列（补签退审核 / 工作补报审核）

## 班次评价改用 emoji 表达忙碌程度（v7.7，2026-11-28）

星级（★）换成五档 emoji，**后端数据模型不变**（`stars` 仍是 1–5 整数，聚合口径不变，历史数据直接以 emoji 呈现）。

| 等级 | emoji | 文案 |
| --- | --- | --- |
| 1 | 😌 | 轻松 |
| 2 | 😊 | 比较轻松 |
| 3 | 😐 | 一般 |
| 4 | 😫 | 有点忙 |
| 5 | 🤯 | 忙到飞起 |

- 小程序 `pages/index/index.js`：`BUSY_LEVELS` 常量 + `busyLevel(v)`；data 增加 `myEmoji` / `myLabel` / `avgEmoji` / `busyLevels`
- 小程序 `pages/index/index.wxml`：星星行改成 emoji 行（**选中项不透明 + 放大，其余 0.32 透明**）；大号数字改成 emoji + 文案
- 小程序 `pages/shifts/shifts.js`：`BUSY_EMOJI` + `avgEmojiOf(v)`；时段徽章显示 `😫 3.6`；页面顶部加图例行
- 网页端 `backend/public/index.html`：`BUSY_EMOJI` / `BUSY_TEXT` / `busyLevelOf()` / `ratingEmojiHtml()`；管理员「班次评价」卡片与明细表改为 emoji + 文案；表头「星级」→「忙碌程度」
- 平均分 → emoji 的取整规则：`Math.round(avg)`（3.2 → 😐，3.6 → 😫）

## 小程序整体视觉重构（v7.8，2026-11-28）

目标：**正式**（层级清晰、配色克制、组件统一）+ **可爱**（emoji、圆角、柔和装饰）。

### 设计规范（`app.wxss` 统一维护，各页只写页面级样式）

- 底色 `#f2f4f7`，卡片白底 + `20rpx` 圆角 + `0 8rpx 24rpx rgba(15,23,42,.05)` 阴影
- 主色深酒红 `#8B1A1A`，辅色金 `#C4A35A`
- `.hero-card`：深酒红渐变头部（打卡页 / 换代班页 / 我的页统一），右侧金色装饰圆 `.hero-dot`
- `.card-head` + `.card-title` + `.card-bar`：卡片标题左侧渐变竖条（正式感的关键）
- `.card-meta` / `.card-desc`：右侧次要信息与说明文字
- 按钮三档：`.btn-main`（酒红渐变，主操作）、`.btn-second`（深灰渐变，次操作）、`.btn-ghost`（描边浅底，次要入口）

### 打卡页 `pages/index/`

- **四宫格只放只读数据**：本月值班 / 总工时 / 预计薪酬 / 我的评价（第四格显示 emoji + 文案）
- **评价交互独立成卡片**：5 个 emoji 按钮（带文字标签，选中项高亮 + 描边）、当前档位说明、平均分、重评按钮
- 今日班次改成「时间 / 内容 / 状态」三段式行
- 打卡区独立成卡片：上班签到 / 下班签退 两个主按钮 + 补签退 / 工作补报 两个描边次要按钮

### 班次页 `pages/shifts/`（本次改动最大）

- **周概览卡**：深酒红渐变，三个指标（全部班次 / 我的班次 / 平均忙碌度 emoji）+ 忙碌度图例
- **时间轴布局**：左侧固定日期列（周几 + 日期 + 今天标签），右侧时段块列表
- 时段块：时间 + 成员 + 右侧忙碌度徽章；徽章按 1–5 档配色（`.busy-1` 绿 → `.busy-5` 红）
- 我的班次改成 chip 卡片流
- `shifts.js` 新增 `stats`（totalSlots / myCount / avgAll / avgEmoji / busyClass）与 `busyClassOf()`

### 换代班页 / 我的页 / 登录页

- 统一 hero 头部与 `.card-title` 竖条标题；申请条目改成带边框的浅底卡片
- 登录页品牌标改成圆角方形渐变徽标，登录按钮改主色渐变

### 踩坑

NaN
- WXML 里 `wx:for` 嵌套要用 `wx:for-item` 区分变量名（如 `day` / `slot`），否则内层会覆盖外层 `item`

## 小猪形象系统 + 统计卡合并 + 签到庆祝动画（v7.9，2026-11-28）

### 1. 小猪形象（替代 emoji）

- 全部小猪用 **Pillow 代码绘制**，不是 AI 生成 —— 保证 7 张图风格完全统一；生成脚本已入库：
  `miniprogram-member/assets/pig/generate_pigs.py`（`python generate_pigs.py` 可重新生成）
- 素材：`miniprogram-member/assets/pig/`
  - `busy-1.png` 轻松 / `busy-2.png` 比较轻松 / `busy-3.png` 一般 / `busy-4.png` 有点忙 / `busy-5.png` 忙到飞起
  - `cheer-thanks.png` 辛苦啦（擦汗 + 爱心）/ `cheer-go.png` 加油（举拳 + 星光）
- 同一套 PNG 同时复制到 `backend/public/pig/`，**网页端管理员评价区也用同一批小猪**，两端视觉统一
- 风格参照「学工办」那套**手绘小猪**：团子身体（squircle）+ 小尖耳 + 竖线眼睛 + 墨绿描边 + 腮红 + 小脚，全部彩色（粉身体 / 淡彩底牌）
- 画法要点：4 倍超采样后 LANCZOS 缩到 160×160；
  - 轮廓用 `ink_path()` 画成**一条连续笔触**（`joint='curve'` + 端点圆头 + 每点 ±0.25 抖动），不要逐段画，否则描边像毛刷
  - 身体用 `squircle()`（power=2.5 的圆角方形）近似参考图的「团子」，wobble 只留 0.012
  - **耳朵必须画在身体之后**（`draw_ears()` 在 `ink_path(body)` 之后调用），否则耳朵被身体盖住只剩两个尖尖，看起来像触角；耳形用「底宽顶尖」三角 + 内耳阴影，深粉填充
  - 腿脚用粗短墨线 + 弧形小脚掌，不要细长像蜘蛛腿；手/拳要补一条连接身体的小胳膊，否则像漂浮的球
  - 鼻子画**墨色椭圆 + 偏移的粉色小椭圆**，描边厚薄自然不均
  - 汗滴 / 音符 / 爱心 / 星星等道具必须放在**身体轮廓之外**，否则像长在脸上
  - 表情靠「眼型 + 嘴型 + 道具」区分：闭眼弧 / 上弯弧 / 竖线 / X 眼 × 微笑 / 抿嘴 / 张嘴

### 2. 打卡页布局调整

- 去掉四宫格里的「班次评价」小格，**总工时与预计薪酬合并成一张卡**（「工时与薪酬」，中间竖线分隔）→ 概览区变成 2 张大卡
- 评价卡片改用**小猪图选择器**（5 张小猪，未选中半透明、选中放大 + 橙色描边）
- 班次页时段徽章同样换成小猪图（34rpx），周概览的「平均忙碌度」也换成小猪图

### 3. 签到 / 签退成功庆祝动画

- `index.js` 新增 `showCelebrate(type)`：
  - 签到成功 → `cheer-go.png` + 「加油！」
  - 签退成功 → `cheer-thanks.png` + 「辛苦啦！」
- 彩带：JS 生成 20 片随机色片（位置/颜色/延迟/时长随机），WXSS 用 `@keyframes cfFall` 下落 + 旋转
- 中央小猪用 `@keyframes popIn` 弹入（scale 0.5 → 1.08 → 1）
- 2.6 秒后自动关闭（`_celebrateTimer`）

### 踩坑

- **写多行 JS 片段时每行末尾的逗号要自己带**，用脚本拼字符串很容易漏，漏了会直接语法错误
- WXML 里 `<image></image>` 建议写成自闭合 `<image />`，避免解析歧义
- 往小程序里放图片后，记得同步一份到 `backend/public/`，网页端才能用同一套图

### 部署注意

- **Render 的 rootDir 是 `backend`**（不是仓库根）—— 所以 `exceljs` 只加在 `backend/package.json` 就够，root 的 package.json 没动
- 本地跑 `node backend/server.js` 时依赖从 `backend/node_modules` 解析；**新 clone 后要先 `cd backend && npm install`**
- 小程序端改完要在微信开发者工具里重新上传/预览

## 小猪 logo（v8.7，2026-12-01）

### 1. 素材

- 新增 `logo/` 目录（仓库根），含 `logo-mp-240.png`（微信小程序头像）、`logo-web-512.png`、`logo-web-192.png`、
  `favicon-32.png`、`favicon-64.png`，以及生成脚本 `logo/generate_logo.py`
- 设计沿用最终版手绘小猪：团子脸（`squircle` power=3）+ 小尖耳（内耳阴影）+ 竖线眼 + 墨色猪鼻（粉色鼻芯）+
  腮红 + 白色高光 + 粗墨绿描边，外面深红渐变圆底 + 白环（配色与导航栏 `#8B1A1A` 一致）
- 脚本自包含（复用 pig 脚本同款 `ink_path` / `squircle` 画法），`python generate_logo.py` 可复现全部尺寸

### 2. 网页端已应用的部分

- `backend/public/favicon-32.png` / `favicon-64.png` → 浏览器标签页图标
- `index.html` 的 `<head>` 里加了两行 `<link rel="icon" type="image/png">`（32 / 64）
- **还没做**（用户说"先应用到浏览器标签"）：iOS 主屏图标 `apple-touch-icon`、网页侧边栏顶部 logo（现为 `lingnan-logo.png` 院徽）替换
- 小程序端头像由用户自己在微信后台上传（用 `logo/logo-mp-240.png`）

### 踩坑

- `index.html` 全文是 **CRLF**，用脚本插入内容后要记得把新插入的 `\n` 换成 `\r\n`，否则会留下混合行尾

## 工时申报提交前校验个人信息（v8.6，2026-12-01）

### 1. 后端 `POST /api/worktime-claim/submit` 加了必填校验

- 必填项：**银行账号 / 学号 / 联系电话**（教务与财务打款要用）
- 缺任意一项 → 返回 `{ ok:false, needProfile:true, missing:[...], msg:'请先完善个人信息（…）' }`
- 取值优先级改成：**本次请求 > `store.memberProfiles[name]` > 上一次 submission**
  - 小程序端只传 `meetingsAttended`，个人信息会自动从「我的信息」里回填进申报记录
  - 之前小程序提交出来的 submission 里 bankAccount 等是空的（管理员导出考勤表会没数据）

### 2. 小程序端

- `pages/overtime/overtime` 加载时多拉一个 `GET /api/member/profile`，算出缺哪几项
  - 缺 → 顶部显示红色提示卡「请先完善个人信息 / 还缺：银行账号、学号、联系电话」+「去「我的」完善」按钮
  - 「确认本月总工时」按钮置灰；即便点到了，`submitClaim()` 里也会弹 `wx.showModal` 引导跳「我的」
- 后端返回 `needProfile` 时同样弹窗引导
- 「确认例会」这一步**不要求**个人信息（例会确认只算工时，与打款信息无关）
- `pages/profile`：基础信息卡加说明「银行账号 / 学号 / 联系电话为必填」，保存后 toast 提示还缺什么 / 已完善可回申报页提交

### 3. 跳转方式

- 申报页 → 「我的」是 tabBar 页，用 `wx.switchTab`
- 从「我的」切回「申报」时，`onShow` 会重新拉数据，提示卡自动消失、按钮自动恢复可点

### 踩坑

- `store.memberProfiles` 与 `workTimeClaim.submissions` 是两份数据，提交时要合并，否则只在一处填了信息另一处还是空的
- `GET /api/member/profile` 本身已经会从旧 submission 回填（兼容历史），但反过来不会 —— 所以提交时必须主动回填

## 工时申报两步确认 + 网页端小程序引导（v8.5，2026-12-01）

### 1. 为什么拆成两步

- 原流程：勾选例会 → 一键提交 → 总工时才变。用户反馈「勾选之后总工时不变，很奇怪」
- 现在：**第 1 步先单独确认例会**（工时立刻重算并显示）→ **第 2 步再整体确认总工时**
- 后端用两个时间戳区分：`meetingsSubmittedAt`（例会已确认）/ `submittedAt`（总工时已整体确认）

### 2. 后端新增 `POST /api/worktime-claim/meetings`

- body：`{ name, meetingsAttended }`
- 行为：按 `store.meetings[年月].weeks` 校验 week → 保存 `meetingsAttended` + `meetingsSubmittedAt` →
  **重算** `calculateMemberWorkTime`（此时总工时含例会工时）→ 更新 `totalHours/totalPay/workDays` → 返回 `workData`
- **不写 `submittedAt`**（表示总工时还没整体确认）
- 其它字段（银行卡/学号/宿舍/电话）用 `Object.assign({}, prev, {...})` 保留
- `POST /api/worktime-claim/submit`（整体确认）现在也会保留 `prev.meetingsSubmittedAt`

### 3. 小程序端（`pages/overtime/overtime`）

- 顶部新增**流程状态条**（`.ot-step`）：
  - 橙「第 1 步：先确认例会参与」→ 蓝「第 2 步：核对并确认总工时」→ 绿「本月工时申报已确认」
- 例会卡底部按钮「确认例会参与」→ 调 `/worktime-claim/meetings` → 刷新后总工时立刻变化
- 本月工时卡底部按钮「确认本月总工时」→ 调 `/worktime-claim/submit`
  - **例会未确认时按钮置灰**，且 `submitClaim()` 里也会拦一道（`请先确认例会参与，再确认总工时`）
- 「已提交」判断从 `!!submission` 改成 `!!(submission && submission.submittedAt)`

### 4. 网页端

- 工时申报页顶部新增**小程序引导卡**（浅粉底 + 左侧深红竖条 + 右侧 `wechat-mini-qr.png` 小程序码）
  - 未开放申报的分支也显示引导卡
- 侧边栏「工时申报」后面加了「小程序更方便」小字
- 例会区块底部加「确认例会参与」按钮 → `confirmWorkTimeMeetings()` → 调同一个新接口
- 打卡页原本就有小程序引导（维护卡片），没重复加

### 踩坑

- `calculateMemberWorkTime` 是从 `store.workTimeClaim.submissions[name].meetingsAttended` 读例会勾选的，
  所以**必须先写入勾选再重算**，否则算出来还是旧的
- 小程序端 `setData` 不能用对象展开（ES2018），`Object.assign` 也要拆字段

## 工时申报页（v8.4，2026-12-01，**按网页端 worktime-claim 流程重做**）

> v8.3 这版做成了「补报记录列表」，方向错了：用户要的是**工时汇总 + 每日明细 + 例会勾选**，而不是补报流水。
> 补报/补签退只是其中「待处理」提醒的一部分。下面是 v8.4 的最终形态。

### 1. 页面结构（`pages/overtime/overtime`，tabBar 第 5 项「申报」）

- **本月工时卡**：总工时 + 预计薪酬（两个大数）+ 值班天数 / 打卡班次 / 补报小时 / 例会工时（四个小数）
  - 薪酬口径 25 元/小时（和后端 `calculateMemberWorkTime` 一致）
- **值班明细卡**：哪几天值了班、每班几点到几点、当天合计多少工时
  - 每行 = 日期块 + 打卡时段（`10:03-11:59、16:02-17:51`）+ 标签（补报 / 含补签退 / 补报待处理）+ 当天工时 + 状态
  - 状态直接用后端 `daily[].status`：`completed` 已打卡 / `incomplete` 未签退 / `overtime` 补报 / `overtime-pending` 补报待审 / `absent` 缺勤
- **例会参与卡**：勾选本月实际参加的例会（按管理员设定时长计入工时）+「提交本月工时申报」按钮
- **待处理卡**：还没审核通过的**补报**和**补签退**列表 + 「提交工作补报」按钮（补报申请入口放在这里）

### 2. 用的后端接口（大部分本来就有）

- `GET /api/worktime-claim/status` → `{ workTimeClaim: { year, month, isOpen } }`
  - **月份以这里为准**，不要用「当前月」：线上当前申报期是 2026 年 11 月
- `GET /api/worktime-claim/my-data?name=` → `{ isOpen, year, month, workData, submission }`
  - `workData.daily[]` = `{ date, weekday, isToday, scheduled[], checkinSlots[{in,out,supp}], approvedOvertimes[], pendingOvertimes[], totalHours, status }`
  - `workData.meetings[]` = `{ week, date, hours, attended }`
- `GET /api/meetings?year&month&name=` → `{ weeks, attended }`
- `POST /api/worktime-claim/submit` → `{ name, meetingsAttended }`
- `GET /api/overtime?name=` → 我的补报（含 pending/rejected）
- `GET /api/supp-checkouts/mine?name=` → **新增**，我的补签退

### 3. 后端改动（3 处）

1. `POST /api/worktime-claim/submit` 改成**未传的字段保留原值**
   （原来 `bankAccount: bankAccount || ''` 会把小程序没传的银行卡/学号/宿舍/电话清空）
2. `GET /api/worktime-claim/my-data` 在**未开放申报时也返回 `workData`**
   （原来直接 return `isOpen:false`，成员就看不到任何明细了；现在用当前年月算，只是不给 `submission`）
3. 新增 `GET /api/supp-checkouts/mine?name=`（成员查自己的补签退）
   - 注意 `GET /api/supp-checkouts` 仍是**管理员**接口（中间件 401），新路径不受影响

### 4. 已知口径与坑

- **例会勾选只有管理员设了当月例会才生效**：`submit` 里会按 `store.meetings[年月].weeks` 校验 week，没设过的勾选会被丢掉
  - 线上 11 月有 1 次例会（11-22，8 小时），12 月还没设 → 小程序显示「本月暂未设置例会」
- 工时申报**没有审核环节**，提交即生效；只有补报 / 补签退才需要管理员审核
- `calculateMemberWorkTime` 里补报小时和打卡时长是分开算的，明细行的 `totalHours` 才是当天合计

### 5. 旧版遗留（v8.3 的「补报流水」页面已整体重写）

- `utils/api.js` 的 `getOvertimes(name)` 保留着，页面里直接用 `request()` 调

### 3. 打卡页调整

- 打卡页的「工作补报」ghost 按钮 → 改成「工时申报」，`wx.switchTab` 跳到新页
- 打卡页里旧的补报弹层、`otVisible/otDate/otHours/otContent/submittingOt` 状态、`openOtForm/submitOt` 等方法、`reportOvertime` import 全部删掉（避免两处表单维护）
- 「补签退」仍留在打卡页（那是另一回事：补签到时间）

### 踩坑

- 小程序端**不要用对象展开 `...s`**（ES2018，小程序 es6 转换只处理 ES6）
- tabBar 页之间跳转要用 `wx.switchTab`，不能用 `wx.navigateTo`
- 弹层类名（`.modal-mask` 等）是**页面级样式**，新页面要自己复制一份，不能直接继承 index.wxss

## 班次页口径优化 + 打卡页细节（v8.2，2026-11-29）

### 1. 删掉工时数字上方的蓝线

- `index.wxss` 里 `.stat-hours { border-top: 6rpx solid #2563eb; }` 是那条蓝线（工时和薪酬合并成一张卡后它变成压在数字上方）
- 已删除该条 `border-top`，只保留 `.stat-hours` 的蓝色数字；`.stat-pay` 卡片顶部的橙色条保留

### 2. 班次页三个统计口径讲清楚

原来「本周排班 / 全部班次 / 我的班次」含义不清（`我的班次` 用的是 `/api/my-shifts` 的**全学期**条数，数字虚高）。现在：

- 周概览标题「本周排班」→ **「本周班表」**
- `全部班次` → **「本周总班次」**（本周所有时段数）
- `我的班次` → **「我本周值班」**，口径改成 **只算 `week.weekStart ~ week.weekEnd` 区间内**的班次（`week-schedule` 返回 `weekStart`/`weekEnd`）
- 「平均忙碌度」不变

### 3. 底部卡片「我的班次」→「本月班次」

- 原来把整个学期的班次全列出来（线上实测学期 14 个），已改为**只列当前自然月**（`date.slice(0,7) === 当前年月`）
- 卡片标题用 `{{monthLabel}}班次`（如「11 月班次」），副标题说明「下面是 11 月需要你值班的班次」
- chip 显示 `11/09` + `周一 · 10:00-12:00`
- 卡片底部补一行小字「本学期累计 N 个班次」（`termCount`），保留完整信息但不再占主视觉
- `shifts.js` 里 `stats.myCount` 语义从「全学期条数」变成「本周条数」，注意别再混用

### 踩坑

- 小程序端**不要用对象展开 `...s`**（ES2018，小程序 es6 转换只处理 ES6），改成逐字段列出

## 签到 / 签退合并大圆钮（v8.0，2026-11-28）

### 1. 交互

- 打卡页原来的「上班签到 / 下班签退」两个按钮**合并成一个 268rpx 大圆钮**，同一个位置随状态切换
- 状态由后端 `/member/today-status` 的 `shifts[].status` 推出（`index.js` 的 `checkButtonState()`）：
  - `pending`（未签到）→ 粉色圆钮 + 白色粗字「签到」
  - `in_progress`（值班中）→ 绿色圆钮 + 白色粗字「签退」
  - `completed`（已签退）→ 灰色圆钮（按签退样式置灰）
  - `none`（今天无排班）→ 灰色圆钮 + 提示「今天没有排班哦」
- 点击统一走 `onRoundTap()`：按 `checkState` 分别调 `checkin()` / `checkout()`；已完成或无排班只弹 toast
- 圆钮下方有一行小字提示当前状态（`checkHint`），提交中时圆钮上叠加转圈指示

### 2. 素材（猪鼻子 + 白色圆卡通字）

- 新增 `miniprogram-member/assets/pig/btn-sign-in.png` / `btn-sign-out.png`（240×240 透明底），由 `generate_pigs.py` 的 `save_check_buttons()` 生成
- 猪鼻子画法（`draw_snout()`）：两侧腮红（`ellipse_pts` + `BLUSH`）+ 圆角扁鼻头（`squircle` power=2.2）+ 两个墨色鼻孔 + 白色高光，墨线描边，和小猪同一套配色
  - 图标换过三轮：**猪蹄 → 猪脚印 → 猪鼻子**（猪鼻子最好认，用户两次否掉前两个）
- 白色卡通字：`cartoon_text_mask()` 用雅黑 Bold（`msyhbd.ttc`）渲染后 → `MaxFilter(9)` 膨胀加粗 → 轻微高斯模糊二值化把方角磨圆 → 再补一次 `MaxFilter(3)`，得到圆滚滚的泡泡字
- `cartoon_text_image()`：墨色 `MaxFilter(11)` 描边 + 白填充 + 字内顶部柔光高光，整体旋转 ±3°
- ⚠️ 曾经试过「AI 生图 + 抠图」：本机 **图像生成额度不足**（`connector__matrix__generate_image` 返回 402，需充值 purchased credits），
  仓库里没有其他生图 App 可用，所以最终仍走代码绘制

### 2.1 AI 生图可用性

- 生图工具：`mcode-tools connector call connector__matrix__generate_image --args-file <json>`（`requests[]` 数组，非扁平 prompt）
- 抠背景：`connector__matrix__remove_image_background`（需先 `mcode-tools upload_temp_url` 传本地图）
- 若报 402：提示用户充值 purchased credits（免费签到积分不能用于生图），不要反复重试


### 3. 打卡页模块顺序（v8.1）

- 用户要求把「今日排班」和「签到功能」提到最上面，「班次评价」和统计条目往下沉
- 现在 `index.wxml` 的顺序：**顶部 Hero → 今日班次 → 值班打卡（大圆钮 + 补签退/工作补报）→ 班次评价 → 数据概览（本月值班 / 工时与薪酬）**
- 改顺序时整块搬 `<view class="card">` 即可，注意 `stat-grid` 的两个 `stat-cell` 要一起搬

### 踩坑

- **坐标系要统一**：猪鼻子用现成的 `fill_shape` / `ink_path`（内部按 `S()` 放大 4 倍），所以传入的必须是 240 逻辑坐标；
  而卡通字是直接按像素渲染的，要传 `B(70)` 这种已放大的值。混用会导致元素画到画布外（表现为「素材只剩字、没有脚印」）
- **圆化用的高斯模糊半径要小**（`size_px * 0.012`）：半径一大就把字形糊成一坨，阈值化后只剩几块斑
- 行楷字重太细，`MaxFilter` 描边一粗就把笔画填满，字变成一坨黑 → 描边用 11、加粗用膨胀
- `setData` 里不要用对象展开（`...xxx`），小程序端编译可能不支持，改成逐字段赋值
- 小程序 `setData` 的对象不能直接写 `...spread`，`checkButtonState()` 返回值要拆字段再传

## 选班搬入小程序 + 自研底部导航 + 管理员端搬入小程序（v8.8，2026-12-02）

### 0. 一句话架构决策：为什么放弃原生 tabBar

用户要求「底部导航栏随选班/申报开关动态增删」+「管理员端整页切换后仍有导航栏」。
微信原生 `tabBar.list` **硬上限 5 项**，且 `custom: true` 也不放宽（`list` 里第 6 项会被 `switchTab` 拒绝，
开发者工具直接报「tabBar.list 不能超过 5 个」）。而本项目需要：

- 助理端：打卡 / 班次 / **[选班]** / **[申报]** / 换代班 / 我的 → 最多 **6 项**
- 管理员端：统计 / 调休 / 申报设置 / 排班 / 审核 / 我的 → **6 项**

6 > 5 ⇒ 原生 tabBar 走不通。最终方案：**彻底移除 `app.json` 的 `tabBar` 配置**，
改用自研组件 `miniprogram-member/components/nav-bar/`，每个页面 WXML 末尾放 `<nav-bar />`，
点击时用 `wx.reLaunch` 切换（页面栈始终 1 层，行为等价于 tab 切换）。

⚠️ 连带影响（改导航时必须同步）：

- 所有 `wx.switchTab(...)` 全部改成 `wx.reLaunch({ url })`（本轮改了 login / index / overtime 三处）
- `app.json` 的 `pages` 必须注册**全部 13 个页面**，否则 `reLaunch` 会失败
- 每个页面的 `.json` 要加 `"usingComponents": { "nav-bar": "/components/nav-bar/index" }`
- 导航条是 `position: fixed`，组件内额外放了 `.nb-holder`（流内占位 104rpx），
  保证最后一张卡片不被遮挡；**选班页的固定确认条要抬到导航条之上**（`bottom: calc(104rpx + env(safe-area-inset-bottom))`）
- `custom-tab-bar/` 目录已删除（原生 tabBar 移除后它是死代码，留在仓库会被误当成还在用）

### 1. 导航项定义与状态同步

`miniprogram-member/utils/tabbar.js` 是唯一的导航配置源：

- `NAV.assistant` / `NAV.admin` 两套定义，`need` 字段对应 `globalData` 上的开关（`selectOpen` / `claimOpen`）
- `getNavItems()` 按当前模式 + 开关过滤出实际要显示的项
- `syncState(force)`：并发拉 `GET /member/select-status` + `GET /worktime-claim/status`，TTL 60s 缓存；
  网络失败时**保留上一次状态不清空**（避免弱网时导航项突然消失）
- `setMode(mode)` / `getMode()` / `isAdmin()` / `homeRoute(mode)`：身份切换与落地页
- `components/nav-bar/index.js` 用 `pageLifetimes.show` 在每次页面显示时同步开关并重绘，
  所以**各业务页不用改 onShow**，导航项会自己跟上开关变化

实测行为（已跑通）：

| 场景 | 导航项 |
|---|---|
| 平时（选班/申报都关） | 打卡 / 班次 / 换代班 / 我的（4 项） |
| 选班开启 | + 选班（5 项） |
| 申报开启 | + 申报（5 项） |
| 两个都开 | 6 项 |
| 管理员端 | 统计 / 调休 / 申报设置 / 排班 / 审核 / 我的（6 项） |

### 2. 选班页（`pages/select/select`）

**防误触的两阶段确认**：点格子只是「选中」（橙色高亮 + 底部出现确认条），
必须再点底部「确认选班」才真正调 `POST /api/select`；再点一次同一格可取消。

- 网格布局：每天一张卡，卡内 4 个时段格子，显示时段名 / `已选人数/上限` / 状态
- 四种状态：`可选` / `已选`（绿色 + ✓）/ `候补中`（蓝色）/ `已满 · 可候补`（灰色）
- 点「已满」格子 → 弹 `wx.showModal` 二次确认后才 `POST /api/waitlist`（避免误入候补）
- 「已选」的格子点了只提示「如需调整请联系管理员」——**后端没有成员退选接口**
  （只有管理员 `/api/admin/unassign`），所以成员端只能选/候补，不能退
- 候补可退出：`POST /api/waitlist/cancel`（有二次确认）
- 新增后端接口 `GET /api/member/select-status?name=`：一次拉齐
  `selectOpen / reason / startTime / scheduleStart / scheduleEnd / confirmed / maxPerSlot / timeSlots / days / schedule / mySlots / myWaitlist`

### 3. 管理员端搬入小程序

被设为管理员的同学（`store.adminMembers`）登录后，后端 `/api/login` 会下发 `isAdmin: true` + `adminToken`；
**非管理员成员完全看不到切换入口**（`profile.wxml` 里 `hero-tag-btn` 带 `hidden` 类）。

- **切换按钮位置**：我的页顶部，**「退出登录」左边**（`.hero-actions` 容器内并排）
- 点击切换 → `setMode()` → `wx.reLaunch(homeRoute(mode))`：进管理员端落到「月度统计」，回助理端落到「打卡」
- 模式持久化在 `wx.setStorageSync('appMode')`，`app.js` 的 `onLaunch` 恢复
- 管理员端 5 个页面（对应网页端功能）：

| 小程序页 | 对应网页端功能 | 主要接口 |
|---|---|---|
| `pages/admin/stats/stats` | 月度统计 | `GET /admin/monthly-shifts?year&month` |
| `pages/admin/holiday/holiday` | 节假日调休 | `GET/PUT /admin/holiday-settings` |
| `pages/admin/claim/claim` | 工时申报设置 | `GET /admin/meetings`、`GET /admin/worktime-claim/all`、`POST /admin/worktime-claim/toggle` |
| `pages/admin/schedule/schedule` | 换班开启与时间选择 | `POST /admin/start-time`、`POST /admin/settings`、`POST /admin/schedule-confirm`、`/admin/assign`、`/admin/unassign`、`/admin/waitlist/*` |
| `pages/admin/review/review` | 补报与补签退审核 | `GET /overtime`、`GET /supp-checkouts`、`PUT /supp-checkout/:id/review` |

后端字段坑（核对 `backend/server.js` 得到，别凭直觉写）：

- `GET /admin/waitlist` 返回 `{ waitlist: [...] }`，**不是** `{ ok, list }`
- `waitlist/approve` / `reject` / `assign` / `unassign` 的 body 都是 `{ name, day, slotId }`（不是 `{ id }`）
- `GET /supp-checkouts` **需要管理员 token**（`server.js` 里 `requireAdmin` 拦了它），必须走 `adminRequest`
- `GET /admin/worktime-claim/all` 的 `submissions` 是**数组**
- `GET /admin/meetings` 必须带 `year` + `month`，返回字段叫 `weeks`（不是 `meetings`）
- 后端**没有**修改 `timeSlots` 的接口 → 排班页的时段文字只读展示

### 4. 管理员 token 的自动续期

后端 `adminSessions` 是**内存 Map**（`server.js`），Render 重启即失效，12 小时 TTL。
所以 `utils/api.js` 的 `adminRequest` 在收到 **401** 时会用本地保存的成员密码自动重新 `POST /login` 换新 token 并重试一次。
登录时把密码存进 `memberUser`（`wx.setStorageSync('memberUser')`）就是这个用途。
`refreshAdminToken()` 成功后会回写 storage 和 `globalData.user`。

### 5. 本轮踩坑

- **不要用原生 tabBar 做动态增删**：第 6 项一定失败，自研 `nav-bar` + `reLaunch` 才是可行解
- `reLaunch` 会清空页面栈 → 页面里不能指望「返回上一页」，跨页跳转统一用 `reLaunch`
- 固定底栏（选班页确认条）会和 fixed 导航条重叠，要么抬高 `bottom`，要么让组件自带流内占位
- 本地 `backend/data/store.json` 是空数据且 `adminMembers` 为空，测管理员流程要临时注入名单；
  **测完必须还原**（`store.json.testbak` 备份），别把本地脏数据带进提交
- Chrome headless 截图到 `.minimax` 目录会「拒绝访问」，输出到项目目录即可
### 6. v8.8.1 修复：排班设置 / 补报审核 白屏（2026-12-02）

**现象**：管理员端「排班设置」和「补报审核」两页点进去整页空白，连底部导航栏都没有；
「月度统计」「调休」「申报设置」三页正常。

**根因**：`pages/admin/schedule/` 和 `pages/admin/review/` 在 `pages/admin/<page>/` 下，
是**三级目录**，但文件里写的是 `require('../../utils/api')`（两级），
解析后指向不存在的 `pages/utils/api` → **页面 JS 加载即抛错 → 整页不渲染**
（WXML 里的 `<nav-bar />` 也因为页面渲染中断而不显示）。

对比：同级的 `stats.js` / `holiday.js` / `claim.js` 写的是 `require('../../../utils/api')`（三级），所以正常。

**修复**：把这两处改成 `require('../../../utils/api')`。

**为什么会漏**：当时的页面测试脚本用 `Module._compile` + **拦截 require** 来加载页面，
把 `require('../../utils/api')` 直接映射到了真实 api 文件，**掩盖了路径写错的事实**。
→ 教训：测试脚本**不要拦截 require**，让 Node 真实解析，路径写错会立刻抛错。

**已加的防回归检查**（`verify_all.js` 第 2 项）：扫描所有 JS 的 `require('...')` 相对路径，
用 `path.resolve(dirname(file), req)` 解析后检查 `<path>.js` / `<path>/index.js` / `<path>.json` 是否存在，
不存在即报错。目录深度与相对层数的对应关系：

| 页面位置 | require 写法 |
|---|---|
| `pages/<x>/<x>.js`（二级） | `../../utils/api` |
| `pages/admin/<x>/<x>.js`（三级） | `../../../utils/api` |

**白屏排查顺序**（下次遇到「页面全白 + 导航栏也没了」）：
1. 先看该页 `.js` 顶部的 require 相对路径层级对不对（最常见）
2. 再看 `.json` 的 `usingComponents` 路径对不对
3. 再看 `.wxml` 有没有语法错误（标签未闭合、`wx:for` 的 `wx:key` 缺失）
4. 最后才看接口是否报错（接口报错只会 toast + 空数据，不会整页白屏）

## Render 冷启动优化（v8.9，2026-12-02）

**问题**：Render 免费实例 15 分钟无入站请求即休眠，每次大家点打卡都要等「服务唤醒中」30~90 秒。

### 代码层（本轮已做）

| 改动 | 位置 | 效果 |
|---|---|---|
| 先 listen 再连 MongoDB | `backend/server.js` `start()` | 容器一起来端口就开，不再等 MongoDB Atlas 冷启动 |
| `/api/health` 纯内存响应 | `backend/server.js` | 不碰数据库，秒回；新增 `db` / `uptime` 字段 |
| `readStore`/`writeStore` 等待 `dbReady` | `backend/server.js` | 数据库未就绪时业务接口等待，避免读到空数据 / 静默丢写入 |
| 预热目标改打 `/api/health` | `miniprogram-member/utils/api.js` | 原来打 `/` 会加载整张 HTML |
| 首次请求超时 15s → 55s | 同上 | Render 冷启动是「接受连接但挂起请求」约 50 秒，短超时会白白丢掉正在唤醒的机会 |
| `warmupInBackground()` + `app.js onLaunch` | 同上 | 静默后台预热，用户还在看首页时服务已在唤醒，点签到时通常已就绪 |

**关键认知**：Render 冷启动时不是「连接失败」，而是「连接成功、请求挂起」直到实例就绪。
所以短超时 + 快速重试 = 用户等两倍时间；给足超时的单次等待 = 一次成功。

### 保活（真正消除等待）

- Render 的健康检查是**内部探测，不能阻止 spin-down**，必须是**外部入站请求**。
- 外部 cron 服务（cron-job.org / UptimeRobot，每 10 分钟 GET `/api/health`）→ 服务永不睡眠，零等待。
- `.github/workflows/keep-alive.yml` 已加，但 GitHub Actions schedule 高峰期会延迟 15~60 分钟，
  超出 Render 的 15 分钟窗口，**只能作辅助冗余，不能当主方案**。
- Render 免费额度 750 instance-hours/月，保活一个常驻服务已占约 720~744h，
  workspace 内不能再有第二个免费服务。

## 页面切换慢 / 冷启动优化（v8.10，2026-12-02）

**症状**：切换页面后，页面里的数据要过好几秒才出来。

### 根因（实测拆解）

线上实测（优化前）：单接口 500~1700ms，切一次页面发 5 个请求，等好几秒。三块开销：

| # | 开销 | 实测 |
|---|---|---|
| ① | **每个业务请求前都先打一次 `/api/health`** | 400~470ms，纯粹白给的往返 |
| ② | **同一接口在同一页被请求多次** | 打卡页 `today-status` 打了 2 遍 |
| ③ | **服务端每个接口都现场查一次 MongoDB** | 100 个接口里有 97 处 `readStore()` |

### 解法

**后端 `backend/server.js`** —— store 内存缓存：

- `STORE_CACHE_TTL = 2000`：2 秒短缓存
- **single-flight**：缓存未命中且有并发请求时，共享同一次查询（`storeLoadPromise`）
- **返回深拷贝**（`cloneStore`）：防止调用方就地改对象污染缓存
- **写后合并**（`mergeCache`）：`writeStore(data)` 里 `data` 大多数是**部分字段**，
  后端用的是 `$set`（顶层字段整体替换），所以缓存必须做**顶层字段合并**，
  绝不能整体替换 —— 否则一次 `writeStore({ schedule })` 就会把缓存里其他字段全冲掉，
  读出来变成「排班表空的、成员没了」
- 缓存已过期时直接丢弃缓存，下次 `readStore` 重新查库
- 查询失败 / 查不到数据**不进缓存**（否则会缓存一份空数据）

**小程序 `miniprogram-member/utils/api.js`**：

- **服务就绪标记**（`serviceReadyAt` / `SERVICE_READY_TTL = 90s`）：
  最近成功请求过就说明服务是热的，90 秒内不再单独打 `/api/health`
  （90 秒很安全：Render 要连续 15 分钟没入站请求才会休眠）
  请求失败时清掉标记 → 自动回到「预热唤醒」流程
- **GET 并发去重**（`inflight`）：同 path 的并发请求合并成一次真实请求
- **响应缓存**（`CACHE_TTL = 30s`，内存 + storage）：
  命中缓存就**立刻把上次的数据给页面渲染**，同时后台悄悄刷新
  → 切换页面秒开；任何写操作（POST/PUT）成功后 `clearCache()` 清空
  → 打卡、选班、候补、评价之后马上看到新状态，不会读到旧缓存
- 缓存白名单只含只读接口，管理员接口（`/admin/...`）**不缓存**（避免 token 串号）
- 登录成功 / 退出登录时 `clearCache()`

### 效果

| 场景 | 优化前 | 优化后 |
|---|---|---|
| 单接口（本地实测） | 35ms | 2~6ms（命中缓存） |
| 5 个接口并发 | 2.9s | 12~17ms |
| 每次请求额外的 health 往返 | 400~470ms | 0（90 秒窗口内） |
| 切页体感 | 好几秒 | 秒开 |

### 防回归

- `tools/perf/probe_api_latency.js`：push 部署后量线上耗时
- 缓存合并的坑很隐蔽：写完必须验「其他字段还在」，不能只看写入内容对不对

## 小程序诊断能力（v8.10.1，2026-12-02）

**背景**：用户反馈「我的班次」页报 `Cannot read properties of undefined (reading 'rating')`，页面数据全空。

**排查结论**：

- 当前代码 + 线上真实数据在 Node 里跑，**完全正常**（18 个班次 / 3 个我的班次 / 5 天，零报错）
- 线上全部相关 GET 接口（32 个）逐一探测，**全部 200 正常**（401 是缺管理员 token，属正常）
- 全仓库搜索：`.rating`（单数属性访问）在小程序端、后端**从未出现过** ——
  说明用户运行的那份小程序代码**不是当前这份**（开发者工具缓存 / 旧体验版 / 项目目录指错）
- 截图里 `{{weekRange}} · 当前生效` 的 weekRange 为空、`本周总班次 0`，
  说明小程序拿到的是**空响应对象**（`rawRequest` 里 `res.data || {}` 的兜底），而不是真实数据

**新增能力**（治本，下次不用再来回试）：

- `miniprogram-member/utils/version.js`：版本号 / 构建时间 / Git commit
- `utils/api.js`：**请求诊断日志** —— 最近 12 条请求的路径 / 状态码 / 耗时 / 错误信息
  存 storage，key `apiDiagLog`；页面级错误用 `logError(where, err)` 记录（含堆栈第一行）
- `pages/profile`：新增「诊断信息」卡片，展示版本号 + 最近请求日志 + 清空按钮
  → **报问题时只要截这一块**，就能一眼看清「跑的是哪份代码」+「哪个请求失败」
- 后端 `/api/health` 增加 `version` 字段
- `pages/shifts`：加载失败时显示**错误卡片 + 重试按钮**（原来失败就是一片空白，什么都不说）

**教训**：页面加载失败不能只弹个 toast 然后留白 —— 用户无从判断是网络问题、数据问题还是代码问题。
  一定要有「可见的错误状态 + 重试入口 + 可截图的诊断信息」。

## 小程序全站请求失败：模块顶层 getApp() 时序 bug（v8.10.2，2026-12-02）

**事故现象**：所有页面数据加载失败、页面空白，只弹一个 toast。

**诊断信息（v8.10.1 的诊断卡片抓到的）**：

```
shifts.loadShifts   JS 0ms
Cannot read property 'globalData' of undefined @ at baseUrl (utils/api.js:116:14)
```

**根因**（v8.9 引入）：

```js
// app.js（v8.9 为了调 warmupInBackground 加的）
const { warmupInBackground } = require('./utils/api')   // ← 顶层 require

// utils/api.js（模块级代码）
const app = getApp()        // ← 此刻 App() 还没注册，getApp() 返回 undefined
function baseUrl() {
  return (app.globalData && app.globalData.apiBase) || ...   // ← 崩
}
```

**为什么之前没暴露**：v8.9 之后小程序端一直没重新编译上传，大家跑的还是旧产物。
一旦重新编译，`app.js` 顶层 require 就会在 `App()` 注册前触发 `api.js` 的模块级代码，
于是**每一个页面的每一次请求都失败**。

**修复（双保险）**：

1. `utils/api.js` / `utils/tabbar.js`：模块顶层的 `const app = getApp()` 改为惰性 `appRef()`
   （每次使用时再取，取不到用兜底值）
2. `app.js`：把 `require('./utils/api')` 移进 `onLaunch`（那时 App 已注册）
3. `pages/subscribe/subscribe.js`：`getApp().globalData.xxx` 加空值保护

**防回归**：

- `verify_all.js` 新增第 2.5 项检查：**模块顶层（无缩进）的 `const x = getApp()` 直接报错**
- `verify_app_timing.js`：模拟「App 未注册」时加载各模块 + 发请求
- `verify_e2e_app.js`：按真实启动顺序跑「加载 app.js → onLaunch → 进班次页」，用线上真实数据断言

**教训**：

- 小程序里 **模块顶层不能依赖 `getApp()`**。`getApp()` 只有在 `App()` 注册后才可靠。
- `app.js` 顶层 require 业务模块 = 把业务模块的模块级代码提前到 App 注册前执行。
- 凡是「所有页面同时坏掉」，先怀疑全局性的东西（app.js / utils / 全局拦截器），而不是某个页面。
- 这次能定位得这么快，靠的是 v8.10.1 加的**诊断信息卡片**（版本号 + 请求日志 + 堆栈）。
  页面报错时能直接截出来，比反复描述现象有效得多 —— 这个能力值得保留。

## 后端并发 500：single-flight 分支返回了错结构（v8.10.3，2026-12-02）

**症状**：小程序进页面时，个别接口偶发 500「服务器错误」。
诊断日志（v8.10.1 的卡片）显示 `select-status` / `today-status` / `monthly-stats` 500，
而 `week-schedule` / `my-ratings` 200 —— **不是全部接口都挂，是并发时随机的**。

**根因（v8.10 引入）**：

```js
// storeLoadPromise resolve 的是 { ok, data } 包装对象
storeLoadPromise = (async () => { ... return { ok: true, data: result } })()

// single-flight 分支：克隆了「包装对象」而不是 data
if (storeLoadPromise) {
  return cloneStore(await storeLoadPromise)   // ← 错！拿到 { ok:true, data:{...} }
}
```

于是走 single-flight 分支的请求，拿到一个结构完全错误的 store：
`store.schedule` / `store.checkins` 全是 undefined → 接口内部抛异常 → 500。

**为什么是偶发**：

- 单个请求打进来 → 自己创建 `storeLoadPromise` → 走正常分支 → 200
- 缓存命中（2 秒内）→ 走缓存分支 → 200
- **并发 + 缓存已过期** → 第一个请求在查库（Mongo 几百毫秒），
  后面的请求撞上 single-flight 分支 → 500

**修复**：

```js
const loaded = await storeLoadPromise
if (!loaded || !loaded.ok) return defaultStore()
return cloneStore(loaded.data)     // ← 取 .data
```

**为什么本地测试测不出来（重要教训）**：

本地是**文件存储模式**，`readStore` 没有真正的 I/O 等待 →
第一个请求在微任务里就把缓存填好了 → 后面的并发请求全都命中缓存分支 →
**single-flight 分支永远不会被执行** → 测试一片绿，线上却偶发 500。

**解法**：给后端加了可测试性钩子 `STORE_READ_DELAY_MS`（默认 0 = 关闭）：

```
STORE_READ_DELAY_MS=250 node backend/server.js   # 模拟 Mongo 的网络往返
```

有了它，并发测试就能真正走到 single-flight 分支。

**防回归**：

- `verify_concurrent.js`：慢读模式下并发压 7 个接口 × 8 轮，
  断言全部 200 **且响应结构正确**（不能是 `{ok,data}` 错结构）
- 已验证该测试在 bug 版本下会失败（3 个接口 500）、修复版本下全绿
- `probe_concurrent_live.js`：线上并发探测，push 后可直接验证

**教训**：

1. **测并发必须让第一个请求真的挂在 I/O 上**，否则测的是「假并发」
2. 后端加缓存/池化这类优化时，**每个分支都要有对应的测试场景**（命中/未命中/并发）
3. 顺序请求的测试通过 ≠ 并发场景正确 —— 线上小程序每次进页面都是并发

## 诊断面板隐藏 + 打卡页「工作补报」恢复（v8.10.4，2026-12-03）

### 1) 诊断信息默认隐藏

v8.10.1 把「诊断信息」卡片直接放在「我的」页，成员打开就能看到接口路径和错误详情 —— 对外不合适。

**改法**：

- 默认隐藏（普通成员完全看不到）
- 打开方式二选一：
  ① 长按「我的」页顶部自己的姓名 1.5 秒（`bindlongpress="toggleDiag"`）
  ② 切换到管理员端后自动可见
- 开关存在 storage `showDiag`，切换后持久生效
- **后台日志照常记录**，只是不显示 —— 排查能力一点没丢

### 2) 打卡页的「工作补报」改回来了

**问题**：v8.4 重做「工时申报」页（commit `cc66acf`）时，打卡页的按钮被改成了
「工时申报」并跳转到 `pages/overtime`，原来的「工作补报」弹窗被删掉。

**但这俩是两回事**：

| | 工作补报 | 工时申报 |
|---|---|---|
| 含义 | 老师额外安排的、不在值班表里的工作时间，单次申请 | 月度工时汇总申报 |
| 接口 | `POST /api/overtime` | `worktime-claim/*` |
| 流程 | 提交后由管理员审核 | 核对工时 → 确认例会 → 提交 |
| 入口 | 打卡页弹窗 | 底部导航「申报」 |

**恢复内容**（从 `cc66acf~1` 原样取回）：

- `index.wxml`：按钮改回「工作补报」`bindtap="openOtForm"`，恢复补报弹窗（日期 / 时长 / 工作内容）
- `index.js`：恢复 `openOtForm` / `closeOtForm` / `onOtDateChange` / `onOtHoursInput` /
  `onOtContentInput` / `submitOt`，data 恢复 `otVisible` / `otDate` / `otHours` / `otContent` / `submittingOt`
- 补报成功后额外调 `loadMonthlyStats()` 刷新「本月工时」（补报会计入工时）
- **另加**一个次要入口「查看本月工时申报 ›」（`.extra-link`），
  保证工时申报页仍然可达（底部导航的「申报」项只在申报开放时显示）
- 样式：`.modal-*` / `.picker` / `.textarea` 原本就在（app.wxss + index.wxss），无需新增

**防回归**：`verify_index_overtime.js` —— 断言按钮文案/绑定、补报弹窗、表单校验、
POST `/overtime` 参数、提交后关闭弹窗、超过 24 小时被拦截。

## 排班页 picker 修复 + 开启新一轮排班 + 微信提醒诊断（v8.10.5，2026-12-04）

### 1) 「点击选择开始时间」毫无反应

**根因**：`<picker mode="datetime">` —— **微信小程序根本不支持 `datetime` 这个 mode**
（微信只有 `selector` / `multiSelector` / `time` / `date` / `region`，`datetime` 是支付宝的写法）。
mode 无效 → 选择器根本不弹出 → 点击像没反应。

**修复**：拆成「选班开始日期」(`mode="date"`) + 「选班开始时刻」(`mode="time"`) 两个选择器，
保存时拼成 `YYYY-MM-DDTHH:mm`。

### 2) 小程序端补上「开启新一轮排班」

网页端有「开始新一轮排班」按钮（`archiveSchedule()` → `POST /api/admin/schedule-archive`），
小程序端没有，管理员只能上网页端操作。

- 排班页新增「开启新一轮排班」卡片：二次确认后调 `POST /api/admin/schedule-archive`
  （归档当前排班 → 清空草稿/候补 → 成员可以重新选班）
- 新增「历史排班」卡片：展示 `confirmedPeriods`（周期 + 人次，只读）
- 原来的提示语「如需重开新一轮请联系网页端管理员重置」改为指向新按钮

### 3) 微信签到提醒发不出去（重点）

**现象**：成员到点没收到签到提醒。查线上数据发现：施金 12/04（周五）pm2 16:00-17:30 有班，
而当天 **16:11 才绑定微信** —— 16:00 的提醒窗口已经过了。

**根因一：失败一次就永久不再重试**

```js
// 原逻辑：只要有同 key 的日志就跳过 —— 哪怕那次是失败的
if (store.wechatReminderLogs.some(log => log.key === key)) return false
```

当时还没绑定 openid → 发送失败 → 日志记下来了 → **之后永远不再尝试**。

**修复**：去重只看「有没有成功发过」，失败的允许重试（最多 `REMINDER_MAX_RETRY = 5` 次）。

**根因二：提醒窗口只有 10 分钟，太窄**

```js
// 原逻辑：nowMin >= targetMin && nowMin < targetMin + 10
```

Render 实例每次部署都会重启（`setInterval` 重置），错过的时间点不会补发；
用户晚一点绑定微信也彻底错过。

**修复**：窗口改成 **班次开始前 15 分钟 ~ 开始后 30 分钟**（`REMINDER_LEAD_MIN` / `REMINDER_TAIL_MIN`），
只要人还没签到，实例重启后醒过来仍有机会补发。

### 4) 新增诊断能力（管理员端「我的」页）

**后端接口**（都有 `requireAdmin` 保护）：

| 接口 | 作用 |
|---|---|
| `GET /api/admin/wechat-reminder-status` | 配置状态 / 今日排班 / 每人订阅状态 / 最近发送日志 |
| `POST /api/admin/wechat-reminder-test` | 给自己发一条测试消息，验证微信链路 |
| `POST /api/admin/wechat-reminder-resend` | 清除今日提醒去重并立即重跑一次检查 |

**小程序端**：管理员模式下「我的」页显示「微信提醒诊断」卡片
（配置 ✓/✗、今日值班、谁绑定了微信、最近发送记录及失败原因、两个操作按钮）。

**以后再有人反馈没收到提醒**：
让管理员切到管理员端 → 「我的」页 → 截「微信提醒诊断」卡片，
一眼就能看出是没绑定、授权用尽、模板没配，还是压根没触发。

**防回归**：

- `verify_wxdiag.js`：诊断接口 / 鉴权 / 测试发送 / 重发 / 归档接口
- `verify_schedule_v8105.js`：picker 拆分、时间拼接、开启新一轮、历史排班、诊断卡片




## v8.10.6 — 修「开始新一轮排班」点不了 + 审核页只看未处理 + 打卡时弹窗问开启提醒

本轮解决四个具体问题：管理员排班页按钮无响应、审核页列表太长、微信提醒额度用尽没有补授权入口、诊断信息时间看不懂。

### 1) 「开启新一轮排班」按钮一直点不了

**原来**：用 `wx.showModal` 做二次确认。真机上点了按钮像没反应（`wx.showModal` 在部分基础库/场景下静默失败，用户也无法判断是按钮坏了还是弹窗没出来）。

**修复**：改成**页面内自绘确认层**（`newRoundVisible` + `confirmNewRound` / `cancelNewRound` + `noop` 阻止冒泡），新增 `.ad-modal-*` 样式。点一下立刻弹出确认层，反馈明确；确认后调 `POST /api/admin/schedule-archive`。

**另外两处配套改动**（同样是「管理员以为没有这个功能」的原因）：

- 「开启新一轮排班」卡片**上移到页面第一张**（原来放在长页面最末尾，排在排班表、手动安排、候补、确认生效之后，很容易被当成「没有这个选项」）
- 按钮改用**独立的 `archiving` loading 标志**，不再与「确认排班生效 / 保存上限 / 安排班次」共用 `saving`（共用时按钮会一直转圈，看起来像点不动）

> 教训：凡是「关键操作 + 用户反馈是点了没反应」的，都优先用页面内自绘弹层，不要用 `wx.showModal`。

### 2) 管理员审核页只显示未处理

`pages/admin/review`：拉取列表后按 `status === 'pending'` 过滤，补报与补签退都只留待办。

- 空态文案改为「暂无待审核的补报 / 暂无待审核的补签退」
- card-desc 注明「已处理记录请到网页端查看或撤回」
- 顺手删掉永远走不到的「撤回重审」分支（`reopenOvertime`），小程序端只承担「处理待办」这一件事

### 3) 打卡时弹窗询问开启提醒（重点）

**用户诉求**：签退时弹窗问是否开启签到提醒，签到时弹窗问是否开启签退提醒。

**为什么必要**：微信「一次性订阅消息」是「一次授权换一条消息」，额度用完就发不出来。之前只在「消息提醒」页集中授权，成员不会特意去点，额度很快耗尽（诊断日志里的 `user refuse to accept the msg` / errcode 43101 就是这个）。把授权动作挪到打卡这个「本来就要点一下」的时刻，是最自然的补额度时机。

**实现要点**：

- `pages/index/index.js` 新增 `REMIND_META` / `askRemind` / `scheduleRemind` / `onRemindEnable` / `onRemindSkip` / `saveSubSetting`
- 签到成功 → 延迟 2.8 秒（等庆祝动画放完）弹「开启签退提醒？」→ `missedCheckout`
- 签退成功 → 同样弹「开启签到提醒？」→ `missedCheckin`
- **弹层必须页面内自绘**：`wx.requestSubscribeMessage` 要求在用户手势的**同步回调**里调用，中间不能有 `await` / `Promise` / `setTimeout`，否则报 `can only be invoked by user tap action`。`setData` 是同步的，可以放在前面。
- 保存设置时先 GET 现有 `settings` 再合并 PUT —— 后端 `normalizeWechatSubscriptionSettings` 是**覆盖式写入**，只传一个字段会把其余开关（`shiftSwap` / `missedCheckin` 等）全部清成 false
- 用户点「拒绝」时**不改**开关（只更新 `subscribeResult`），避免提醒被永久关掉；点「禁止」才置 false
- 当天点过「暂不开启」就不再打扰（本地 storage `remindDeclined_<key>`）

### 4) 诊断信息可读性

- `pages/profile`：`beijingTime()` 把 ISO(UTC) 时间转成北京时间显示（原来直接 slice，显示 UTC，少 8 小时看着很费解）
- `pages/profile`：`friendlyMsg()` 把微信英文报错翻成人话（`user refuse to accept the msg` → 「订阅授权已用尽，需重新授权」）

### 防回归

- `verify_v8106.js`：① 排班页自绘确认层 ② 审核页只显示 pending ③ 签到/签退的提醒弹层（含「同一 tick 内同步调用 requestSubscribeMessage」「保存时不误清其它开关」「reject 不改开关」）④ 诊断时间转北京时间 + 英文报错翻译


## v8.10.7 — 提醒窗口收窄到前后 5 分钟 + 「已开启就不弹」

两个诉求：① 成员已经开启了提醒就别反复弹窗；② 发送提醒的时间太早，要细到前后五分钟。

### 1) 提醒窗口：目标时刻 ±5 分钟

v8.10.5 为了对抗「实例重启 / 晚绑定微信导致错过提醒」，把窗口放宽到 **前 15 分钟 ~ 后 30 分钟**（45 分钟）。副作用是：上班前 15 分钟就收到「记得签到」，用户觉得太早。

v8.10.7 改成：

```js
const REMINDER_LEAD_MIN = 5      // 提前 5 分钟开始发
const REMINDER_TAIL_MIN = 5      // 延后 5 分钟内是「准时窗口」
const REMINDER_FALLBACK_MIN = 15 // 延后 5~15 分钟是「兜底补发」
```

- **主窗口** = 目标 ±5 分钟：正常情况下第一次进入窗口就发，绝不会提前太多
- **兜底窗口** = 目标 +5 ~ +15 分钟：只在「主窗口一次都没发出去」时才有意义（实例重启/休眠错过），**只往后补，不会更早**
- 去重逻辑（只认「成功发过」）保证兜底不会重复打扰

### 2) 「已开启就不弹」—— 但要区分「开关」和「额度」

**关键认知**：微信一次性订阅消息是「一次授权换一条消息」，授权一次就少一次。
「成员已开启提醒」这个开关状态，**不代表还有发送额度**。额度用尽时发送会返回
`errcode 43101`（user refuse to accept the msg），提醒就彻底发不出来了。

所以如果简单地写成「已开启就不弹」，提醒会在额度耗尽后**静默失效** —— 正是用户最初报的「到点没收到提醒」。

v8.10.7 的做法：**平时绝不打扰，额度真的用尽了才提示重新授权。**

**后端**：

- `sendWechatSubscribeMessage`：识别 `errcode 43101`，返回 `quotaExhausted: true`
- `recordAttendanceReminder`：把 `quotaExhausted` 写进发送日志
- 新增 `GET /api/member/wechat-reminder-state`：按最近 7 天的 43101 失败日志判定
  `needReauth.missedCheckin` / `needReauth.missedCheckout`
- `PUT /api/member/wechat-subscription` 支持 `granted: [key]`：用户重新授权成功后，
  清掉这个人的对应额度用尽标记（否则下次打卡还会重复让他授权）
- `GET /api/admin/wechat-reminder-status` 增加每人的 `quotaExhausted` 状态

**小程序端**（`pages/index/index.js`）弹窗判定：

| 情况 | 是否弹窗 | 文案 |
|---|---|---|
| 已开启 + 额度充足 | **不弹** | —— |
| 已开启 + 额度用尽 | 弹 | 「XX 提醒需要重新授权」 |
| 从未开启过 | 弹 | 「开启 XX 提醒？」 |
| 当天点过「暂不开启」 | 不弹 | —— |

- `scheduleRemind` 弹之前先 `loadRemindState()` 刷新一次（额度可能刚在服务端被标记）
- `REMIND_META` 增加 `titleReauth` / `descReauth` 两套文案
- 授权成功后本地 `remindState[key] = false` + PUT 带 `granted`，双端状态同步复位

**管理员诊断卡片**：微信绑定列表新增「额度正常 / 额度已用尽」一列。

### 防回归

- `verify_v8107.js`：① 窗口边界（提前 6 分钟不发、延后 15 分钟停）② 43101 识别与 needReauth 判定
  ③ granted 清标记 ④ 小程序端「已开启就不弹」判定
- `verify_v8106.js` 第 ③ 组重写：覆盖「已开启不弹 / 额度用尽弹 / 从未开启弹 / granted 回传 / reject 不改开关」


## v8.10.8 — 「总是保持以上选择」→ 静默补额度，提醒长期可用

用户问：微信提醒能不能一次授权之后一直发送？

### 微信的规则（官方文档核实）

订阅消息只有两类：

| 类型 | 授权一次能发几条 | 谁能用 |
|---|---|---|
| 一次性订阅 | **1 条** | 所有人（当前用的就是这种） |
| 长期订阅 | 多条，可一直发 | 仅政务民生、医疗、交通、金融、教育等特定类目，需资质审核 |

一次性订阅「授权一次 = 一条额度，发完归零」，这就是 43101 的来源。

### 关键机制：「总是保持以上选择，不再询问」

微信官方文档「注意事项」原文：

> 用户勾选 "总是保持以上选择，不再询问" 之后，下次订阅调用 wx.requestSubscribeMessage 不会弹窗，保持之前的选择，修改选择需要打开小程序设置进行修改。

配合 `wx.getSetting({ withSubscriptions: true })` 能读出哪些模板被勾了这个选项：

```js
res.subscriptionsSetting.itemSettings[模板ID] = 'accept' | 'reject' | 'ban'
```

**只返回勾选过「总是保持」的模板**，没勾过的根本不在里面。

勾选后每调一次 `wx.requestSubscribeMessage`，就自动 +1 条额度（默认按「允许」处理）。
**效果上等于「一次勾选，长期可用」** —— 不用长期订阅模板也能一劳永逸。

### 实现（v8.10.8）

**新增 `miniprogram-member/utils/subscribe.js`**：

- `refreshAlwaysState()` —— 读 `wx.getSetting({withSubscriptions:true})`，缓存到内存 + storage
- `getAlwaysStatus(key)` / `isAlwaysAllowed(key)` —— 查某项是 accept / reject / ban
- `requestTopUp(keys, onDone)` —— **同步**调用 `wx.requestSubscribeMessage` 补额度
  - 只对 `accept` 的模板补 —— 其余模板调用会弹系统面板打断用户
- `applySubscribeResult(res)` —— 把授权结果并进缓存

**三种状态分别怎么处理**：

| 状态 | 含义 | 处理 |
|---|---|---|
| `accept` | 已勾且允许 | 打卡时静默补额度，不弹窗、不打扰 |
| `reject` / `ban` | 已勾但拒绝 | 面板永不再现，引导去「微信 → 我 → 设置 → 通知管理」改 |
| 缺失 | 从没勾过 | 调了会弹系统面板 → 不静默调；额度用尽时才弹自绘层提示 |

**打卡页（`pages/index/index.js`）**：

- `onRoundTap()` 拆成**非 async**：`wx.requestSubscribeMessage` 必须在用户手势的**同步调用栈**里调用，
  原来的 `async` + `await` 链会丢手势上下文
- 签到 tap → 补 `missedCheckin` 额度；签退 tap → 补 `missedCheckout` 额度
  （1:1 刚好对上消耗：签到提醒消耗一条签到额度，签退提醒消耗一条签退额度）
- `topUpQuota(key)` 只在服务端说「额度用尽」时才写库清标记
- `askRemind` 增加第 ① 档：**已勾「总是保持」→ 永远不弹窗**
- 授权成功后弹 `wx.showModal` 引导用户去勾「总是保持以上选择」
  （文案明确说明勾了之后每次打卡自动补额度、到点照样收到、不再弹窗）

**订阅设置页（`pages/subscribe/subscribe.js`）**：

- 新增「提醒能否长期收到」卡片：展示各模板的「总是保持」状态
- 一句话说明（已保持 / 被拒绝 / 从没勾过三种文案）
- 新增「打开微信订阅消息设置」按钮（`wx.openSetting`），被拒绝时用
- `onShow` 刷新状态 —— 从微信设置页返回后能立刻看到变化

**后端（`backend/server.js`）**：

- `normalizeWechatSubscriptionSettings` 保留 `alwaysAllow` 字段
- `PUT /api/member/wechat-subscription` 支持 `alwaysAllow` 入参（小程序上报）
- `GET /api/member/wechat-reminder-state`：`alwaysAllow` 里为 true 的模板，
  `needReauth` 直接置 false —— **已勾「总是保持」的人不该再被提示重新授权**
  （提示了也没用，面板不会弹，只会打扰人）

### 关键约束

- `wx.requestSubscribeMessage` **必须在用户手势的同步调用栈里调用**，不能放后台定时器
  → 所以补额度只能挂在打卡按钮 / 授权按钮的 tap 上
- 成员不打开小程序 → 额度补不上 → 提醒会停。这是微信一次性订阅的本质限制，
  除非换长期订阅模板（教育类目在名单里，但需资质审核）
- iOS 上若用户连续多次点「取消」，后续 tap 会静默拒绝 → `requestTopUp` 的 fail 分支要能兜住

### 防回归

- `verify_v8108.js`：① utils 读取状态与过滤逻辑（真跑一遍 getSetting mock）
  ② 打卡 tap 静默补额度（签到补哪个、签退补哪个）
  ③ 未勾「总是保持」时**不**调 requestSubscribeMessage（避免弹面板打扰）
  ④ 后端 alwaysAllow 参与 needReauth 判定 ⑤ 订阅页展示与引导


## v8.10.8 — 「总是保持以上选择」→ 静默补额度，提醒长期可用

用户问：微信提醒能不能一次授权之后一直发送？

### 微信的规则（官方文档核实）

订阅消息只有两类：

| 类型 | 授权一次能发几条 | 谁能用 |
|---|---|---|
| 一次性订阅 | **1 条** | 所有人（当前用的就是这种） |
| 长期订阅 | 多条，可一直发 | 仅政务民生、医疗、交通、金融、教育等特定类目，需资质审核 |

一次性订阅「授权一次 = 一条额度，发完归零」，这就是 43101 的来源。

### 关键机制：「总是保持以上选择，不再询问」

微信官方文档「注意事项」原文：

> 用户勾选 "总是保持以上选择，不再询问" 之后，下次订阅调用 wx.requestSubscribeMessage 不会弹窗，保持之前的选择，修改选择需要打开小程序设置进行修改。

配合 `wx.getSetting({ withSubscriptions: true })` 能读出哪些模板被勾了这个选项：

```js
res.subscriptionsSetting.itemSettings[模板ID] = 'accept' | 'reject' | 'ban'
```

**只返回勾选过「总是保持」的模板**，没勾过的根本不在里面。

勾选后每调一次 `wx.requestSubscribeMessage`，就自动 +1 条额度（默认按「允许」处理）。
**效果上等于「一次勾选，长期可用」** —— 不用长期订阅模板也能一劳永逸。

### 实现（v8.10.8）

**新增 `miniprogram-member/utils/subscribe.js`**：

- `refreshAlwaysState()` —— 读 `wx.getSetting({withSubscriptions:true})`，缓存到内存 + storage
- `getAlwaysStatus(key)` / `isAlwaysAllowed(key)` —— 查某项是 accept / reject / ban
- `requestTopUp(keys, onDone)` —— **同步**调用 `wx.requestSubscribeMessage` 补额度
  - 只对 `accept` 的模板补 —— 其余模板调用会弹系统面板打断用户
- `applySubscribeResult(res)` —— 把授权结果并进缓存

**三种状态分别怎么处理**：

| 状态 | 含义 | 处理 |
|---|---|---|
| `accept` | 已勾且允许 | 打卡时静默补额度，不弹窗、不打扰 |
| `reject` / `ban` | 已勾但拒绝 | 面板永不再现，引导去「微信 → 我 → 设置 → 通知管理」改 |
| 缺失 | 从没勾过 | 调了会弹系统面板 → 不静默调；额度用尽时才弹自绘层提示 |

**打卡页（`pages/index/index.js`）**：

- `onRoundTap()` 拆成**非 async**：`wx.requestSubscribeMessage` 必须在用户手势的**同步调用栈**里调用，
  原来的 `async` + `await` 链会丢手势上下文
- 签到 tap → 补 `missedCheckin` 额度；签退 tap → 补 `missedCheckout` 额度
  （1:1 刚好对上消耗：签到提醒消耗一条签到额度，签退提醒消耗一条签退额度）
- `topUpQuota(key)` 只在服务端说「额度用尽」时才写库清标记
- `askRemind` 增加第 ① 档：**已勾「总是保持」→ 永远不弹窗**
- 授权成功后弹 `wx.showModal` 引导用户去勾「总是保持以上选择」
  （文案明确说明勾了之后每次打卡自动补额度、到点照样收到、不再弹窗）

**订阅设置页（`pages/subscribe/subscribe.js`）**：

- 新增「提醒能否长期收到」卡片：展示各模板的「总是保持」状态
- 一句话说明（已保持 / 被拒绝 / 从没勾过三种文案）
- 新增「打开微信订阅消息设置」按钮（`wx.openSetting`），被拒绝时用
- `onShow` 刷新状态 —— 从微信设置页返回后能立刻看到变化

**后端（`backend/server.js`）**：

- `normalizeWechatSubscriptionSettings` 保留 `alwaysAllow` 字段
- `PUT /api/member/wechat-subscription` 支持 `alwaysAllow` 入参（小程序上报）
- `GET /api/member/wechat-reminder-state`：`alwaysAllow` 里为 true 的模板，
  `needReauth` 直接置 false —— **已勾「总是保持」的人不该再被提示重新授权**
  （提示了也没用，面板不会弹，只会打扰人）

### 关键约束

- `wx.requestSubscribeMessage` **必须在用户手势的同步调用栈里调用**，不能放后台定时器
  → 所以补额度只能挂在打卡按钮 / 授权按钮的 tap 上
- 成员不打开小程序 → 额度补不上 → 提醒会停。这是微信一次性订阅的本质限制，
  除非换长期订阅模板（教育类目在名单里，但需资质审核）
- iOS 上若用户连续多次点「取消」，后续 tap 会静默拒绝 → `requestTopUp` 的 fail 分支要能兜住

### 防回归

- `verify_v8108.js`：① utils 读取状态与过滤逻辑（真跑一遍 getSetting mock）
  ② 打卡 tap 静默补额度（签到补哪个、签退补哪个）
  ③ 未勾「总是保持」时**不**调 requestSubscribeMessage（避免弹面板打扰）
  ④ 后端 alwaysAllow 参与 needReauth 判定 ⑤ 订阅页展示与引导

### v8.10.8 补充：修 WXML 编译失败

用户真机编译报「Bad value with message: error at token ')'」，定位到 pages/subscribe/subscribe.wxml 第 13 行。

**根因**：手写的嵌套三元表达式括号多了一个右括号（2 个左括号 vs 3 个右括号），
WXML 表达式解析器在多余的 ) 处报错。

**修复**：
- 文案不再在 WXML 里现算 —— 新增 buildAlwaysList(state) 在 JS 里把状态转成展示列表
  （{ key, name, ok, text }），WXML 只做 {{item.name}} / {{item.text}} 简单绑定
- wx:key 从 *this 改成 key（对象用 *this 做 key 不合法）

**防回归**：
- verify_all.js 新增第 7.5 项：扫描所有 WXML 的 {{ }} 表达式，检查括号 / 引号配对
- 新增 verify_wxml_expr.js（独立版）+ verify_wxml_expr_selftest.js（反向验证：
  用一个故意写坏的 WXML 确认检查脚本真能抓到，不是空跑）
- verify_v8108.js 第 ⑥ 组：全量 WXML 表达式配对 + 订阅页不含嵌套三元

> 教训：WXML 表达式虽然支持 ? : 和括号，但手写嵌套三元极易出错，
> 而且错到编译期才暴露。**复杂逻辑一律放 JS 里算好，WXML 只做简单绑定。**


---

## v8.10.9：选班入口 + 「我的」收成入口页 + 修改/重置密码

本轮解决三件事：

1. 管理员「开启新一轮排班」后，成员端导航栏出现「选班」入口且功能正常
2. 成员端「我的」页把所有信息收起来，改成入口页（点进去再跳转二级页，结构同「订阅提醒」）
3. 新增「修改密码 / 重置密码」，放在「我的 → 密码与安全」

### ① 选班入口不出现 —— 根因是客户端缓存，不是后端没开

**现象**：管理员归档（`POST /api/admin/schedule-archive`）后，成员端导航栏没有「选班」项。

**排查结论**：后端 `schedule-archive` 已经清掉 `scheduleStart` / `scheduleEnd`，
`GET /api/member/select-status` 也正确返回 `selectOpen: true`。
问题出在客户端：`utils/api.js` 的 `CACHEABLE_PATHS` 里包含 `/member/select-status`，
GET 响应被缓存 30 秒（内存 + 本地 storage），
成员端导航栏读到的还是归档前那个 `selectOpen=false`（「排班表已确认生效，暂不可修改」）。

**三层修复**：

| 层 | 改动 | 位置 |
|---|---|---|
| 缓存名单 | 把 `/member/select-status` 移出 `CACHEABLE_PATHS` | `utils/api.js` |
| 请求参数 | `syncState` 请求 select-status 时带 `{ cache: false }` | `utils/tabbar.js` |
| 刷新时机 | 页面 `pageLifetimes.show` 改用 `tabbar.refreshNow()` 强制拉最新 | `components/nav-bar/index.js` |

`utils/tabbar.js` 新增导出 `refreshNow()`：

```js
function refreshNow() {
  return syncState(true).then(function () {
    return getNavItems()
  })
}
```

**附带修复（同样重要）**：`schedule-archive` 原来只清 `scheduleStart/End`，
**没清 `store.startTime`**。`startTime` 是「选班开启时间」限制，针对的是上一轮，
不清的话新一轮仍然被锁死（`isBeforeStartTime(store)` 为 true → `POST /api/select` 拒绝）。
现在归档时一并 `store.startTime = null`，并返回 `{ ok, selectOpen: true, startTime: null }`。

### ② 「我的」页收成入口页

用户诉求：**「把所有信息收起来，点『我的』之后再点击和订阅提醒一样的这种再跳转进信息修改页面」**。

做法（不是往「我的」页继续加卡片，而是把它变成入口页）：

| 原「我的」页内容 | 新位置 |
|---|---|
| 联系方式（邮箱）+ 基础信息（院系/学号/电话/宿舍/银行卡） | `pages/info/info`（新建） |
| 订阅提醒 | `pages/subscribe/subscribe`（原有，不动） |
| 修改密码 / 重置密码 | `pages/password/password`（新建） |
| 微信提醒诊断 / 诊断信息 | 留在「我的」页（排查用，常驻更方便） |

`pages/profile/profile.wxml` 现在只有 hero 卡 + 3 个入口卡片 + 诊断卡片。

**WXML 约束**：`modeBtnText`（身份切换按钮文案）放 JS 里算好再 setData，
WXML 只做简单绑定 —— 嵌套三元在 WXML 里极易写错括号，且编译期才报错。

### ③ 修改密码 / 重置密码：两条链路，语义必须分开

| 功能 | 前提 | 走哪个接口 | 谁来执行 |
|---|---|---|---|
| 修改密码 | 知道原密码 | `POST /api/change-password` | 成员自助 |
| 重置密码 | 忘了原密码 | `POST /api/member/password-reset-request` | 管理员核验后重置 |

**为什么不做成「忘了密码直接重置」**：

这个系统没有邮箱验证码、没有短信验证码，凭什么证明「你是你」？
如果允许只填姓名就重置，任何人都能改掉别人的密码 —— 撞库成本极低。
所以走「申请 + 管理员处理」，这也和网页端既有做法一致（网页端本来只有管理员能重置）。

**后端新增/加固**（`backend/server.js`）：

- `POST /api/change-password`：姓名 trim、新密码 trim、长度 ≥ 6、不能与原密码相同、校验成员存在
- `POST /api/change-password`：**新增防暴力破解** —— `PWD_FAIL_LIMIT = 10` /
  `PWD_FAIL_WINDOW_MS = 15 分钟` / `pwdFailLog` Map / `checkPwdFail` + `notePwdFail`；
  改密成功后清空该成员的失败计数
- `POST /api/admin/reset-password`：**不再回传全体成员明文密码**。
  原来返回 `{ ok, passwords: store.passwords }`，等于把 21 个成员的明文密码发给客户端。
  现在只返回 `{ ok, name, password, msg }`（只含被重置那一个人）
- `POST /api/admin/reset-password`：重置时把该成员的 pending 申请标记为 `resolved`；
  发邮件时用 trim 后的 `pwd`（原来用未 trim 的 `newPassword`，会导致邮件里的密码和实际登录密码对不上）
- `POST /api/member/password-reset-request`（新）：成员提交申请，同名 pending 去重
- `GET /api/member/password-reset-request/status`（新）：查自己的申请状态
- `GET /api/admin/password-reset-requests`（新）：管理员看申请列表，pending 排前
- `defaultStore()` 增加 `passwordResetRequests: []`

### ④ 管理员端「成员密码管理」页（新建）

页面：`miniprogram-member/pages/admin/password/password.{js,wxml,wxss,json}`。

**入口放在哪**：不在管理员端底部导航里 —— `NAV.admin` 已经有 6 项（统计/调休/申报设置/排班/审核/我的），
再加一项会挤爆；而且「成员密码管理」也不是高频操作。
改放在**管理员端的「我的」页**（`pages/profile/profile.wxml`），
用 `wx:if="{{isAdminMode}}"` 控制只在管理员端可见，点进去是二级页（`wx.navigateTo`）。

页面功能：

- 重置申请列表（pending 排前，每条带「核验并重置」按钮）
- 手动重置任意成员密码（选成员 + 填/随机生成新密码）
- 重置后显示结果卡片（可一键复制新密码），提醒管理员告知本人

**两个坑**：

1. `wx.showModal` 在真机上会静默失败（v8.10.6 已踩过）→ 重置确认用**页面内自绘的确认层**
   （`.ad-modal-mask` / `.ad-modal-box`），和排班页 v8.10.6 的做法一致
2. 页面 `.js` 里 `.then(function(){...})` 回调中的 `this` **不是页面实例** ——
   必须用外层捕获的 `self`。写错会直接拿不到 `this.data`（第一版就踩了）

### 防回归

- `verify_v8109.js`（静态，54 项）：选班入口缓存规则 / 归档清 startTime / 「我的」页结构 /
  密码链路前后端齐全 / CRLF / 无对象展开
- `verify_v8109b.js`（静态，新增）：管理员密码管理页四件套 + app.json 注册 + 入口可达 +
  不用 wx.showModal + 自绘确认层 + 后端 reset-password 契约 + 行尾
- `verify_v8109_e2e.js`（端到端，30 项）：真实起后端（端口 3111，`MONGO_URI=''` 强制文件存储），
  测归档前后 selectOpen 翻转、归档后能实际选班、改密四类校验、
  重置申请提交→管理员看到→重置→申请自动 resolved 的完整闭环、未授权被拒；
  **测完自动还原 store.json**
- `verify_bind_this.js`：扫描 `.then(function(){...})` 缺 `.bind(this)` / 误用 `this` 的回调

### 本轮踩到的通用坑

- **`.then(function(){...})` 里的 `this` 不是页面实例** —— 要 `self` 或 `.bind(this)`
- **`wx.showModal` 真机静默失败** —— 关键流程一律用页面内自绘确认层
- **WXML 嵌套三元** —— 一律放 JS 里算好（v8.10.8 已加表达式配对静态检查）


---

## v8.11：课室占用看板接入（网页端 + 小程序端）

需求：把学院教务系统的「课室占用看板」接进排班系统，助理能直接查哪天哪个教室空着。

### ① 数据源与架构

**数据源**：岭南学院综合信息管理系统的课室占用看板（`http://202.116.92.49` 下的看板页面）。

**关键约束（决定了架构）**：

| 约束 | 影响 |
|---|---|
| 根路径是登录页，但看板本身用 `nocklogin=1` **免登录**可读 | 能抓，但只能读看板，**不能提交预约** |
| 响应**没有 CORS 头** | 网页端 / 小程序端**都不能直接 fetch** |
| 小程序 `wx.request` 只能请求已备案的 https 域名，**不能用 IP** | 小程序端必须走自己的后端 |
| 单次响应约 400KB，服务端渲染耗时 **4.5~9.5 秒** | 必须缓存 + 单飞去重，不能并发打爆教务系统 |

**结论**：唯一可行架构是 **后端代理** —— Render 后端抓取并解析成 JSON → 缓存 → 两端调这个接口。

```
教务系统看板 ──(后端抓取+解析+缓存)──> Render /api/ks/rooms ──> 网页端 + 小程序端
```

### ② 「不在校园网」的提示：与直觉相反

原始需求是「不在校园网访问时显示『不在校园网中请切换网络』」。

但在代理架构下，**抓取发生在服务端（Render），与用户自己在不在校园网无关** ——
所以正常情况下**任何网络下都能看到数据**，「请切换网络」这个提示永远不会出现。
实测：从云端出口（minimax 服务器）访问该 IP 也能拿到完整页面，说明它**公网可达**。

因此把提示改成按**后端失败原因**分类，而不是按用户网络分类：

| 错误码 | 含义 | 前端文案 |
|---|---|---|
| `UNREACHABLE` | 后端连不上教务系统（超时/拒绝/DNS） | 「暂时连不上学院教务系统」 |
| `PARSE_FAILED` | 连上了但页面结构变了 | 「课室数据格式有变化」 |
| `NETWORK` | 小程序/浏览器侧网络异常 | 「网络异常」 |

### ③ 新增文件

**`backend/ks-board.js`**（抓取 + 解析，独立的可测试模块）：

- `weekStartOf(date)` —— 任意日期归一到所在周的周一（`starttime` 参数的语义是**周**）
- `fetchBoard(starttime)` —— 用 `http.get` 抓（不用 fetch，因为要控制超时和响应体大小上限 8MB）
- `parseBoard(html)` —— 解析成 `{ days, buildings: [{ name, rooms: [{ name, desc, seats, slots }] }] }`
- `getOccupancy(date)` —— 对外接口：按周缓存（TTL 10 分钟）+ **单飞去重**（同 key 并发只抓一次）
- `clearCache()` —— 供 `/api/ks/refresh` 手动刷新

**`backend/server.js`** 新增 3 个路由：

- `GET /api/ks/rooms?date=&building=&free=1` —— 主接口。`building` 按楼过滤，`free=1` 只返回整周全空闲的课室
- `GET /api/ks/buildings?date=` —— 楼名列表（前端下拉框）
- `POST /api/ks/refresh` —— 清缓存重抓（数据太旧时用）

**小程序端 `pages/rooms/rooms.{js,wxml,wxss,json}`**（新建）：

- 入口放在**「我的」页**（和「个人信息」「订阅提醒」同结构的二级页），
  不动底部导航 —— 助理端导航已有 6 项，再加第 7 项会明显变挤
- 一周七天横向滚动，每天三格（上午/下午/晚上）
- 错误文案（标题 + 说明）**放 JS 里算**，WXML 只绑定 `errorTitle` / `errorDetail`

**网页端 `backend/public/index.html`**：

- 侧边栏新增「11 课室占用」导航项 + `ksView` 视图 + `switchTab('rooms')` 分支
- 表格用 `table-layout:fixed` + `<colgroup>`，让 7 天**一屏可见**（第一版没做，被挤出屏幕）

### ④ 解析时的三个坑（都踩过）

1. **课室名那一格也带 `style="position: relative;"`** —— 只按 style 匹配格子，
   会把课室名当成第一个时段格，**导致全部数据错位一格**。
   修法：要求格子里必须有 `class="jxxm_div"`。
2. **一个格子里可能有多种事项类型**（例如同时有「本科」和「博士」）——
   原始 HTML 里是多段换行分隔的文本，`stripTags` 会把换行折成空格。
   修法：`parseTagList()` 拆成数组，`types: ["本科","博士"]`，`tag` 是它们的 join。
3. **`starttime` 的语义是「周」不是「天」** —— 传 2026-12-09 会返回 12-07~12-13 那一周。
   所以缓存 key 用「周起始日」，而不是「日期」。

另外：**学期末那周会被截断**（如 2026-12-28 那周只有 4 天 → 12 格，不是 21 格），
解析时按实际天数对齐，不要硬编码 21。

### ⑤ 防回归

- `verify_ks_board.js`：周归一 / 真实页面解析 / **逐格交叉核对**（5 个课室 × 21 格与原始 HTML 完全一致）/ 缓存 / 错误分类
- `verify_ks_e2e.js`：起真实后端测 3 个接口（参数过滤 / 缓存命中 / 学期末截断 / 响应里不含原始 HTML）
- `verify_ks_web.js`：网页端结构 + 提取 `<script>` 块做 `node --check` + 花括号配平 + 后端联通
- `verify_ks_static.js`：三端静态校验（页面齐全 / app.json 注册 / 不返回原始 HTML / 行尾 / 无对象展开）
- `verify_ks_mp_logic.js`：小程序端 `flattenRooms` / `errorTextOf` 纯逻辑单测（含多类型、缺失时段、空列表等边界）

### ⑥ 本轮踩到的通用坑

- **抓 HTML 表格时，样式选择器不能只看 class/style** —— 要用「这一格独有的内容特征」做锚，
  否则会误吃相邻的格子（本项目是课室名格混进了时段格）
- **`index.html` 没有 `</body>` 标签** —— 注入测试脚本时 `replace('</body>', ...)` 会静默失败，
  要用 `</html>`
- **网页端登录态要在页面脚本执行前写进 localStorage** —— 页面在 `<head>` 之后立刻读 `userName`，
  注入点必须放在 `<head>` 里，而不是 `</html>` 之前


## v8.11.1 — 课室看板改为「校园网采集器」供数（Render 抓不到教务系统）

### ① 根因：不是配置问题，是网络位置问题

- 线上实测 `GET /api/ks/rooms` 返回 `{"ok":false,"code":"UNREACHABLE"}`，耗时 25.8 秒
- 同一台机器（校园网内）直接抓：正常，len=446328
- `202.116.92.49` 属于**中国教育和科研网（CERNET）**，Render 机房在境外，物理上访问不到
- 教务系统响应头**没有** `Access-Control-Allow-Origin`、**没有** `X-Frame-Options`（允许 iframe，但 HTTPS 页嵌 HTTP 属混合内容会被拦）

### ② 为什么「成员用自己的手机现抓」这条路走不通

| 端 | 限制 | 结论 |
|---|---|---|
| 网页端 | 教务系统无 CORS 头，`fetch` 被浏览器拦；iframe 又是 HTTPS 嵌 HTTP 混合内容 | 无法直连 |
| 小程序端 | `wx.request` 只能请求**已备案的 https 域名**，不能用 IP；`web-view` 的业务域名要 ICP 备案，`.onrender.com` 备不了案 | 无法直连 |

所以最终架构改为：**校园网内跑一台采集器 → 服务端回调它取数 → 两端照常读 `/api/ks/rooms`**。
用户「有人看时才现抓」的诉求保留在采集器的**被调用现抓**模式里。

### ③ 新增：`tools/ks-collector/`（校园网采集器，双模式）

- **模式一：被调用现抓（主）** —— 采集器起 HTTP 服务，`GET /fetch?starttime=YYYY-MM-DD` 当场抓一次返回；
  `GET /health` 健康检查；接口带 `X-KS-Token` 鉴权（`KS_COLLECTOR_TOKEN`）
- **模式二：主动推送（备）** —— `--push` 每 N 分钟 `POST /api/ks/push`，可推原始 HTML 也可推已解析 JSON
- `--once` 只抓一次（测试用），`--interval=` 设推送间隔
- 采集器**推原始 HTML 由服务器解析**，解析逻辑只维护一份，避免两边不一致
- `collector-task.bat`：Windows 计划任务脚本
- `README.md`：完整部署说明（为什么需要采集器、两种模式、快速开始、Render 环境变量表、常见问题）

### ④ `backend/ks-board.js` 重写：取数顺序

1. 回调采集器现抓（`KS_FETCH_BASE` 配了就走这条）
2. 新鲜缓存
3. Render 自己直抓（保留作降级，万一以后能出网/迁国内云就不用改代码）
4. 旧缓存（标 `stale` + `staleMinutes`）
5. 抛 `UNREACHABLE`

响应新增字段：`source`（`collector` / `direct` / `stale`）、`stale`、`staleMinutes`。

### ⑤ 新增路由 `POST /api/ks/push`

- 鉴权头 `X-KS-Push-Token`，比对环境变量 `KS_PUSH_TOKEN`
- 支持 `html`（原始 HTML，服务端解析）或 `data`（已解析 JSON）两种载荷

### ⑥ Render 环境变量

| 变量 | 值 | 说明 |
|---|---|---|
| `KS_FETCH_BASE` | 采集器公网地址（不带结尾斜杠） | 配了就回调采集器现抓 |
| `KS_FETCH_TOKEN` | 与采集器 `KS_COLLECTOR_TOKEN` 一致 | 鉴权 |
| `KS_PUSH_TOKEN` | 推送密钥 | 仅主动推送模式需要 |
| `KS_FRESH_MS` | 默认 30 分钟 | 缓存新鲜期 |
| `KS_MAX_AGE_MS` | 默认 12 小时 | 超过就不用旧缓存 |

### ⑦ 本轮修掉的坑

1. **解析整体错位一格** —— 课室名那一格也带 `style="position: relative;"`，只按 style 匹配会把它当成第一个时段格。
   修法：要求格子里必须有 `class="jxxm_div"`。交叉核对 5 个课室 × 21 格与原始 HTML 完全一致
2. **一个格子多种事项类型**（本科 + 博士）—— 新增 `parseTagList()` 拆成 `types` 数组
3. **死锁** —— `getOccupancy` 里采集器失败的 catch 调 `fallbackOccupancy`，后者检查 `inflight.has(start)` 会**等自己** → 永久挂起。
   修法：catch 里先 `inflight.delete(start)` 再调回落
4. **`verify_ks_board.js` 依赖已删除的 `ks_probe.html`** —— 改成自动抓取并缓存 `_ks_fixture.html`
5. **`verify_ks_mp_logic.js` 提取器不认 `function` 声明和 Page 对象方法** —— 三种声明位置都支持
6. **`verify_ks_static.js` 误报「/api/ks/rooms 返回原始 HTML」** —— 原来按固定 3000 字符截取路由，
   把后面 `/api/ks/push` 里读 `req.body` 的代码圈进来了。修法：按**路由边界**截取（到下一个 `app.get(` / `app.post(` 为止）

### ⑧ 本轮新增/修改的测试

- `verify_ks_collector_link.js`：起模拟采集器 → 起后端（`KS_FETCH_BASE` 指向采集器）→ 验证
  `/api/ks/rooms` 返回 `source="collector"`、59 个课室、耗时 971~1006ms；再杀掉采集器验证降级行为
- `verify_ks_static.js` 扩展第 ⑦~⑩ 组：采集器文件齐全、`/fetch`+`/health` 接口、token 鉴权、解析一致性、
  `KS_FETCH_BASE`、source 标记、**死锁防护断言**、前端提示提到「校园网」和 `ks-collector`、新增文件行尾

### ⑨ 部署建议

- 采集器要跑在**校园网内**的机器上（Render 到不了教务系统）
- 用户机器通常没有公网 IP，用 **Cloudflare Tunnel** 之类内网穿透暴露成 HTTPS 地址
- 这是**服务端到服务端**调用，**不需要 ICP 备案**（小程序端不直连教务系统，只读本系统自己的 `/api/ks/rooms`）

## v8.11.2 — 课室入口改为「直达教务系统看板链接」 + 保活失效定位与修复

### ① 课室占用：放弃「服务端代抓」，改成给链接

既然 Render 物理上到不了 CERNET，而两端又都不能直连（网页端 CORS + 混合内容；
小程序端域名白名单 + ICP 备案），最省事也最稳的做法就是**直接把教务系统原看板的链接给同学**：
在谁的设备上打开，就在谁的校园网环境里访问。

- 教务系统看板地址：`http://202.116.92.49/LookKSInfo`

**网页端**（`backend/public/index.html`）

- 侧边栏「11 课室占用」→ 改成 `onclick="openKsBoard(event)"`，新标签页直达看板（右侧带 ↗ 角标）
- 新增 `KS_BOARD_URL` 常量 + `openKsBoard()` 函数
- `ksView` 顶部加一张置顶卡片「打开教务系统课室看板」，说明只在校内网可访问
- `ksErrorHtml()` 的 UNREACHABLE 提示改成「点下面按钮直接打开看板」，并加同款按钮

**小程序端**

- 新建 `miniprogram-member/utils/ks.js`：看板地址 + `copyKsBoardLink()`（复制链接 + toast）
- `pages/profile/profile.wxml`：课室占用卡片 `bindtap` 从 `goRooms` 改成 `openKsBoard`
- `pages/profile/profile.js`：`openKsBoard()` 弹 wx.showModal，
  「复制链接」→ 复制到剪贴板；「系统内查看」→ 进 `pages/rooms/rooms`（备用）
- `pages/rooms/rooms.wxml` + `.wxss`：顶部加 `.ks-link` 卡片 + 「打开看板」按钮
- 内部看板（rooms 页、/api/ks/*、tools/ks-collector）**全部保留**，只是不再是主入口 ——
  以后要是把采集器部署起来，把入口切回去就行

### ② 保活失效：三个原因叠加

**现象**：线上实例反复冷启动。实测 `/api/health` 返回 `uptime: 9`（刚唤醒 9 秒）。

**原因一：GitHub Actions 那条保活从来没运行过。**

- `.github/workflows/keep-alive.yml` **只存在于 `v6.0` 分支**；
- 而 GitHub 的定时 workflow **只读取默认分支（default branch）上的定义**；
- 本仓库默认分支是 `main`，而 `main` 上**根本没有 `.github/workflows` 目录**
  （`GET /contents/.github/workflows?ref=main` → 404，`GET /actions/workflows` → total_count 0）；
- `main` 分支最后一次提交是 2026-06-30，早已不是主力分支。

→ 修法：把这份 workflow 也放到 `main` 分支（本次已准备提交），
或者在 GitHub Settings → Branches 里把默认分支改成 `v6.0`。建议两条都做，互为冗余。

**原因二：本机 Windows 计划任务没注册。**

- 计划任务名 `ShiftSchedulerKeepAlive`，`schtasks /Query` 查不到 → 从来没注册过（或者被清过）
- → 修法：已在本机重新注册（`tools/keepalive/keepalive-run.cmd`，每 10 分钟一次）

**原因三：保活脚本单发一次就判失败。**

- Render 冷启动期间**连接会被直接 reset，而不是挂起**：
  实测第 1 次 TLS 握手前被断开（15.7s），第 2/3/4 次 21 秒左右连接被重置、错误信息为空；
- 老脚本一次失败就放弃 → 要等下一个 10 分钟周期才可能醒；
- → 修法：改成「一轮最多 5 次、间隔 8 秒重试」（`pingRound()`），并加日志文件
  `tools/keepalive/keepalive.log`（只留最近 200 行，写 UTF-8 BOM 让 PowerShell 不乱码）。

**顺带修掉的坑**：

- 计划任务原来拉起的是**常驻** `keepalive.js`，每 10 分钟多一个进程 → 改为 `--once`（跑完就退）
- `keepalive-task.bat` 加 `chcp 65001`，中文不再乱码；改用 `keepalive-run.cmd` 避开 schtasks 的引号转义地狱
- `.gitignore` 加 `tools/keepalive/keepalive.log`

### ③ 本轮改动文件

```
 M .gitignore
 M .github/workflows/keep-alive.yml        加 --retry（冷启动连接会被 reset）
 M backend/public/index.html              入口改外链 + ksView 置顶卡片 + 错误提示加按钮
 M backend/server.js                      版本号 v8.11.1 -> v8.11.2
 M miniprogram-member/pages/profile/profile.js   openKsBoard()
 M miniprogram-member/pages/profile/profile.wxml 入口 bindtap 改 openKsBoard
 M miniprogram-member/pages/rooms/rooms.js       引用 utils/ks + openKsBoard()
 M miniprogram-member/pages/rooms/rooms.wxml     顶部加 .ks-link 卡片
 M miniprogram-member/pages/rooms/rooms.wxss     .ks-link 样式
 M miniprogram-member/utils/version.js     v8.11.1 -> v8.11.2
 M tools/keepalive/keepalive.js            重试 + 日志 + --once
 M tools/keepalive/keepalive-task.bat      chcp 65001 + --once
?? tools/keepalive/keepalive-run.cmd       计划任务入口（避免 schtasks 引号问题）
?? miniprogram-member/utils/ks.js          看板地址 + 复制链接
```

### ④ 测试

- `verify_ks_static.js` 扩展第 ⑪ 组（v8.11.2）：utils/ks.js、profile 入口、rooms 顶部按钮、
  keepalive 重试逻辑、workflow 带 --retry；第 ⑨ 组改成校验「校内网 + 看板按钮」
- `verify_ks_mp_logic.js` 改 `errorTextOf(UNREACHABLE)` 断言（指向「打开教务系统课室看板」）
- `verify_ks_e2e.js` / `verify_ks_collector_link.js`：**课室数量不再写死 59** ——
  教务系统会随学期增删课室（实测 2026-12-09 那周从 59 变 58），改为校验
  「rooms.length >= 50」和「stats.roomCount 与 rooms.length 一致」

### ⑤ 已知遗留

- GitHub Actions 的 schedule 高峰期可能延迟 15~60 分钟，超过 Render 的 15 分钟窗口，
  所以它只是冗余层。**主方案建议用 cron-job.org / UptimeRobot**（每 10 分钟 GET /api/health），
  电脑关了也不影响；本机计划任务作为第二层。
- 本机计划任务依赖这台电脑开机且不睡眠。

## v8.11.3 — cron-job.org 保活任务「自己失效」的机制（已修复）

### ① 现象

cron-job.org 控制台里那条 `Render 保活 - shift-scheduler`（任务 ID **8992835**）：

```
Last execution : 12/05/2026   Failed (HTTP error) (1.15 s)
Next execution : Inactive
```

「Inactive」不是「失败待重试」，而是**任务被停用了** —— 它根本没在跑。

### ② 完整失效链（逐层查出来的）

进 `EDIT` 页（`https://console.cron-job.org/jobs/8992835`）后能读到全部配置：

| 配置项 | 原值 | 说明 |
|---|---|---|
| `Enable job` | **关闭** | ← **Inactive 的直接原因** |
| `Timeout` | **30 秒**（免费版上限，单位固定） | Render 冷启动要 ~50 秒 → 必然超时 |
| `Save responses in job history` | 关闭 | 失败后查不到返回内容，排查困难 |
| `Notify after: execution of the cronjob fails` | 关闭 | 失败了也没人知道 |
| `Notify after: the cronjob will be disabled because of too many failures` | **打开** | 平台**确实有「失败过多自动禁用」机制** |
| `Schedule expires` | 关闭 | 不设过期时间（保持关闭，不会再到期） |

**所以因果链是**：

```
Render 实例冷启动（约 50 秒）
   ↓
cron-job.org 只等 30 秒就断开 → 记一次 Failed (HTTP error)
   ↓
连续失败累计到平台阈值 → 平台自动把 Enable job 关掉
   ↓
任务变成 Inactive → 再也不执行
   ↓
Render 没人访问 → 一直冷启动 → 下次再失败（死循环）
```

### ③ 修法（已在 2026-12-18 执行并验证）

在 cron-job.org 的 `EDIT` 页里：

1. `Enable job` → **打开**（关键）
2. `Save responses in job history` → **打开**（以后失败能查到返回内容）
3. `NOTIFICATIONS` 页签 → `execution of the cronjob fails` → **打开**（Notify after = 1 次）
4. `execution of the cronjob succeeds after it failed before` → **打开**
5. `Schedule expires` → 保持**关闭**（不设过期，避免再到期）
6. `SAVE`

验证结果：

- 列表页 `Next execution` 从 `Inactive` 变成 `Today at 7:50:00 PM`
- `TEST RUN` → **200 OK，797 ms**，返回
  `{"ok":true,"time":"2026-12-18T11:47:15.890Z","version":"v8.11.0","db":"mongo","uptime":1985}`

### ④ 结论：cron-job.org 这条链路不能单独扛

- 免费版 `Timeout` 上限 30 秒，**盖不住 Render 约 50 秒的冷启动**；
- 冷启动一旦发生，这次执行必失败，失败累积又会触发自动禁用；
- 所以它只能当**冗余层**：只要另外两条链路（本机计划任务 / GitHub Actions）把实例焐热，
  它每次执行都是秒回 200，永远不会失败、永远不会被自动禁用。
- 现在还开了「失败即通知」，万一真断了会邮件提醒，不再是悄无声息地失效。

### ⑤ 本次顺手做的 git 修复

`main` 分支原来只有一个 `public/index.html`（2026-06-30 的提交），全部代码都在 `v6.0` 上。
这导致两件事：

1. GitHub 默认分支看不到完整代码；
2. **GitHub 的定时 workflow 只读默认分支** → `.github/workflows/keep-alive.yml` 形同虚设。

修法：`git checkout main && git reset --hard v6.0`，两个分支内容完全一致（136 个文件）。
推上去后默认分支就是完整代码，Actions 定时任务也会真正开始跑。

### ⑥ 操作 cron-job.org 时的坑

- 控制台是 Next.js 单页应用，**必须走内置浏览器或能正常渲染的浏览器**；
  本机 Edge 走 Clash 代理时，点 `EDIT` 后路由跳到 `/jobs/8992835` 但**页面全白**（SPA 渲染失败），
  刷新、新开标签页都无效；
- MUI 的开关是隐藏的 `<input class="MuiSwitch-input">`，语义树里没有名字，
  需要用 `run_script` + `page.evaluate` **读**出各开关的 `checked` 和 `getBoundingClientRect()`，
  再按坐标点击（`page.evaluate` 只读，改动一律走正常 click）；
- 语义查询里能直接拿到按钮 ref 的有 `EDIT` / `SAVE` / `TEST RUN` / `START TEST RUN`；
- `TEST RUN` 会弹二次确认框（并提示会把来源 IP 放进 `X-Forwarded-For`）。

## v8.12.0（2026-12-25）连续两班合并

### 背景

成员今天被排了「14:30-16:00 + 16:00-17:30」这种两班连排时，旧实现有三个问题：

1. 今日班次列表显示成两条，16:00 要**再签到一次**；
2. 16:00 那个衔接时刻会**同时**收到「签退提醒(pm1)」和「签到提醒(pm2)」两条微信；
3. 用户诉求：合并成一条、只签到一次签退一次、中间不打扰、**评价仍然按班次分开**、
   评价区展示「离自己最近的一次值班」。

### 判定规则：什么叫「连续」

只看 `SLOT_STANDARD_WINDOWS` 的**无缝衔接**（前班 `endMin === 后班 startMin`），
不用 gap 容差 —— 两组：

| 合并段 | 班次 | 时间 |
|---|---|---|
| `seg-am1-am2` | am1 + am2 | 8:00-12:00 |
| `seg-pm1-pm2` | pm1 + pm2 | 14:30-17:30 |

**只有当这两班都在该成员当天排班里时才合并**（`getMemberDutySegments`），
否则按单班处理（原来就是一个班一个班打卡）。

### 数据模型：签到记首班、签退记末班

合并后一段只有一条签到、一条签退，所以 slotId 要分开记：

- 签到记录 `slotId = 段首班`（pm1）
- 签退记录 `slotId = 段末班`（pm2）

**坑**：`hasCheckoutForCheckin` 原来要求 `out.slotId === in.slotId`，
不放宽的话签到永远闭合不了、状态卡在「值班中」。
→ 改成「同段内（`isSameSlotSegment`）也算闭合」。

### 工时：后一班不能丢

`calculateMemberWorkTime` 里 `pairSlotIds` 原来只取 **in 记录的 slotId**，
合并后会退化成单 slot 分支 → 封顶 1.5h，**pm2 的 1.5h 直接丢掉**。
→ 改成 `in 的 slotId + out 的 slotId` 取并集，走多 slot 重叠计费：
14:30→17:30 = pm1 1.5h + pm2 1.5h = **3h**。

「只签到没签退」的估算分支同理：合并段按整段估算，否则会漏后一班。

### 段级状态与窗口

`getMemberTodayStatus` 新增 `segments`（段级，打卡用），
`shifts`（逐 slot，评价用）保留不动，另外给 `shifts` 补上 `startMin/endMin`。

| 窗口 | 单班 | 合并段 |
|---|---|---|
| 签到 | 该 slot 自己的窗口 | 首班开始前 15 分钟 ~ 末班结束 |
| 签退 | 该 slot 自己的窗口 | **末班开始后 15 分钟** ~ 末班结束后 1 小时 |

签退窗口取「末班开始后」而不是「首班开始后」，
是为了防止成员在 14:45 就把整段签退掉、白丢后一班。

### 早退可改签

合并段中途签退（out 时间 < 段结束）时，段状态仍是「值班中」，
下班可以**再签一次** —— 第二次签退会把已有 out 记录的时间改掉，而不是新增一条。
（单班仍保持原行为：签过就是签过了。）

### 提醒：段级发

`runAttendanceReminderTick` 从「逐 slot」改成「逐成员值班段」：

- 签到提醒 → 只在**整段开始前**发一条（记首班 slotId）
- 签退提醒 → 只在**整段结束后**发一条（记末班 slotId）
- **两班衔接的那个时刻一条都不发**（原来会同时收到签退 + 签到两条）

单班成员的行为完全不变（对照组：单班成员在衔接时刻照常收到 pm1 的签退提醒）。

### 小程序端

- `pages/index/index.js`：
  - `loadToday` 取 `data.segments` 渲染「今日班次」（合并成一条，显示 14:30-17:30）；
    后端还没上线时用 `segmentsFromShifts` 按单班兜底，不影响功能。
  - 大圆钮状态改用段级状态算。
  - `loadRating`：评价目标改成「**离现在最近的一次值班**」
    （今天有多班时按时间距离最近，最近那班还没评价就优先评它）；
    下面加一条 `ratingOptions` 切换条，两班连排时评价依旧分开。
- `pages/index/index.wxml` / `index.wxss`：今日班次按段渲染 + 评价切换条样式。

### 网页端

网页端「我的班次」是**排班列表**（换班/选班都按单班），打卡页又在维护期，
所以**网页端不改** —— 段级合并只作用在小程序打卡与微信提醒上。

### 测试

新增 `verify_v8120_merged.js`（36 项断言，用假时钟分 4 个阶段跑）：
14:30 整段开始 / 16:00 衔接时刻 / 16:20 早退 / 17:30 整段结束。

假时钟用 `--require` 预加载，`Date.now()` 从 `FAKE_CLOCK_FILE` 读时间戳，
所以一次运行里可以随时改「现在」。

```
node --require fakeclock_v8120.js backend/server.js
```

全量回归 24 个脚本全绿。
