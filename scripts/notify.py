#!/usr/bin/env python3
"""SRVF 新帖 WxPusher 通知推送。

设计要点：
- 凭证只从环境变量读取（GitHub Actions Secrets），不落盘、不进日志、不进公开仓库。
- 支持多人推送：
  ① WXPUSHER_SPT 可填多个 SPT（逗号/空格/换行分隔，最多 10 个），走官方 sptList 批量接口；
  ② WXPUSHER_APP_TOKEN + WXPUSHER_UIDS（或 WXPUSHER_UID，逗号分隔多个 UID）
     与 WXPUSHER_TOPIC_IDS（逗号分隔多个主题 ID），走标准多人/群发接口；
  两种可同时配置，互为补充。
- 去重：成功推送的 tid 记入 data/push_queue.json 的 pushed 列表；
  失败保留在 pending 并做退避，下次运行自动重试。
- 未配置任何凭证时安静跳过，不影响抓取与主流程。
"""

import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
QUEUE_PATH = ROOT / "data" / "push_queue.json"
LIST_URL = "https://bd7ovy.github.io/srvf-activities/"
SIMPLE_PUSH_URL = "https://wxpusher.zjiecode.com/api/send/message/simple-push"
STANDARD_PUSH_URL = "https://wxpusher.zjiecode.com/api/send/message"
CN_TZ = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (compatible; SRVF-Activity-Notifier/1.0)"

MAX_PER_RUN = 15          # 单次最多推送条数，避免触发接口限流（约 2 QPS）
INTERVAL = 0.6            # 逐条间隔秒数
RETRY_BACKOFF = (600, 1800, 3600)  # 失败退避秒数：10 / 30 / 60 分钟
HTTP_TIMEOUT = 15


def now_iso():
    return datetime.now(CN_TZ).replace(microsecond=0).isoformat()


def mask(s):
    """日志脱敏：隐藏任何 SPT_ / AT_ 令牌"""
    return re.sub(r"\b(SPT|AT|UID)_[A-Za-z0-9]+\b", r"\1_***", str(s))


def log(msg):
    print("[%s] %s" % (datetime.now(CN_TZ).strftime("%H:%M:%S"), mask(msg)), flush=True)


def load_queue():
    if not QUEUE_PATH.exists():
        return {"version": 1, "pending": {}, "pushed": [], "last_error": None, "last_run": None}
    try:
        q = json.loads(QUEUE_PATH.read_text(encoding="utf-8"))
        q.setdefault("pending", {})
        q.setdefault("pushed", [])
        q.setdefault("last_error", None)
        return q
    except Exception as e:
        log("队列文件损坏，已重置：%s" % e)
        return {"version": 1, "pending": {}, "pushed": [], "last_error": None, "last_run": None}


def save_queue(q):
    QUEUE_PATH.parent.mkdir(parents=True, exist_ok=True)
    q["last_run"] = now_iso()
    QUEUE_PATH.write_text(json.dumps(q, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def queue_new_posts(new_activities):
    """供 scrape.py 调用：把本次新抓取的帖子写入待推送队列（不推历史）"""
    q = load_queue()
    pushed = set(str(x) for x in q["pushed"])
    pending = q["pending"]
    added = 0
    for a in new_activities:
        tid = str(a.get("tid", ""))
        if not tid or tid in pushed or tid in pending:
            continue
        brief = (a.get("content") or "").replace("\n", " ").strip()
        if len(brief) > 120:
            brief = brief[:120].rstrip() + "…"
        pending[tid] = {
            "tid": tid,
            "title": a.get("title") or "（无标题）",
            "post_url": a.get("post_url") or ("http://www.srvf.cn/forum.php?mod=viewthread&tid=" + tid),
            "activity_start": a.get("activity_start") or "",
            "activity_end": a.get("activity_end") or "",
            "location": a.get("location") or "",
            "activity_type": a.get("activity_type") or "",
            "author": a.get("author") or "",
            "post_time": a.get("post_time") or "",
            "brief": brief,
            "added_at": now_iso(),
            "retries": 0,
            "next_retry_at": None,
        }
        added += 1
    if added:
        save_queue(q)
    return added


def build_message(item):
    title = html.escape(item["title"])
    parts = ["<b>🆕 SRVF 新活动：%s</b>" % title]
    if item.get("activity_start"):
        t = item["activity_start"] + (" 至 " + item["activity_end"] if item.get("activity_end") else "")
        parts.append("活动时间：%s" % html.escape(t))
    if item.get("location"):
        parts.append("活动地点：%s" % html.escape(item["location"]))
    if item.get("activity_type"):
        parts.append("活动类型：%s" % html.escape(item["activity_type"]))
    if item.get("author"):
        parts.append("发帖人：%s" % html.escape(item["author"]))
    if item.get("brief"):
        parts.append("简要：%s" % html.escape(item["brief"]))
    parts.append('<a href="%s">查看活动原帖</a> · <a href="%s">打开活动汇总页</a>'
                 % (html.escape(item["post_url"], quote=True), LIST_URL))
    content = "<br/>".join(parts)
    summary = ("SRVF新活动：" + item["title"])[:100]
    return content, summary


def http_post_json(url, payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": "application/json", "User-Agent": UA},
    )
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, json.loads(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"code": e.code, "msg": raw[:200]}
    except Exception as e:
        return 0, {"code": 0, "msg": str(e)}


def is_success(res):
    """WxPusher: 顶层 code=1000 且每个目标 code=1000 才算受理成功"""
    if not isinstance(res, dict) or res.get("code") != 1000:
        return False
    data = res.get("data")
    if isinstance(data, list) and data:
        return all(isinstance(d, dict) and d.get("code") == 1000 for d in data)
    return True


def split_values(s):
    """解析逗号/分号/空格/换行分隔的多个凭证或目标"""
    return list(dict.fromkeys(x.strip() for x in re.split(r"[\s,;，；、\n]+", str(s or "")) if x.strip()))


def send_one(item, spts, app_token, uids, topic_ids):
    content, summary = build_message(item)
    ok_all, detail = True, []
    # ① 极简推送：1 个用 spt，多个用官方 sptList（最多 10 个令牌）
    if spts:
        payload = {
            ("spt" if len(spts) == 1 else "sptList"): (spts[0] if len(spts) == 1 else spts[:10]),
            "content": content,
            "summary": summary,
            "contentType": 2,
            "url": item["post_url"],
        }
        status, res = http_post_json(SIMPLE_PUSH_URL, payload)
        if not is_success(res):
            ok_all = False
            detail.append("SPT×%d HTTP %s / code=%s / msg=%s" % (len(spts), status, res.get("code"), res.get("msg")))
    # ② 标准推送：一个 appToken 群发给多个 UID / Topic
    if app_token and (uids or topic_ids):
        payload = {
            "appToken": app_token,
            "content": content,
            "summary": summary,
            "contentType": 2,
            "url": item["post_url"],
            "verifyPayType": 0,
        }
        if uids:
            payload["uids"] = uids
        if topic_ids:
            payload["topicIds"] = topic_ids
        status, res = http_post_json(STANDARD_PUSH_URL, payload)
        if not is_success(res):
            ok_all = False
            detail.append("标准推送 HTTP %s / code=%s / msg=%s" % (status, res.get("code"), res.get("msg")))
    return ok_all, ("accepted" if ok_all else "; ".join(detail))


def send_test(spts, app_token, uids, topic_ids):
    """手动验证推送链路：发一条测试消息，不改动 push_queue.json"""
    item = {
        "title": "推送通道测试",
        "post_url": "http://www.srvf.cn/forum.php?mod=forumdisplay&fid=45",
        "activity_start": "",
        "activity_end": "",
        "location": "",
        "activity_type": "",
        "author": "",
        "brief": "这是一条测试消息，收到即表示 SRVF 新活动 WxPusher 推送链路正常。",
    }
    ok, detail = send_one(item, spts, app_token, uids, topic_ids)
    log("测试推送%s：%s" % ("成功" if ok else "失败", detail))
    return 0 if ok else 1


def main():
    spts = split_values(os.environ.get("WXPUSHER_SPT"))[:10]
    app_token = (os.environ.get("WXPUSHER_APP_TOKEN") or "").strip()
    uids = split_values(os.environ.get("WXPUSHER_UIDS") or os.environ.get("WXPUSHER_UID"))
    topic_ids = [int(x) for x in split_values(os.environ.get("WXPUSHER_TOPIC_IDS")) if x.lstrip("-").isdigit()]
    if not spts and not (app_token and (uids or topic_ids)):
        log("未配置 WXPUSHER_SPT（或 appToken+UIDS/TOPIC_IDS），跳过推送")
        return 0
    log("推送目标：SPT×%d，UID×%d，Topic×%d" % (len(spts), len(uids), len(topic_ids)))

    if "--test" in sys.argv:
        return send_test(spts, app_token, uids, topic_ids)

    q = load_queue()
    pushed = set(str(x) for x in q["pushed"])
    pending = q["pending"]
    # 清理已推送的残留项
    for tid in list(pending.keys()):
        if tid in pushed:
            pending.pop(tid, None)

    now = datetime.now(CN_TZ)
    ready = []
    for tid, item in pending.items():
        nxt = item.get("next_retry_at")
        if nxt:
            try:
                if now < datetime.fromisoformat(nxt):
                    continue
            except Exception:
                pass
        ready.append(tid)

    if not ready:
        log("无待推送新帖")
        save_queue(q)
        return 0

    ready.sort(key=lambda t: pending[t].get("added_at", ""))
    batch = ready[:MAX_PER_RUN]
    log("待推送 %d 条，本次处理 %d 条" % (len(ready), len(batch)))

    ok_count = fail_count = 0
    last_err = None
    for tid in batch:
        item = pending[tid]
        try:
            ok, detail = send_one(item, spts, app_token, uids, topic_ids)
        except Exception as e:
            ok, detail = False, str(e)
        if ok:
            pending.pop(tid, None)
            q["pushed"].append(tid)
            ok_count += 1
            log("已推送 tid=%s：%s" % (tid, item["title"][:60]))
        else:
            retries = int(item.get("retries", 0)) + 1
            item["retries"] = retries
            backoff = RETRY_BACKOFF[min(retries - 1, len(RETRY_BACKOFF) - 1)]
            item["next_retry_at"] = (datetime.now(CN_TZ) + timedelta(seconds=backoff)).isoformat(timespec="seconds")
            last_err = "tid=%s %s" % (tid, detail)
            fail_count += 1
            log("推送失败 tid=%s（第 %d 次，%d 秒后重试）：%s" % (tid, retries, backoff, detail))
        time.sleep(INTERVAL)

    q["pushed"] = sorted(set(str(x) for x in q["pushed"]))
    q["last_error"] = last_err if fail_count else None
    save_queue(q)
    log("推送完成：成功 %d 条，失败 %d 条，队列剩余 %d 条" % (ok_count, fail_count, len(pending)))
    return 0  # 推送失败不中断抓取与数据提交，由队列自动重试


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        log("通知脚本异常：%s" % e)
        sys.exit(0)
