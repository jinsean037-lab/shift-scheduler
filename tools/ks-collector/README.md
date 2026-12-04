# 课室占用采集器（v8.11.1）

把学院教务系统的**课室占用看板**接入排班系统，让助理能直接查哪天哪个教室空着。

## 为什么需要这个采集器

教务系统地址是 `http://202.116.92.49`（属于中国教育和科研网 CERNET）。实测：

| 出口 | 结果 |
|---|---|
| 校园网内的电脑 | ✅ 4.5~9.5 秒抓到 400KB |
| Render（境外云） | ❌ `UNREACHABLE`，25 秒超时 |

**Render 在境外，物理上访问不到 CERNET** —— 这不是配置问题，调参换 URL 都解决不了。

两端也不能自己直连：

- **网页端**：浏览器 `fetch` 被 CORS 拦（教务系统没有 `Access-Control-Allow-Origin` 响应头）；
  `iframe` 也行不通——排班系统页面是 HTTPS，嵌 HTTP 的 iframe 属于**混合内容**，浏览器直接拦截。
- **小程序端**：`wx.request` 只能请求**已备案的 https 域名**，不能用 IP；
  `web-view` 的业务域名同样要 ICP 备案，`.onrender.com` 备不了案。

所以必须有一台**在校园网内**的机器来抓。这个采集器就是它。

## 两种工作模式

### ① 被调用现抓（推荐，符合「有人看时才现抓」）

采集器起一个 HTTP 服务。线上服务器（Render）收到课室查询请求时，**反过来调采集器**，
采集器当场去教务系统抓一次再返回。数据永远最新，且**不需要任何定时任务**。

```
Render 收到查询 → 回调采集器 → 采集器现抓教务系统 → 返回 → Render 缓存并应答
```

### ② 主动推送（备用）

采集器每 N 分钟抓一次，`POST` 到 Render 的 `/api/ks/push`。适合采集器所在机器
不方便被 Render 回调的情况（比如只在内网、无法暴露公网地址）。

两种模式可以同时开。

## 快速开始

### 1. 在校园网内的机器上启动采集器

```powershell
# 先测一下能不能抓到
node tools/ks-collector/collector.js --once

# 起服务（等线上服务器来调）
node tools/ks-collector/collector.js
```

Windows 上双击 `collector-task.bat` 也可以（先改里面的配置）。

### 2. 把采集器暴露给 Render

采集器默认只监听 `127.0.0.1:8787`，需要让 Render 能访问到。用 Cloudflare Tunnel
之类的工具把本机端口映射成一个 HTTPS 地址即可：

```powershell
$env:KS_LISTEN_HOST = "0.0.0.0"
$env:KS_LISTEN_PORT = "8787"
$env:KS_COLLECTOR_TOKEN = "你的密钥"
node tools/ks-collector/collector.js
```

> 注：这是 **server-to-server** 调用（Render → 采集器），不是给微信小程序用的，
> 所以**不需要 ICP 备案**，用 Cloudflare Tunnel 的临时域名就行。

### 3. 在 Render 上配置环境变量

| 变量 | 值 | 说明 |
|---|---|---|
| `KS_FETCH_BASE` | 采集器的公网地址 | 如 `https://xxx.trycloudflare.com`（不带结尾斜杠） |
| `KS_FETCH_TOKEN` | 和采集器的 `KS_COLLECTOR_TOKEN` 一致 | 鉴权 |
| `KS_PUSH_TOKEN` | 采集器的推送密钥 | 只在用「主动推送」模式时需要 |

配完 `KS_FETCH_BASE` 后，Render 上**不需要任何出网到教务系统的能力**。

## 接口

### 采集器（本机）

| 接口 | 说明 |
|---|---|
| `GET /health` | 健康检查 |
| `GET /fetch?starttime=YYYY-MM-DD` | **现抓**：当场去教务系统抓那一周，返回解析后的 JSON |

需要带 `X-KS-Token` 头（或 `?token=`），值等于 `KS_COLLECTOR_TOKEN`。

> 同一周的数据在 `KS_COLLECTOR_TTL_MS`（默认 2 分钟）内会复用本机缓存，
> 免得多人同时查看时反复压教务系统。窗口很短，体感上仍然是现抓。
> 设成 `0` 即可完全禁用本机缓存。

### 线上服务器（Render）

| 接口 | 说明 |
|---|---|
| `GET /api/ks/rooms?date=&building=&free=1` | 主接口。`building` 按楼过滤，`free=1` 只返回整周全空闲的课室 |
| `GET /api/ks/buildings?date=` | 楼名列表 |
| `POST /api/ks/refresh` | 清缓存重抓 |
| `POST /api/ks/push` | 接收采集器主动推送（`{weekStart, html}` 或 `{weekStart, days, buildings}`） |

`/api/ks/rooms` 的响应里 `source` 字段标明数据来源：

| source | 含义 |
|---|---|
| `collector` | 来自校园网采集器（正常情况） |
| `direct` | Render 自己抓的（只有 Render 能出网到 CERNET 时才可能） |
| `stale` | 用的旧缓存（采集器可能停了） |

## 常见问题

**Q：采集器要一直开着吗？**
「被调用现抓」模式下，采集器必须开着（Render 要能回调它）。
可以用 Windows 计划任务设成「计算机启动时」自动运行。

**Q：电脑关机了怎么办？**
那时会回落到 Render 自己抓（境外抓不到）→ 报 `UNREACHABLE`，
前端会提示「暂时读不到课室占用数据」。
如果采集器之前推过数据，会用缓存并标注为 `stale`。

**Q：教务系统改版了怎么办？**
会返回 `PARSE_FAILED`，前端提示「课室数据格式有变化」。
把截图发我，我来适配解析规则。
