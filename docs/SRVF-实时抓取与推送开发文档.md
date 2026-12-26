# SRVF 活动聚合：从论坛抓取到 WxPusher App 推送 · 开发文档

> 面向项目维护者（不需要专业后端背景）。目标是把「页面为什么能实时刷新」「WxPusher App 为什么能收到新帖通知」讲清楚，并给出每个文件、每个工具、每个参数的作用。

---

## 0. 一句话总览

把 **深圳公益救援志愿者联合会论坛（srvf.cn）活动版块** 的帖子，实时翻译成结构化活动数据展示在 `https://bd7ovy.github.io/srvf-activities/`，并在出现新帖时，通过 **Cloudflare Worker 分时段推送到 WxPusher App**：白天 07:00–22:59 逐条即时推送，23:00–07:00 静默不推送但网站照常更新，每天 07:00 把夜间积压未推送的新帖汇总成一条消息集中推送。

整条链路分成三条独立的工作：

| 链路 | 谁触发 | 解决什么问题 | 时效 |
|---|---|---|---|
| **A. 页面实时刷新** | Worker Cron 刷新缓存 + 用户打开 / 点刷新 | 浏览器直接看到论坛最新活动，静默时段也一样 | 白天 ≤15 分钟、夜间 ≤60 分钟；点刷新绕过缓存 |
| **B. 新帖 WxPusher App 推送** | Cloudflare Cron 定时器 | 不用打开页面也能知道所有新增活动（含事后补发的已结束帖） | 白天 ≤15 分钟逐条；夜间积压次日 07:00 汇总一条 |
| **C. 静态快照（兜底）** | GitHub Actions 手动触发 | 需要时把数据存成 JSON 提交进仓库 | 仅手动，作为最后兜底 |

---

## 1. 为什么这件事不简单：四个客观障碍

源论坛是一个运营多年的老站，它同时具备以下四个特点，导致浏览器**不能直接抓**：

1. **纯 HTTP**：`http://www.srvf.cn`，没有 HTTPS，也没有被 Cloudflare 反代。
2. **GBK 编码**：中文页面是 GBK/GB18030，不是网页通用的 UTF-8，直接按 UTF-8 读会乱码。
3. **没有 CORS 响应头**：浏览器的同源策略会拦住跨域请求，即使能连上也无法读取返回内容。
4. **慢且抖动**：实测列表页偶尔 30 秒超时、详情页 15～25 秒才返回，还经常 `Network connection lost`。

另外还有两个平台级坑：**GitHub Actions 免费版的定时任务（`schedule`）不可靠**（实测计划每 20 分钟一次，实际经常 4～10 小时才跑，甚至连续跳过十几个计划点）；以及**双链路重复访问源站会被管理员视为异常抓取**。因此 Actions 定时已停用，唯一自动访问源站的链路是 Cloudflare Worker Cron，其两段 UTC 表达式准点触发。

---

## 2. 一图看懂全链路

```text
                        ┌────────────────────────────────────────────────┐
                        │  源站：http://www.srvf.cn（纯 HTTP / GBK）      │
                        │  活动列表 forumdisplay&fid=45                  │
                        │  帖子详情 viewthread&tid=数字                  │
                        └───────┬────────────────────────────┬───────────┘
                                │ Cron 主动抓列表覆盖缓存     │ 白天仅对推送帖抓详情
                                │ GBK → UTF-8，TTL 3600s     │ 15s 超时 + 1.5s 退避
                                ▼                            ▼
┌──────────────────────────────────────────────┐   ┌───────────────────────────────────────────┐
│  Cloudflare Worker · srvf-api.bd7ovy.qzz.io   │   │ 同一个 Worker 的 Cron（两段 UTC 表达式）    │
│  · 白名单：只放行活动列表 / 帖子详情           │   │  白天 07:00-22:59 每 15 分钟（64 次/天）  │
│  · 补 CORS 头 + X-Decoded / X-Fetched-At     │   │  夜间 23:00-06:00 每小时（8 次/天）       │
│  · Cache API 边缘缓存，Cron 每轮主动刷新      │   │  1. 抓列表 → 覆盖缓存 → 网站即刻见新帖    │
│  · 前端带 fresh=1 时绕过缓存直抓             │   │  2. 筛 tid > 19770 且未在 processed 中   │
└───────┬───────────────────────────┬──────────┘   │  3. 静默：入 nightly_pending，不推送     │
        │ 首选                       │ 降级兜底      │     白天：逐条推送；07:00：汇总一条       │
        ▼                           │              │  4. 成功才写 pushed_tids（KV 去重）      │
┌────────────────────────────┐       │              └──────────────────┬────────────────────────┘
│ 浏览器 index.html + live.js │◄──────┤                                 ▼
│ · 解析 HTML → 活动卡片      │       ├─ 公共 CORS 代理      ┌────────────────────────────┐
│ · 排序 / 我的报名 / 到顶到底 │       ├─ JSONP 专属代理      │ WxPusher App · 多人推送     │
└────────────────────────────┘       └─ 静态 JSON           │ 白天逐条 / 07:00 夜间汇总   │
        ▲                                                  └────────────────────────────┘
        │ 静态数据兜底（链路 C，仅手动更新）
┌───────┴──────────────────────────────────────────────────────────────────────────────────┐
│ GitHub Actions update.yml（已停用定时，仅 workflow_dispatch 手动触发）                     │
│  scrape.py → data/activities.json（静态快照，不定时访问源站、不定时推送）                   │
│  git commit & push → GitHub Pages 更新                                                   │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

**关键认知**：页面刷新按钮和 WxPusher App 推送是**两件独立的事**。点刷新只让浏览器经 Worker 去拉论坛；推送是 Worker 背后的 Cron 定时检测并主动发送，两者时间上可能恰好重合，但没有因果关系。静默时段「网站照常更新、不推送」靠的就是把「刷新缓存」与「推送」在代码里彻底分开。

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
5. **边缘缓存**：用 Cloudflare Cache API 缓存 3600 秒（`Cache-Control: public, max-age=3600`）。**Cron 每轮主动抓源站并覆盖缓存**（白天 15 分钟、夜间 60 分钟），页面请求缓存优先直接命中；因此无论白天还是静默时段，打开页面都能看到最新列表。
6. **强制实时**：前端点击刷新时加 `&fresh=1`，Worker 跳过缓存直抓源站并覆盖缓存，同时把真实抓取时间通过 `X-Fetched-At` 传回页面显示。

### 3.3 前端的四级降级

`scripts/live.js` 里定义了按顺序尝试的代理列表 `PROXIES`：

1. **Cloudflare Worker**（首选，`srvf-api.bd7ovy.qzz.io`）—— 稳定、带 CORS、GBK 已转码。
2. **公共 CORS 代理**（`api.allorigins.win/raw`、`api.codetabs.com`、`allorigins/get`）—— Worker 不可用时顶上，稳定性看第三方心情。
3. **WorkBuddy 专属 JSONP 代理**（`srvf-live-proxy.app.workbuddy.host`，用 `<script>` 回调绕过 CORS）—— 早期兜底方案，分享链接含 sharecode 不公开。
4. **仓库静态数据** `data/activities.json` —— 全部网络路径失败时的最后保底，页面仍可浏览（Actions 定时已停，静态快照仅手动更新，可能滞后）。

### 3.4 解析规则（前后端保持一致）

论坛是 Discuz! 架构，HTML 结构固定，因此用正则解析：

- **识别帖子**：列表页 `<tbody id="normalthread_(\d+)">`，括号内就是 `tid`（帖子唯一编号）。带 `activitysmall` 标记的是活动帖。Worker 新增 `parseListStubs()`，一次提取 tid、标题、作者、发帖日期与原帖链接，供日志与 07:00 汇总消息使用（汇总不抓详情）。
- **活动字段**：详情页 `<div class="act pbm cl">` 之后 6000 字符窗口内的 `<dt>键</dt><dd>值</dd>`，取「开始时间 / 活动时间 / 活动地点 / 集合地点 / 活动类型」。
- **绝对时间**：Discuz 会把近期时间显示成「昨天 19:00」之类的相对时间，真实时间藏在 `<span title="2026-12-27 19:00">` 里，解析时优先取 `title`。
- **正文摘要**：找 `<td class="t_f" id="postmessage_\d+">`，再用**嵌套深度配对**（`extractTdBody`）取完整的 `</td>`。为什么不用非贪婪正则？因为活动帖正文里常嵌着另一张表格，非贪婪会在内层第一个 `</td>` 处提前截断，导致 tid=19764 这类帖子丢失表格和后续正文。若取到的片段里还有第二层同名 `t_f`，则再向里取一层（活动插件结构）。摘要上限 1200 字，推送里截 120 字。
- **清理干扰**：去掉 `<i class="pstatus">`（「本帖最后由…编辑」提示）、脚本/样式标签，HTML 实体还原后再压缩空白。

---

## 4. 链路 B 详解：新帖如何自动推到 WxPusher App

这一段全部在同一个 Worker 的 `scheduled()` 里完成，由 Cloudflare Cron 通过两段 UTC 表达式触发：

| 北京时间 | UTC Cron 表达式 | 频次 | 网站缓存 | WxPusher App 推送 |
|---|---|---|---|---|
| 07:00–22:59 | `*/15 0-14,23 * * *` | 每 15 分钟（64 次/天） | 主动刷新 | 新帖逐条即时推送，最多 3 条/轮 |
| 23:00–06:59 | `0 15-22 * * *` | 每小时（8 次/天） | 主动刷新 | **静默不推送**，新帖入 `nightly_pending` |
| 每日 07:00 档 | 上一条的首轮 | 每天 1 次 | 主动刷新 | 夜间积压未推送新帖**汇总成一条消息**集中推送 |

合计 **72 次列表请求/天**（Actions 定时已停），且静默时段不抓详情、不推送。Dashboard 显示的下次运行时间为 **UTC**，比北京时间慢 8 小时。

### 4.1 六步流程

1. **抓列表并覆盖缓存**：`fetchAndCache(LIST_URL, tries, timeoutMs, false)`，Cron 不读缓存、直抓源站并覆盖 Cache API（TTL 3600s），确保网站随时可见最新帖；带 15s 超时 + 1.5s 退避重试，源站连续失败时进入退避降级（1 轮、12s、30/60/120 分钟）。
2. **识别已处理新帖**：`parseListStubs()` 提取第一页所有 tid；过滤 `tid > BASELINE_MAX_TID (19770)` 且不在 KV `processed_tids` 中的帖，写入 `processed_tids`（表示网站缓存已包含，避免重复计入新帖）。`19770` 是 2026-12-25 启用 Worker 推送时的论坛最大 tid，作为历史基线。
3. **按时段分流**：
   - **静默时段（23:00–06:59）**：把本轮新帖 tid 追加到 KV `nightly_pending`，**不抓详情、不发任何 WxPusher 推送**；网站缓存已刷新，手动打开页面可见。
   - **07:00 档**：把 07:00 当轮新帖也并入 `nightly_pending`，然后将队列中所有未推送 tid 用 `buildDigestMessage()` 拼成**一条汇总消息**（只列标题、日期与原帖链接，不额外抓详情，最多列 20 条），推送成功后把这些 tid 写入 `pushed_tids`、清空 `nightly_pending`、把北京日期写入 `last_digest_date`。若推送失败则保留队列，7 点档后续轮次自动补发，当天只成功汇总一次。
   - **其他白天时段**：从列表里筛出 `tid > 19770`、不在 `pushed_tids` 且不在 `nightly_pending` 的帖，最多取 3 条逐条推送。
4. **按需串行抓详情（仅白天逐条推送）**：对要逐条推送的 tid 串行抓详情，每次 15s 超时、失败 1.5s 后退避重试最多 2 轮；`parseDetail()` 得到标题、发帖人、发帖时间、活动时间/地点/类型、120 字简要、原帖链接；`buildMessage()` 拼成 WxPusher App 消息卡片并附「查看活动原帖」与「打开活动汇总页」链接。
5. **POST WxPusher（多人接口）**：同时支持两种官方接口，可单选或同时启用——① `WXPUSHER_SPT` 填 1~10 个 SPT（逗号/空格/换行分隔），1 个用 `spt`、多个用 `sptList` 一次批量 POST `/api/send/message/simple-push`；② `WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`（多个 UID）和/或 `WXPUSHER_TOPIC_IDS`（多个主题 ID），POST `/api/send/message` 群发，带 `contentType: 2`、`verifyPayType: 0`。顶层 `code === 1000` 且每个目标明细 `code === 1000` 才算受理成功。
6. **写 KV 去重与退避**：只有推送成功的 tid 才加入 `pushed_tids`；**详情抓取或推送失败不写 `pushed_tids`**，下一轮 Cron 自动重试，不丢帖。`nightly_pending` 仅在汇总成功后清空。任一状态读取失败时只刷新网站缓存、跳过推送，避免重复。源站连续失败写入 KV `fail_state`，随后 30/60/120 分钟内降为 1 轮重试 + 12s 超时，成功一轮后清零；退避不影响新帖检测与时段判断。

### 4.2 为什么推送不需要 GitHub Actions

原来的 `notify.py` + `data/push_queue.json` 仍在仓库里，仅保留为手动测试入口（可在 Actions 页面勾选「发送一条 WxPusher 测试推送」），**Actions 的定时 `schedule` 已完全移除**。有三个原因：

1. Actions 免费版 cron 延迟严重：tid=19772 发于 12-25 10:11，而线上最后一次 Actions 抓取停在 09:03，5 个多小时没跑，新帖根本没进入 `activities.json`，自然无从推送。
2. **双推送源各自去重会造成重复推送**：Worker 用 KV `pushed_tids` 去重、Actions 用 `data/push_queue.json` 去重，两边互不通气。12-25 夜间 23:32 的事故即因此发生——白天 Worker 已推 19771~19774，夜间 Actions 补跑时 `activities.json` 仍停在 19770，于是把同样 4 条全量重推一遍。
3. **双链路高频访问源站有被屏蔽风险**：旧架构 Worker 288 次/天 + Actions 72~216 次/天，且夜间不停。改为 Worker 单链路 72 次/天后，源站访问量降约 80~86%，抓取特征更接近正常浏览。

迁到 Worker 后，检测、抓取、推送、去重全部在 Cloudflare 边缘一次完成，不依赖仓库文件更新，实测 **15:27:24 成功推送 tid=19772**（就是那条「20261227 元旦演习通信方案商讨」）。

### 4.3 凭证与隐私边界

| 凭证 | 存放位置 | 用途 |
|---|---|---|
| `WXPUSHER_SPT` | Cloudflare Worker → 设置 → 变量和机密（勾「密钥」） | Worker Cron 推送，代码里只读 `env.WXPUSHER_SPT` |
| `WXPUSHER_SPT` | GitHub 仓库 Secrets | `notify.py` 仅手动测试推送时读取 |
| `SRVF_STATE` | Cloudflare KV 命名空间 | 存 `processed_tids`、`pushed_tids`、`nightly_pending`、`last_digest_date`、`fail_state` |

公开页面、公开仓库代码、公开日志里**都没有任何 SPT / UID / sharecode / 真名 / 定位**。Worker 也不提供任何可供外部 HTTP 请求触发推送的入口——只能由 Cron 触发。

---

## 5. 链路 C：GitHub Actions 静态快照（历史与兜底）

`BD7OVY/srvf-activities` 仓库里的 `.github/workflows/update.yml`：

- **已移除 `schedule`**，只保留 `workflow_dispatch` 手动触发（带 `test_push` 开关）；不再定时访问源站。
- 手动触发时步骤：`actions/checkout@v4` → `python3 scripts/scrape.py`（扫列表前 3 页、增量抓新 tid、未结束活动每 6 小时重抓、结束超 90 天归档剔除）→ `git commit & push` 更新 `data/activities.json`、`scripts/state.json`、`data/push_queue.json`，触发 GitHub Pages 更新。
- `notify.py` 加了 `if: ${{ inputs.test_push }}`：只在手动勾选测试开关时执行 `--test`，不会与 Worker 重复发消息。
- 统一用 `CN_TZ = timezone(timedelta(hours=8))` 输出北京时间 ISO，修复了早期 Actions runner 为 UTC 导致时间错 8 小时的问题。

它现在的定位是：**需要时手动刷新一份静态 JSON 兜底**，并保留手动测试推送的能力；网站实时更新与 WxPusher App 推送统一由 Worker 负责。

---

## 6. 用到的工具与网站清单

| 名称 | 类型 | 在本项目里的角色 |
|---|---|---|
| `http://www.srvf.cn` | 源网站（Discuz! 论坛） | 活动版 `fid=45` 是唯一数据源；纯 HTTP + GBK + 无 CORS |
| GitHub / GitHub Pages | 代码托管 + 静态托管 | 存放 `srvf-activities` 页面与静态 JSON，发布 `bd7ovy.github.io` |
| GitHub Actions | 手动任务 | 仅在手动触发时跑 Python 抓取与提交（已停用定时）， Secrets 存凭证 |
| Cloudflare Workers | 边缘计算 | `srvf-api`，承担转码代理、CORS、缓存刷新、分时段检测与推送 |
| Cloudflare KV | 键值数据库 | `SRVF_STATE` 存已处理 tid、已推送 tid、夜间积压队列与汇总日期 |
| Cloudflare Cron Triggers | 定时器 | 两段 UTC 表达式，白天 15 分 / 夜间 60 分，共 72 次/天 |
| Cloudflare Cache API | 边缘缓存 | TTL 3600s，Cron 主动覆盖，页面缓存优先与 `fresh=1` 强刷 |
| `bd7ovy.qzz.io` | 自有域名（Cloudflare DNS） | 绑定 `srvf-api.bd7ovy.qzz.io`；`workers.dev` 在大陆常被墙，故用自有域 |
| WxPusher | 第三方推送服务 | 极简推送 `sptList`（最多 10 个 SPT）+ 标准推送 `appToken`/`uids`/`topicIds`，支持多人送达 WxPusher App |
| Python 3 标准库 | 开发语言 | `scrape.py`、`notify.py`，只用 `urllib/re/json/html/pathlib`，Actions 免装依赖 |
| JavaScript（Worker / 浏览器） | 开发语言 | `worker.js`、`live.js`，正则解析 + fetch + Cache API |
| Node.js | 本地验证 | 用论坛 HTML mock + 虚拟时钟模拟静默、07:00 汇总、白天推送、失败重试与去重 |
| Cloudflare Dashboard / Observability | 运维界面 | 配 Secret、建 KV、看 Cron 日志（日志有摄取延迟且时间戳为 GMT+8） |

---

## 7. 关键文件地图

| 文件 | 位置 | 作用 |
|---|---|---|
| `worker.js` | `bd7ovy.github.io/cloudflare-worker/srvf-api/` | **当前核心**：代理 + 缓存刷新 + 分时段新帖检测 + 夜间汇总 + WxPusher 推送 |
| `wrangler.jsonc` / `README.md` | 同上 | Wrangler 配置（含两段 UTC Cron 与 KV 绑定占位）与运维说明 |
| `index.html` | `srvf-activities/` | 活动汇总页：蓝色主题、排序、顶部提示、到顶/到底、「我的报名」 |
| `scripts/live.js` | `srvf-activities/scripts/` | 浏览器端实时抓取、解析、四级降级、`fresh=1` 刷新 |
| `scripts/scrape.py` | 同上 | Python 抓取器（Actions 手动触发用），含 `extract_td_body` 深度配对 |
| `scripts/notify.py` | 同上 | Actions 侧手动测试推送脚本（支持多人），定时运行已移除 |
| `.github/workflows/update.yml` | `srvf-activities/.github/workflows/` | Actions 手动快照与测试推送定义（定时已停用） |
| `data/activities.json` | `srvf-activities/data/` | 静态活动数据快照（最后兜底，仅手动更新） |
| `data/push_queue.json` / `scripts/state.json` | 同上 | Actions 侧推送队列/基线、详情缓存状态 |
| `SRVF-实时抓取与推送开发文档.md` | `srvf-activities/docs/` | 本文档 |
| `srvf-worker-部署教程.html` | `E:\workbuddy\` | Dashboard 纯鼠标部署教程，内嵌一键复制的完整 `worker.js` |

---

## 8. 关键参数速查

| 参数 | 值 | 含义 |
|---|---|---|
| `TTL` | `3600` 秒 | 页面请求缓存有效期；Cron 每轮主动直抓并覆盖缓存 |
| Cron（UTC） | `*/15 0-14,23 * * *` + `0 15-22 * * *` | 北京时间白天每 15 分、夜间每小时，合计 72 次/天 |
| 静默时段 | 北京时间 `23:00–07:00` | 只刷新网站缓存并入队，不发 WxPusher 推送 |
| 夜间汇总 | 每日 `07:00` 档 | 积压未推送新帖汇总为一条消息；失败自动补发，当天只成功一次 |
| `MAX_PUSH_PER_CRON` | `3` | 白天单次 Cron 最多逐条推 3 条新帖 |
| `MAX_DIGEST_ITEMS` | `20` | 07:00 汇总消息最多列出的条目数 |
| `BASELINE_MAX_TID` | `19770` | 启用推送时的历史基线，只推更大的 tid |
| KV 键 | `processed_tids` / `pushed_tids` / `nightly_pending` / `last_digest_date` / `fail_state` | 已处理、已推送、夜间待汇总、汇总日期、退避状态 |
| 源站超时 / 重试 | `15s` / `1.5s` 退避 × `2` 轮 | 详情串行；连续失败时 KV `fail_state` 触发 30/60/120 分钟退避（1 轮 / 12s） |
| `CONTENT_MAX` | `1200` 字 | 活动详情正文摘要上限；推送消息摘要 120 字 |
| 推送接口 | `.../simple-push` 与 `/api/send/message` | 多人：`sptList` 或 `appToken`+`uids`/`topicIds`，`contentType: 2`，凭证仅从 env 读取 |
| 前端节流 | `60s` / `MAX_DETAILS=6` | 手动刷新冷却 60 秒，单次实时同步最多抓 6 条详情（并发 3） |

---

## 9. 演进史：为什么最终长成这样

1. **最初**：Python 定时抓论坛 → 生成 `activities.json` → GitHub Pages 展示。问题是页面刷新读的是静态 JSON，且 Actions 延迟、时间用了 UTC。
2. **加实时刷新**：浏览器端 `live.js` 直接经公共 CORS 代理抓论坛，但公共代理不稳定；改做 WorkBuddy 专属 JSONP 代理，分享链接含 sharecode 不便公开。
3. **上 Cloudflare Worker**：自建转码代理（白名单 + GBK→UTF-8 + CORS + Cache API），Cron 每 5 分钟预热，点击刷新 `fresh=1`。期间修过 `workers.dev` 不可达（绑自有域）、0 字节响应（补齐浏览器请求头 + `redirect:'follow'`）、tid=19764 表格截断（改 `<td>` 深度配对）。
4. **修推送**：tid=19772 发帖后 Actions 5 小时多未运行，证明免费版 cron 不可靠。于是把「新帖检测 + WxPusher 推送 + KV 去重」合并进 Worker 的 5 分钟 Cron。
5. **修源站抖动**：首次部署后日志出现 `详情抓取失败 tid=19772/19773: Network connection lost`，改为详情串行 + 15s 超时 + 1.5s 退避重试 + 打印真实错误。
6. **验收通过**：2026-12-25 15:27:24 收到 tid=19772 推送，标题、时间、地点、类型、发帖人、简要、原帖与汇总页链接均正确。
7. **保留全量新增 tid 推送**：tid=19773 是 12-25 补发的已结束活动（活动时间 2026-12-22 11:09），网页端默认「待参加」视图会隐藏它（点「全部」可见），但已推送到 WxPusher App。按用户要求，推送端**不做活动时间过滤**，所有新增 tid 一律推送，避免漏看事后补发的活动；两边定位不同：网页端默认看待参加，推送端负责不漏任何新帖。
8. **源站节能与多人推送**：实测 srvf.cn 为 IIS + WAF 动态页（`no-store`、每次新 saltkey、列表 76KB/详情 56KB、串行中位 4~5s）；改为缓存优先 + 无新帖跳过详情 + 失败退避 + 前端 60s 冷却与 `MAX_DETAILS=6`；同时将单 SPT 扩展为官方 `sptList`（最多 10 人）与 `appToken`+`uids`/`topicIds` 标准多人接口。
9. **消除双推送源重复（12-25 夜间事故）**：Worker 白天已推 19771~19774，Actions 23:26 延迟补跑时 `data/activities.json` 仍停在 19770，其 `notify.py` 按自己的 `push_queue.json` 去重，于 23:32 把同样 4 条重推一遍。根因是两条链路各自维护去重状态；先给 `notify.py` 步骤加 `if: ${{ inputs.test_push }}`，此后进一步移除 Actions `schedule`，推送与去重只留 Worker 一处。
10. **防屏蔽降频 + 静默时段（12-26）**：12-26 15:11~15:26 日志出现连续 4 轮源站超时，实测本地与 Cloudflare 出口均 20s 超时，说明老站已明显吃力。为降低被管理员屏蔽的风险，停用 Actions 定时、Worker 改为白天 15 分 / 夜间 60 分（72 次/天，降约 80~86%）；按用户要求新增北京时间 23:00–07:00 静默不推送（但照常刷新网站缓存），每日 07:00 把夜间积压新帖汇总成一条消息集中推送；KV 拆分为 `processed_tids` / `pushed_tids` / `nightly_pending` / `last_digest_date` 四态，经 Node.js 虚拟时钟 13 个场景验证不重复、不漏推。

---

## 10. 排错速查（看 Cloudflare 日志）

| 日志关键字 | 含义 | 处理 |
|---|---|---|
| `未配置 WxPusher 收件人（SPT 或 appToken+UID），仅更新网站缓存` | 没配 Secret 或误勾成普通「变量」 | Dashboard → 设置 → 变量和机密，确认变量名与勾了「密钥」 |
| `Cron 触发：北京时间 ... （静默时段，仅更新网站不推送）` | 23:00–07:00 正常行为 | 无需操作；到 07:00 档会汇总推送夜间新帖 |
| `静默时段：N 条已记入夜间汇总队列（网站可见，不推送）` | 夜间新帖已入队且网站缓存已刷新 | 正常；不推 WxPusher 是预期设计 |
| `夜间汇总推送完成：N 条（1 条汇总消息）` | 07:00 汇总成功 | WxPusher App 查收 1 条汇总消息 |
| `夜间汇总推送失败 ...，保留队列下轮重试` | 07:00 档推送失败，未写汇总日期与 pushed | 7 点档后续轮次自动补发，不重复、不丢帖 |
| `KV 状态读取失败，跳过推送避免重复` | KV 读异常，保守跳过推送 | 只影响推送，网站缓存照常刷新；检查 KV 绑定 |
| `列表刷新完成：N 帖（源站直抓，已覆盖缓存）` | Cron 正常刷新网站数据 | 正常 |
| `预热完成：列表 + N/M 条详情` | 白天有新帖时按需抓详情，N/M 为成功数 | 若 N < M 看下方「详情抓取失败」 |
| `退避 30/60/120 分钟（降低重试）` | 源站连续失败，已自动降级保护 | 正常；成功后下一轮自动清零恢复 |
| `详情抓取失败 tid=...：<原因>` | 源站慢或断连，失败不写 pushed | 等下一轮自动重试；若持续失败检查源站连通性 |
| `推送失败 tid=... code=... msg=...` | KV/Secret 已读到，WxPusher 侧报错 | 根据 code/msg 排查 SPT 是否有效或被限流 |
| `已推送 tid=...` / `推送完成：成功 N 条，失败 K 条` | 白天逐条推送完成 | WxPusher App 查收 |
| `无待推送新帖` | KV 去重生效，无新增 tid > 19770 | 正常，不会出现重复推送 |

> 日志时间戳为 `GMT+8`（北京时间），Observability 有摄取延迟且不会自动滚到最新；排查时只看**改动之后的新记录**。

---

## 11. 日常维护备忘

- **换电脑 / 重新部署**：直接照 `srvf-worker-部署教程.html` 走 6 步；Secret 和 KV 一旦建好不用重建，只需覆盖 `worker.js`，并把 Cron Triggers 改为两段 UTC 表达式。
- **调整历史基线**：若以后想推送更早的帖子，改 `BASELINE_MAX_TID` 并重新部署；注意可能一次推大量旧帖。
- **清空已推记录**：删除 KV 命名空间 `SRVF_STATE` 里的 `pushed_tids` 键即可重新推送（慎用，会重推 19770 之后所有列表帖）；若要只重发夜间汇总，清空 `nightly_pending` 与 `last_digest_date` 即可。
- **调整静默时段**：改 `worker.js` 的 `isQuietHours()` 以及 `wrangler.jsonc` 的两段 UTC Cron，两边必须同步（例如静默改为 22:00–08:00，需同时调整北京时间和 UTC 边界）。
- **增加收件人**：在 `WXPUSHER_SPT` 的值里用英文逗号追加 SPT（最多 10 个）即可，无需改代码；或新增 Secret `WXPUSHER_APP_TOKEN` + `WXPUSHER_UIDS`/`WXPUSHER_TOPIC_IDS` 走标准多人接口。Actions 侧对应在 Secrets 里改 `WXPUSHER_SPT` / `WXPUSHER_UIDS`。
- **隐私红线**：公开网络只保留 `BD7OVY`，不得出现真名与深圳定位；`tar1090-cn` 非本人维护；任何 SPT / UID / sharecode 只能放 Secrets，绝不写进公开代码或聊天。
