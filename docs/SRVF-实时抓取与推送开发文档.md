# SRVF 活动聚合：从论坛抓取到 WxPusher App 推送 · 开发文档

> 面向项目维护者（不需要专业后端背景）。目标是把「页面为什么能实时刷新」「WxPusher App 为什么能收到新帖通知」讲清楚，并给出每个文件、每个工具、每个参数的作用。

---

## 0. 一句话总览

把 **深圳公益救援志愿者联合会论坛（srvf.cn）活动版块** 的帖子，实时翻译成结构化活动数据展示在 `https://bd7ovy.github.io/srvf-activities/`，并在出现新帖时，通过 **Cloudflare Worker 每 5 分钟自动推送到 WxPusher App**。

整条链路分成三条独立的工作：

| 链路 | 谁触发 | 解决什么问题 | 时效 |
|---|---|---|---|
| **A. 页面实时刷新** | 用户打开 / 点击刷新按钮 | 浏览器直接看到论坛最新活动 | 打开即最新，刷新绕过缓存 |
| **B. 新帖 WxPusher App 推送** | Cloudflare Cron 定时器 | 不用打开页面也能知道所有新增活动（含事后补发的已结束帖） | 约 5 分钟内 |
| **C. 静态快照（兜底）** | GitHub Actions | 定时把数据存成 JSON 提交进仓库 | 几小时一次，仅作兜底 |

---

## 1. 为什么这件事不简单：四个客观障碍

源论坛是一个运营多年的老站，它同时具备以下四个特点，导致浏览器**不能直接抓**：

1. **纯 HTTP**：`http://www.srvf.cn`，没有 HTTPS，也没有被 Cloudflare 反代。
2. **GBK 编码**：中文页面是 GBK/GB18030，不是网页通用的 UTF-8，直接按 UTF-8 读会乱码。
3. **没有 CORS 响应头**：浏览器的同源策略会拦住跨域请求，即使能连上也无法读取返回内容。
4. **慢且抖动**：实测列表页偶尔 30 秒超时、详情页 15～25 秒才返回，还经常 `Network connection lost`。

另外还有一个平台级坑：**GitHub Actions 免费版的定时任务（`schedule`）不可靠**。实测计划每 20 分钟一次，实际执行间隔却经常 4～10 小时，甚至连续跳过十几个计划点。因此「20 分钟内推送」不能靠 Actions 兑现，真正可靠的触发源是 Cloudflare Worker 的 Cron（每 5 分钟准点跑）。

---

## 2. 一图看懂全链路

```text
                        ┌────────────────────────────────────────────────┐
                        │  源站：http://www.srvf.cn（纯 HTTP / GBK）      │
                        │  活动列表 forumdisplay&fid=45                  │
                        │  帖子详情 viewthread&tid=数字                  │
                        └───────┬────────────────────────────┬───────────┘
                                │ 链路 A：加浏览器请求头抓取   │ 链路 B：串行抓取
                                │ GBK → UTF-8，缓存 300s      │ 20s 超时 + 2 轮重试
                                ▼                            ▼
┌──────────────────────────────────────────────┐   ┌───────────────────────────────────────────┐
│  Cloudflare Worker · srvf-api.bd7ovy.qzz.io   │   │ 同一个 Worker 的 Cron（每 5 分钟）          │
│  · 白名单：只放行活动列表 / 帖子详情           │   │  1. 扫活动列表，提取 normalthread_(tid)   │
│  · 补 CORS 头 + X-Decoded / X-Fetched-At     │   │  2. 筛出 tid > 19770 且不在 KV 的新帖     │
│  · Cache API 边缘缓存，Cron 预热             │   │  3. 串行抓详情并解析标题/时间/地点/正文   │
│  · 前端带 fresh=1 时绕过缓存直抓             │   │  4. POST WxPusher 极简推送 SPT           │
└───────┬───────────────────────────┬──────────┘   │  5. 成功才把 tid 写入 KV 去重             │
        │ 首选                       │ 降级兜底      └──────────────────┬────────────────────────┘
        ▼                           │                                  ▼
┌────────────────────────────┐       │                     ┌────────────────────────────┐
│ 浏览器 index.html + live.js │◄──────┤                     │ WxPusher App · 极简推送消息  │
│ · 解析 HTML → 活动卡片      │       ├─ 公共 CORS 代理      │ 标题 + 时间地点类型 + 链接   │
│ · 排序 / 我的报名 / 到顶到底 │       ├─ JSONP 专属代理      └────────────────────────────┘
└────────────────────────────┘       └─ 静态 JSON
        ▲
        │ 静态数据兜底（链路 C）
┌───────┴──────────────────────────────────────────────────────────────┐
│ GitHub Actions update.yml（约每 20 分钟，高峰会延迟）                  │
│  scrape.py → data/activities.json（仅静态快照，不定时推送）            │
│  git commit & push → GitHub Pages 更新                               │
└──────────────────────────────────────────────────────────────────────┘
```

**关键认知**：页面刷新按钮和 WxPusher App 推送是**两件独立的事**。点刷新只让浏览器经 Worker 去拉论坛；推送是 Worker 背后的 Cron 定时检测并主动发送，两者时间上可能恰好重合，但没有因果关系。

---

## 3. 链路 A 详解：页面如何做到实时刷新

### 3.1 浏览器为什么需要代理

浏览器里的 `fetch('http://www.srvf.cn/...')` 会被两道墙挡住：一是混合内容/跨域限制，二是响应没有 `Access-Control-Allow-Origin`。所以需要一个「中间人」先去抓，再以合规形式交给浏览器。这个中间人就是 Cloudflare Worker。

### 3.2 Worker 代理做了什么

代码在 `bd7ovy.github.io/cloudflare-worker/srvf-api/worker.js`，部署域名 `https://srvf-api.bd7ovy.qzz.io`：

1. **白名单安全校验**：只接受 `url=http://www.srvf.cn/forum.php?mod=forumdisplay&fid=45` 和 `url=...&mod=viewthread&tid=数字`，其余一律 `403 forbidden`。这样 Worker 不会被当成任意网站的中转代理滥用。
2. **伪装成正常浏览器**：带上 `User-Agent`、`Accept-Language: zh-CN`、`Referer: http://www.srvf.cn/`、`Accept-Encoding: identity`、`redirect:'follow'`。实测少了这些头，源站会返回 0 字节或拒绝连接。
3. **编码转换**：`new TextDecoder('gbk').decode(await upstream.arrayBuffer())`，把 GBK 字节流转成 UTF-8 字符串。
4. **补 CORS 头**：返回 `Access-Control-Allow-Origin: *`、`X-Decoded: utf-8`、`X-Fetched-At: <北京时间>`、`X-Cache: HIT/MISS`。
5. **边缘缓存**：用 Cloudflare Cache API 缓存 300 秒（5 分钟），响应头 `Cache-Control: public, max-age=300`。Cron 每 5 分钟预热列表 + 最新 3 帖详情，所以用户打开页面常常直接命中缓存、秒开。
6. **强制实时**：前端点击刷新时加 `&fresh=1`，Worker 跳过缓存直抓源站并覆盖缓存，同时把真实抓取时间通过 `X-Fetched-At` 传回页面显示。

### 3.3 前端的四级降级

`scripts/live.js` 里定义了按顺序尝试的代理列表 `PROXIES`：

1. **Cloudflare Worker**（首选，`srvf-api.bd7ovy.qzz.io`）—— 稳定、带 CORS、GBK 已转码。
2. **公共 CORS 代理**（`api.allorigins.win/raw`、`api.codetabs.com`、`allorigins/get`）—— Worker 不可用时顶上，稳定性看第三方心情。
3. **WorkBuddy 专属 JSONP 代理**（`srvf-live-proxy.app.workbuddy.host`，用 `<script>` 回调绕过 CORS）—— 早期兜底方案，分享链接含 sharecode 不公开。
4. **仓库静态数据** `data/activities.json` —— 全部网络路径失败时的最后保底，页面仍可浏览（只是可能滞后）。

### 3.4 解析规则（前后端保持一致）

论坛是 Discuz! 架构，HTML 结构固定，因此用正则解析：

- **识别帖子**：列表页 `<tbody id="normalthread_(\d+)">`，括号内就是 `tid`（帖子唯一编号）。带 `activitysmall` 标记的是活动帖。
- **活动字段**：详情页 `<div class="act pbm cl">` 之后 6000 字符窗口内的 `<dt>键</dt><dd>值</dd>`，取「开始时间 / 活动时间 / 活动地点 / 集合地点 / 活动类型」。
- **绝对时间**：Discuz 会把近期时间显示成「昨天 19:00」之类的相对时间，真实时间藏在 `<span title="2026-12-27 19:00">` 里，解析时优先取 `title`。
- **正文摘要**：找 `<td class="t_f" id="postmessage_\d+">`，再用**嵌套深度配对**（`extractTdBody`）取完整的 `</td>`。为什么不用非贪婪正则？因为活动帖正文里常嵌着另一张表格，非贪婪会在内层第一个 `</td>` 处提前截断，导致 tid=19764 这类帖子丢失表格和后续正文。若取到的片段里还有第二层同名 `t_f`，则再向里取一层（活动插件结构）。摘要上限 1200 字，推送里截 120 字。
- **清理干扰**：去掉 `<i class="pstatus">`（「本帖最后由…编辑」提示）、脚本/样式标签，HTML 实体还原后再压缩空白。

---

## 4. 链路 B 详解：新帖如何自动推到 WxPusher App

这一段全部在同一个 Worker 的 `scheduled()` 里完成，由 Cloudflare Cron 每 5 分钟触发一次（Cron 表达式 `*/5 * * * *`，在 Dashboard 上显示为 `Every 5 minutes`；显示的下次运行时间是 **UTC**，比北京时间慢 8 小时）。

### 4.1 六步流程

1. **抓列表**：`fetchAndCache(LIST_URL, tries, timeoutMs, true)`，**缓存优先**（TTL 300s 内不重复打源站），Miss 时带 15s 超时 + 1.5s 退避重试；源站连续失败时自动进入退避降级（1 轮、12s、5~30 分钟）。
2. **挑出新帖**：正则提取第一页所有 `tid`，过滤条件为
   `tid > BASELINE_MAX_TID (19770)` **且** `tid` 不在 KV 的 `pushed_tids` 中，单次最多取 3 条（`MAX_PUSH_PER_CRON = 3`）防止限流和超时。
   - `19770` 是 2026-12-25 启用 Worker 推送时的论坛最大 tid，作为**历史基线**，避免一上线就把几百条老帖全推一遍。
3. **按需串行抓详情**：`PREWARM_DETAILS = 0`，**无新 tid 时完全跳过详情抓取**（日源站请求从约 1,152 降到约 288，约降 75%）；仅当有新 tid 时把待推送 tid 合并去重、逐个串行抓取并复用缓存。每次 15s 超时、失败 1.5s 后退避重试，最多 2 轮，失败打印真实错误原因。
4. **解析成消息**：`parseDetail()` 得到标题、发帖人、发帖时间、活动时间/地点/类型、120 字简要、原帖链接；`buildMessage()` 拼成 WxPusher App 消息卡片，并附带「查看活动原帖」与「打开活动汇总页」两个链接。
5. **POST WxPusher（多人接口）**：同时支持 WxPusher 两种官方接口，可单选或同时启用——① `WXPUSHER_SPT` 填 1~10 个 SPT（逗号/空格/换行分隔），1 个用 `spt`、多个用 `sptList` 一次批量 POST `/api/send/message/simple-push`；② `WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`（多个 UID）和/或 `WXPUSHER_TOPIC_IDS`（多个主题 ID），POST `/api/send/message` 群发，带 `contentType: 2`、`verifyPayType: 0`。顶层 `code === 1000` 且每个目标明细 `code === 1000` 才算受理成功；所有配置目标全成功才写 KV。
6. **写 KV 去重与退避**：只有推送成功的 tid 才 `pushed.add(tid)` 并写回 `SRVF_STATE` KV 的 `pushed_tids`；**详情抓取或推送失败不写 KV**，下一轮 Cron 自动重试。源站连续失败写入 KV `fail_state`，随后 5/10/20/30 分钟内降为 1 轮重试 + 12s 超时，成功一轮后清零；退避不影响新帖检测与推送。

### 4.2 为什么推送不需要 GitHub Actions

原来的 `notify.py` + `data/push_queue.json` 仍在仓库里，仅保留为手动测试入口（可在 Actions 页面勾选「发送一条 WxPusher 测试推送」），**定时 workflow 已不再调用 `notify.py`**。有两个原因：

1. Actions 免费版 cron 延迟严重：tid=19772 发于 12-25 10:11，而线上最后一次 Actions 抓取停在 09:03，5 个多小时没跑，新帖根本没进入 `activities.json`，自然无从推送。
2. **双推送源各自去重会造成重复推送**：Worker 用 KV `pushed_tids` 去重、Actions 用 `data/push_queue.json` 去重，两边互不通气。12-25 夜间 23:32 的事故即因此发生——白天 Worker 已推 19771~19774，夜间 Actions 补跑时 `activities.json` 仍停在 19770，于是把同样 4 条全量重推一遍。此后定时链路只做静态快照，推送统一归 Worker。

迁到 Worker 后，检测、抓取、推送、去重全部在 Cloudflare 边缘一次完成，不依赖仓库文件更新，实测 **15:27:24 成功推送 tid=19772**（就是那条「20261227 元旦演习通信方案商讨」）。

### 4.3 凭证与隐私边界

| 凭证 | 存放位置 | 用途 |
|---|---|---|
| `WXPUSHER_SPT` | Cloudflare Worker → 设置 → 变量和机密（勾「密钥」） | Worker Cron 推送，代码里只读 `env.WXPUSHER_SPT` |
| `WXPUSHER_SPT` | GitHub 仓库 Secrets | `notify.py` 仅手动测试推送时读取 |
| `SRVF_STATE` | Cloudflare KV 命名空间 | 存 `pushed_tids` 已推 tid 数组 |

公开页面、公开仓库代码、公开日志里**都没有任何 SPT / UID / sharecode / 真名 / 定位**。Worker 也不提供任何可供外部 HTTP 请求触发推送的入口——只能由 Cron 触发。

---

## 5. 链路 C：GitHub Actions 静态快照（历史与兜底）

`BD7OVY/srvf-activities` 仓库里的 `.github/workflows/update.yml`：

- `schedule: '*/20 * * * *'` + `workflow_dispatch` 手动触发（带 `test_push` 开关）。
- 步骤：`actions/checkout@v4` → `python3 scripts/scrape.py`（只扫列表前 3 页、增量抓新 tid、未结束活动每 6 小时重抓、结束超 90 天归档剔除）→ `git commit & push` 更新 `data/activities.json`、`scripts/state.json`、`data/push_queue.json`，触发 GitHub Pages 更新。
- `notify.py` 加了 `if: ${{ inputs.test_push }}`：只在手动勾选测试开关时执行 `--test`，**定时运行不推送**，避免与 Worker 重复发消息。
- 统一用 `CN_TZ = timezone(timedelta(hours=8))` 输出北京时间 ISO，修复了早期 Actions runner 为 UTC 导致时间错 8 小时的问题。

它现在的定位是：**给页面提供一份永远可用的静态 JSON 兜底**，并保留手动测试推送的能力；实时通知与去重统一由 Worker 负责。

---

## 6. 用到的工具与网站清单

| 名称 | 类型 | 在本项目里的角色 |
|---|---|---|
| `http://www.srvf.cn` | 源网站（Discuz! 论坛） | 活动版 `fid=45` 是唯一数据源；纯 HTTP + GBK + 无 CORS |
| GitHub / GitHub Pages | 代码托管 + 静态托管 | 存放 `srvf-activities` 页面与静态 JSON，发布 `bd7ovy.github.io` |
| GitHub Actions | 定时任务 | 每 20 分钟跑 Python 抓取与提交（现为兜底）， Secrets 存凭证 |
| Cloudflare Workers | 边缘计算 | `srvf-api`，承担转码代理、CORS、缓存、新帖检测与推送 |
| Cloudflare KV | 键值数据库 | `SRVF_STATE` 存已推送 tid，实现跨次运行去重 |
| Cloudflare Cron Triggers | 定时器 | `*/5 * * * *`，每 5 分钟唤醒 Worker 预热 + 检测 + 推送 |
| Cloudflare Cache API | 边缘缓存 | TTL 300s，承接页面秒开与 `fresh=1` 强制刷新 |
| `bd7ovy.qzz.io` | 自有域名（Cloudflare DNS） | 绑定 `srvf-api.bd7ovy.qzz.io`；`workers.dev` 在大陆常被墙，故用自有域 |
| WxPusher | 第三方推送服务 | 极简推送 `sptList`（最多 10 个 SPT）+ 标准推送 `appToken`/`uids`/`topicIds`，支持多人送达 WxPusher App |
| Python 3 标准库 | 开发语言 | `scrape.py`、`notify.py`，只用 `urllib/re/json/html/pathlib`，Actions 免装依赖 |
| JavaScript（Worker / 浏览器） | 开发语言 | `worker.js`、`live.js`，正则解析 + fetch + Cache API |
| Node.js | 本地验证 | 用真实论坛 HTML mock 模拟 Cron，验证解析、去重与消息格式 |
| Cloudflare Dashboard / Observability | 运维界面 | 配 Secret、建 KV、看 Cron 日志（日志有摄取延迟且时间戳为 GMT+8） |

---

## 7. 关键文件地图

| 文件 | 位置 | 作用 |
|---|---|---|
| `worker.js` | `bd7ovy.github.io/cloudflare-worker/srvf-api/` | **当前核心**：代理 + 预热 + 新帖检测 + WxPusher 推送，线上实际运行的就是它 |
| `wrangler.jsonc` / `README.md` | 同上 | Wrangler 配置（含 KV 绑定占位与 Cron）与运维说明 |
| `index.html` | `srvf-activities/` | 活动汇总页：蓝色主题、排序、顶部提示、到顶/到底、「我的报名」 |
| `scripts/live.js` | `srvf-activities/scripts/` | 浏览器端实时抓取、解析、四级降级、`fresh=1` 刷新 |
| `scripts/scrape.py` | 同上 | Python 抓取器（Actions 用），含 `extract_td_body` 深度配对 |
| `scripts/notify.py` | 同上 | Actions 侧手动测试推送脚本（支持多人），定时运行已禁用 |
| `.github/workflows/update.yml` | `srvf-activities/.github/workflows/` | Actions 定时任务定义 |
| `data/activities.json` | `srvf-activities/data/` | 静态活动数据快照（页面兜底） |
| `data/push_queue.json` / `scripts/state.json` | 同上 | Actions 侧推送队列/基线、详情缓存状态 |
| `SRVF-实时抓取与推送开发文档.md` | `srvf-activities/docs/` | 本文档 |
| `srvf-worker-部署教程.html` | `E:\workbuddy\` | Dashboard 纯鼠标部署教程，内嵌一键复制的完整 `worker.js` |

---

## 8. 关键参数速查

| 参数 | 值 | 含义 |
|---|---|---|
| `TTL` | `300` 秒 | Worker 缓存有效期，与 Cron 周期一致 |
| Cron | `*/5 * * * *` | 每 5 分钟预热 + 检测 + 推送 |
| `PREWARM_DETAILS` | `0` | 无新 tid 时不预热详情，节省约 75% 源站请求 |
| `MAX_PUSH_PER_CRON` | `3` | 单次 Cron 最多推 3 条新帖 |
| `BASELINE_MAX_TID` | `19770` | 启用推送时的历史基线，只推更大的 tid |
| `KV_KEY` | `pushed_tids` | KV 里存已推送 tid 数组的键名 |
| 源站超时 / 重试 | `15s` / `1.5s` 退避 × `2` 轮 | 详情串行；连续失败时 KV `fail_state` 触发 5~30 分钟退避（1 轮 / 12s） |
| `CONTENT_MAX` | `1200` 字 | 活动详情正文摘要上限；推送消息摘要 120 字 |
| 推送接口 | `.../simple-push` 与 `/api/send/message` | 多人：`sptList` 或 `appToken`+`uids`/`topicIds`，`contentType: 2`，凭证仅从 env 读取 |
| 前端节流 | `60s` / `MAX_DETAILS=6` | 手动刷新冷却 60 秒，单次实时同步最多抓 6 条详情（并发 3） |

---

## 9. 演进史：为什么最终长成这样

1. **最初**：Python 定时抓论坛 → 生成 `activities.json` → GitHub Pages 展示。问题是页面刷新读的是静态 JSON，且 Actions 延迟、时间用了 UTC。
2. **加实时刷新**：浏览器端 `live.js` 直接经公共 CORS 代理抓论坛，但公共代理不稳定；改做 WorkBuddy 专属 JSONP 代理，分享链接含 sharecode 不便公开。
3. **上 Cloudflare Worker**：自建转码代理（白名单 + GBK→UTF-8 + CORS + Cache API），Cron 每 5 分钟预热，点击刷新 `fresh=1`。期间修过 `workers.dev` 不可达（绑自有域）、0 字节响应（补齐浏览器请求头 + `redirect:'follow'`）、tid=19764 表格截断（改 `<td>` 深度配对）。
4. **修推送**：tid=19772 发帖后 Actions 5 小时多未运行，证明免费版 cron 不可靠。于是把「新帖检测 + WxPusher 推送 + KV 去重」合并进 Worker 的 5 分钟 Cron。
5. **修源站抖动**：首次部署后日志出现 `详情抓取失败 tid=19772/19773: Network connection lost`，改为详情串行 + 20s 超时 + 2 轮重试 + 打印真实错误。
6. **验收通过**：2026-12-25 15:27:24 收到 tid=19772 推送，标题、时间、地点、类型、发帖人、简要、原帖与汇总页链接均正确。
7. **保留全量新增 tid 推送**：tid=19773 是 12-25 补发的已结束活动（活动时间 2026-12-22 11:09），网页端默认「待参加」视图会隐藏它（点「全部」可见），但已推送到 WxPusher App。按用户要求，推送端**不做活动时间过滤**，所有新增 tid 一律推送，避免漏看事后补发的活动；两边定位不同：网页端默认看待参加，推送端负责不漏任何新帖。
8. **源站节能与多人推送**：实测 srvf.cn 为 IIS + WAF 动态页（`no-store`、每次新 saltkey、列表 76KB/详情 56KB、串行中位 4~5s），5 分钟频率约 0.013 req/s 不会压垮源站，但原实现每轮固定重抓 3 条详情且未读缓存。改为缓存优先 + 无新帖跳过详情 + 失败退避（15s/1.5s）+ 前端 60s 冷却与 `MAX_DETAILS=6`；同时将单 SPT 扩展为官方 `sptList`（最多 10 人）与 `appToken`+`uids`/`topicIds` 标准多人接口，Actions 侧 `notify.py` 同步支持。
9. **消除双推送源重复（12-25 夜间事故）**：Worker 白天已推 19771~19774，Actions 23:26 延迟补跑时 `data/activities.json` 仍停在 19770，其 `notify.py` 按自己的 `push_queue.json` 去重，于 23:32 把同样 4 条重推一遍。根因是两条链路各自维护去重状态；修复为 `update.yml` 的 `notify.py` 步骤加 `if: ${{ inputs.test_push }}`，定时只做静态快照，推送与去重只留 Worker 一处。

---

## 10. 排错速查（看 Cloudflare 日志）

| 日志关键字 | 含义 | 处理 |
|---|---|---|
| `未配置 WxPusher 收件人（SPT 或 appToken+UID）` | 没配 Secret 或误勾成普通「变量」 | Dashboard → 设置 → 变量和机密，确认变量名与勾了「密钥」 |
| `推送目标：SPT×N，UID×N，Topic×N` | 多人目标已生效（凭证值已脱敏） | 正常；N 为本次送达的目标数量，最多 10 个 SPT |
| `未绑定 SRVF_STATE KV，跳过新帖推送` | KV 未建或未绑定到**生产**环境 | 先在 存储/Storage → KV 建命名空间，再回 设置 → 绑定 添加 `SRVF_STATE`，最后点「部署」 |
| `预热完成：列表 + 0/0 条详情，无新帖` | 最新节能版正常：无新帖不抓详情 | 无需操作 |
| `预热完成：列表 + N/M 条详情` | 有新 tid 时按需抓详情，N/M 为成功数 | 若 N < M 看下方「详情抓取失败」 |
| `退避 5/10/20/30 分钟（降低重试）` | 源站连续失败，已自动降级保护 | 正常；成功后下一轮自动清零恢复 |
| `预热完成：列表 + 3 条详情`（无斜杠且预热 3 条） | 旧版代码 | 复制最终版 `worker.js` 覆盖部署一次 |
| `详情抓取失败 tid=...：<原因>` | 源站慢或断连，失败不写 KV | 等下一轮自动重试；若持续失败检查源站连通性 |
| `推送失败 tid=... code=... msg=...` | KV/Secret 已读到，WxPusher 侧报错 | 根据 code/msg 排查 SPT 是否有效或被限流 |
| `已推送 tid=...` / `推送完成：成功 N 条，失败 K 条` | 推送成功 | WxPusher App 查收 |
| `无待推送新帖` | KV 去重生效，无新增 tid > 19770 | 正常，不会出现重复推送 |

> 日志时间戳为 `GMT+8`（北京时间），Observability 有摄取延迟且不会自动滚到最新；排查时只看**改动之后的新记录**。

---

## 11. 日常维护备忘

- **换电脑 / 重新部署**：直接照 `srvf-worker-部署教程.html` 走 6 步；Secret 和 KV 一旦建好不用重建，只需覆盖 `worker.js`。
- **调整历史基线**：若以后想推送更早的帖子，改 `BASELINE_MAX_TID` 并重新部署；注意可能一次推大量旧帖。
- **清空已推记录**：删除 KV 命名空间 `SRVF_STATE` 里的 `pushed_tids` 键即可重新推送（慎用，会重推 19770 之后所有列表帖）。
- **增加收件人**：在 `WXPUSHER_SPT` 的值里用英文逗号追加 SPT（最多 10 个）即可，无需改代码；或新增 Secret `WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`/`WXPUSHER_TOPIC_IDS` 走标准多人接口。Actions 侧对应在 Secrets 里改 `WXPUSHER_SPT` / `WXPUSHER_UIDS`。
- **隐私红线**：公开网络只保留 `BD7OVY`，不得出现真名与深圳定位；`tar1090-cn` 非本人维护；任何 SPT / UID / sharecode 只能放 Secrets，绝不写进公开代码或聊天。
