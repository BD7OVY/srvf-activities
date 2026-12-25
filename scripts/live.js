/* SRVF 活动汇总 · 浏览器端实时抓取
 * 官网 http://www.srvf.cn 仅支持 HTTP 且无 CORS 头，浏览器无法直连。
 * 首选 Cloudflare Worker 转码代理（原生 CORS，GBK→UTF-8，边缘 30s 缓存）；
 * 其次公共 CORS 代理；再回退专属服务端代理（JSONP）；最后使用仓库静态数据。
 */
(function (global) {
  'use strict';

  var BASE_URL = 'http://www.srvf.cn';
  var FORUM_URL = BASE_URL + '/forum.php?mod=forumdisplay&fid=45';
  var CF_WORKER = 'https://srvf-api.bd7ovy.qzz.io/?url=';
  var LIVE_API = 'https://srvf-live-proxy.app.workbuddy.host/api/activities?sharecode=2F3RVM6X4P';
  var CONTENT_MAX = 1200;
  var BLOCK_TAGS = ('br|div|p|tr|td|li|ul|ol|table|thead|tbody|h1|h2|h3|h4|h5|h6|' +
    'dl|dt|dd|blockquote|pre|hr|center|section|article');
  var MAX_DETAILS = 6;    // 单次实时同步最多抓取的详情帖数量，减轻源站压力并避免页面卡顿
  var CONCURRENCY = 3;

  var PROXIES = [
    function (u) { return CF_WORKER + encodeURIComponent(u); },
    function (u) { return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u); },
    function (u) { return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(u); },
    function (u) { return 'https://api.allorigins.win/get?url=' + encodeURIComponent(u); }
  ];

  function nowParts() {
    var parts = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(new Date()).forEach(function (p) { parts[p.type] = p.value; });
    var h = parts.hour === '24' ? '00' : parts.hour;
    return {
      dt: parts.year + '-' + parts.month + '-' + parts.day + ' ' + h + ':' + parts.minute + ':' + parts.second,
      date: parts.year + '-' + parts.month + '-' + parts.day
    };
  }

  function decodeEntities(s) {
    var ta = document.createElement('textarea');
    ta.innerHTML = s;
    return ta.value;
  }

  function cleanTags(fragment) {
    if (!fragment) return '';
    var s = fragment
      .replace(/<(script|style|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<i class="pstatus">[\s\S]*?<\/i>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(new RegExp('</?(?:' + BLOCK_TAGS + ')\\b[^>]*>', 'gi'), '\n');
    s = s.replace(/<[^>]+>/g, '');
    s = decodeEntities(s);
    return s.replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n').trim();
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function normDt(text) {
    if (!text) return null;
    var m = String(text).match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    if (d.getFullYear() !== +m[1] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3]) return null;
    return m[1] + '-' + pad(+m[2]) + '-' + pad(+m[3]) + ' ' + pad(+(m[4] || 0)) + ':' + pad(+(m[5] || 0));
  }

  // ---------- 列表页 ----------
  function parseListPage(html) {
    var threads = [], seen = {};
    var re = /<tbody id="normalthread_(\d+)">([\s\S]*?)<\/tbody>/g, m;
    while ((m = re.exec(html)) !== null) {
      var tid = m[1], block = m[2];
      if (seen[tid]) continue;
      seen[tid] = 1;
      var tm = block.match(/class="s xst">([\s\S]*?)<\/a>/);
      var title = tm ? cleanTags(tm[1]).replace(/\s+/g, ' ').trim() : '';
      var am = block.match(/<td class="by">\s*<cite>([\s\S]*?)<\/cite>/);
      var author = am ? cleanTags(am[1]).trim() : '';
      var dm = block.match(/<em>(?:<a[^>]*>)?<span[^>]*>([\s\S]*?)<\/span>/);
      var postDate = '';
      if (dm) {
        var tm2 = dm[1].match(/title="(\d{4}-\d{1,2}-\d{1,2})/);
        postDate = tm2 ? tm2[1] : cleanTags(dm[1]).trim();
      }
      var nm = block.match(/<td class="num"><a[^>]*>(\d+)<\/a>/);
      var vm = block.match(/<em>(\d+)<\/em>/);
      threads.push({
        tid: tid, title: title, author: author, post_date: postDate,
        replies: nm ? +nm[1] : 0, views: vm ? +vm[1] : 0,
        is_activity: block.indexOf('activitysmall') >= 0
      });
    }
    return threads;
  }

  // ---------- 详情页 ----------
  function parseActBlock(html) {
    var i = html.indexOf('<div class="act pbm cl">');
    if (i < 0) return {};
    var blk = html.slice(i, i + 6000), fields = {};
    var re = /<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g, m;
    while ((m = re.exec(blk)) !== null) {
      var key = cleanTags(m[1]).trim().replace(/[:：]+$/, '');
      if (key === '开始时间' || key === '活动时间') {
        fields[key] = m[2];
      } else if (key && !fields[key]) {
        fields[key] = cleanTags(m[2]).replace(/\s+/g, ' ').trim();
      }
    }
    return fields;
  }

  function extractDtFromDd(ddRaw) {
    if (!ddRaw) return null;
    var m = ddRaw.match(/title="(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}(?::\d{1,2})?)"/);
    return normDt(m ? m[1] : cleanTags(ddRaw));
  }

  function parsePostTime(html) {
    var i = html.indexOf('发表于');
    if (i < 0) return null;
    var seg = html.slice(i, i + 300);
    var m = seg.match(/title="(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/) ||
            seg.match(/(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/);
    return m ? normDt(m[1]) : null;
  }

  // 按 <td> 嵌套深度找到当前单元格的闭合位置，避免正文内嵌表格时提前截断
  function extractTdBody(html, start) {
    var re = /<\/?td\b[^>]*>/gi;
    re.lastIndex = start;
    var depth = 1, m;
    while ((m = re.exec(html)) !== null) {
      if (m[0].charAt(1) === '/') {
        depth--;
        if (depth === 0) return html.slice(start, m.index);
      } else {
        depth++;
      }
    }
    return html.slice(start);
  }

  function parseFirstPost(html) {
    var tfRe = /<td\b[^>]*\bclass="t_f"[^>]*\bid="postmessage_\d+"[^>]*>/i;
    var m = tfRe.exec(html);
    if (!m) {
      var pcb = html.match(/<div class="pcb">([\s\S]*?)<\/div>/);
      if (!pcb) return '';
      var ptxt = cleanTags(pcb[1]);
      return ptxt.length > CONTENT_MAX ? ptxt.slice(0, CONTENT_MAX).trimEnd() + '…' : ptxt;
    }
    var frag = extractTdBody(html, m.index + m[0].length);
    var inner = tfRe.exec(frag);
    if (inner) frag = extractTdBody(frag, inner.index + inner[0].length);
    var txt = cleanTags(frag);
    return txt.length > CONTENT_MAX ? txt.slice(0, CONTENT_MAX).trimEnd() + '…' : txt;
  }

  function dedup(seq) {
    var seen = {}, out = [];
    seq.forEach(function (x) { if (!seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }

  function parseApplicants(html) {
    var approved = [], pending = [], totals = {};
    var re = /<h2>\s*(已通过|暂未通过)\s*\((\d+)\s*人\)\s*<\/h2>([\s\S]{0,500000}?)(?=<h2>|<div class="layout">|<\/body>)/g, m;
    while ((m = re.exec(html)) !== null) {
      var status = m[1], count = +m[2], seg = m[3];
      totals[status === '已通过' ? 'approved' : 'pending'] = count;
      var names = [];
      var liRe = /<li[^>]*>([\s\S]*?)<\/li>/g, li;
      while ((li = liRe.exec(seg)) !== null) {
        var pm = li[1].match(/<p>([\s\S]*?)<\/p>/);
        if (pm) {
          var name = cleanTags(pm[1]).replace(/\s+/g, ' ').trim();
          if (name) names.push(name);
        }
      }
      (status === '已通过' ? approved : pending).push.apply(
        (status === '已通过' ? approved : pending), names);
    }
    var tm = html.match(/id="applylist_\d+">([\s\S]*?)<\/table>/);
    if (tm) {
      var rowRe = /<tr>([\s\S]*?)<\/tr>/g, row;
      while ((row = rowRe.exec(tm[1])) !== null) {
        if (row[1].indexOf('<th') >= 0) continue;
        var cells = [], cRe = /<td[^>]*>([\s\S]*?)<\/td>/g, c;
        while ((c = cRe.exec(row[1])) !== null) cells.push(c[1]);
        if (cells.length < 4) continue;
        var nm = cells[0].match(/<a[^>]*>([^<]+)<\/a>/);
        if (!nm) continue;
        var n = cleanTags(nm[1]).trim();
        var st = cleanTags(cells[cells.length - 2]).replace(/\s+/g, ' ').trim();
        if (!n) continue;
        if (st.indexOf('已通过') >= 0) approved.push(n);
        else if (st.indexOf('暂未通过') >= 0 || st.indexOf('未通过') >= 0) pending.push(n);
      }
    }
    return { approved: dedup(approved), pending: dedup(pending), totals: totals };
  }

  function guessTimeFromText(text, defaultYear) {
    if (!text) return { start: null, end: null };
    var year = defaultYear || new Date().getFullYear();
    var m = text.match(/(20\d{2})\s*[-/年]?\s*(\d{1,2})\s*[-/月]?\s*(\d{1,2})\s*日?/);
    var y, mo, d;
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else {
      m = text.match(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
      if (!m) return { start: null, end: null };
      y = year; mo = +m[1]; d = +m[2];
    }
    var tail = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
    var tm = tail.match(/(\d{1,2}):(\d{2})/);
    var start = normDt(y + '-' + pad(mo) + '-' + pad(d) + ' ' + pad(+(tm ? tm[1] : 0)) + ':' + pad(+(tm ? tm[2] : 0)));
    var end = null;
    var seg = text.slice(m.index, m.index + m[0].length + 40);
    var rm = seg.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*[-—~至]\s*(?:(\d{1,2})\s*月)?(\d{1,2})\s*日/);
    if (rm) end = normDt(y + '-' + pad(rm[3] ? +rm[3] : mo) + '-' + pad(+rm[4]) + ' 23:59');
    return { start: start, end: end };
  }

  function parseThreadPage(html) {
    var fields = parseActBlock(html), out = {};
    var rawTime = fields['开始时间'] || fields['活动时间'] || '';
    var parts = rawTime ? cleanTags(rawTime).split('至') : [];
    var rawParts = rawTime ? rawTime.split('至') : [];
    out.activity_start = parts.length ? extractDtFromDd(rawParts[0]) : null;
    out.activity_end = parts.length > 1 ? extractDtFromDd(rawParts[1]) : null;
    out.time_tbd = cleanTags(rawTime).indexOf('商定') >= 0;
    out.activity_type = fields['活动类型'] || '';
    out.location = fields['活动地点'] || fields['集合地点'] || '';
    out.signup_deadline = normDt(fields['报名截止'] || '');
    var cm = (fields['已报名人数'] || '').match(/\d+/);
    out.signup_count = cm ? +cm[0] : null;
    out.post_time = parsePostTime(html);
    out.content = parseFirstPost(html);
    var ap = parseApplicants(html);
    out.approved_names = ap.approved;
    out.pending_names = ap.pending;
    out.approved_total = typeof ap.totals.approved === 'number' ? ap.totals.approved : ap.approved.length;
    out.pending_total = typeof ap.totals.pending === 'number' ? ap.totals.pending : ap.pending.length;
    return out;
  }

  // ---------- 通过 CORS 代理读取 GBK 页面 ----------
  function base64ToBytes(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function decodeRaw(buf, contentType, isGetJson, xDecoded) {
    var ct = (contentType || '').toLowerCase();
    var dec;
    if (xDecoded === 'utf-8') dec = 'utf-8';
    else if (ct.indexOf('gbk') >= 0 || ct.indexOf('gb2312') >= 0 || ct.indexOf('gb18030') >= 0) dec = 'gbk';
    else if (ct.indexOf('utf-8') >= 0) dec = 'utf-8';
    else dec = 'gbk';
    var text;
    try { text = new TextDecoder(dec).decode(buf); }
    catch (e) { text = new TextDecoder('utf-8').decode(buf); }
    if (isGetJson || text.charAt(0) === '{') {
      try {
        var j = JSON.parse(text);
        if (j && typeof j.contents === 'string') return new TextDecoder('gbk').decode(base64ToBytes(j.contents));
      } catch (e) {}
    }
    return text;
  }

  function fetchForumPage(url, proxyIdx, retry, force) {
    if (proxyIdx >= PROXIES.length) {
      return Promise.reject(new Error('代理均不可用'));
    }
    var isGetJson = proxyIdx === 3;
    // Worker 命中预热缓存，不加随机参数；点击刷新时带 fresh=1 绕过缓存；公共代理需绕缓存
    var target = proxyIdx === 0 ? url
      : url + (url.indexOf('?') >= 0 ? '&' : '?') + '_=' + Date.now() + Math.random().toString(16).slice(2);
    var proxyUrl = PROXIES[proxyIdx](target) + (proxyIdx === 0 && force ? '&fresh=1' : '');
    return fetch(proxyUrl, { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer().then(function (buf) {
          var html = decodeRaw(buf, r.headers.get('content-type'), isGetJson, r.headers.get('X-Decoded'));
          if (html.indexOf('normalthread_') < 0 && html.indexOf('act pbm cl') < 0) {
            throw new Error('返回内容非论坛页面');
          }
          return { html: html, fetchedAt: r.headers.get('X-Fetched-At') || null };
        });
      })
      .catch(function () {
        if (retry < 1) return fetchForumPage(url, proxyIdx, retry + 1, force);
        return fetchForumPage(url, proxyIdx + 1, 0, force);
      });
  }

  function mapLimit(items, limit, worker) {
    var idx = 0, results = new Array(items.length);
    function next() {
      if (idx >= items.length) return Promise.resolve();
      var i = idx++;
      return Promise.resolve().then(function () { return worker(items[i], i); })
        .then(function (res) { results[i] = res; })
        .catch(function () { results[i] = null; })
        .then(next);
    }
    var runners = [];
    for (var k = 0; k < Math.min(limit, items.length); k++) runners.push(next());
    return Promise.all(runners).then(function () { return results; });
  }

  function toLocalDate(s) {
    if (!s) return null;
    var m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }

  // ---------- 首选：专属代理（JSONP，绕过反代剥离 CORS 头的限制） ----------
  function fetchDedicatedProxy() {
    return new Promise(function (resolve, reject) {
      var cbName = 'SRVFLiveProxyCallback';
      var s = document.createElement('script');
      var done = false, timer = null;
      function finish(err, data) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (s.parentNode) s.parentNode.removeChild(s);
        try { delete global[cbName]; } catch (e) { global[cbName] = undefined; }
        if (err) reject(err); else resolve(data);
      }
      global[cbName] = function (data) { finish(null, data); };
      s.onerror = function () { finish(new Error('专属代理不可用')); };
      timer = setTimeout(function () { finish(new Error('专属代理超时')); }, 25000);
      s.src = LIVE_API + '&callback=' + cbName + '&_=' + Date.now();
      (document.head || document.documentElement).appendChild(s);
    });
  }

  function mergeDedicated(baseRaw, data) {
    var byTid = {};
    (baseRaw || []).forEach(function (a) { byTid[String(a.tid)] = Object.assign({}, a); });
    (data.activities || []).forEach(function (f) {
      var tid = String(f.tid);
      var merged = Object.assign({}, byTid[tid] || {});
      Object.keys(f).forEach(function (k) {
        if (f[k] !== undefined && f[k] !== null) merged[k] = f[k];
      });
      if (!merged.post_url) merged.post_url = BASE_URL + '/forum.php?mod=viewthread&tid=' + tid;
      byTid[tid] = merged;
    });
    return {
      list: Object.keys(byTid).map(function (k) { return byTid[k]; }),
      generatedAt: data.generated_at || (nowParts().dt + '+08:00')
    };
  }

  // ---------- 主入口：实时抓取并与现有数据合并 ----------
  // onList(snapshot, genAt) 在列表页抓取完成后立即回调，先刷新时间与列表，详情随后补充
  // 优先级：Cloudflare Worker → 公共 CORS 代理 → 专属 JSONP 代理 → 静态 JSON
  function refresh(baseRaw, onList, force) {
    return refreshViaProxies(baseRaw, onList, force).catch(function () {
      return fetchDedicatedProxy().then(function (data) {
        if (!data || !Array.isArray(data.activities) || !data.activities.length) {
          throw new Error('专属代理返回为空');
        }
        var merged = mergeDedicated(baseRaw, data);
        if (typeof onList === 'function') onList(merged.list, merged.generatedAt);
        return {
          ok: true, activities: merged.list, generatedAt: merged.generatedAt,
          live: true, source: 'dedicated', detailCount: data.activities.length,
          stubCount: data.activities.length
        };
      });
    });
  }

  function refreshViaProxies(baseRaw, onList, force) {
    var base = Array.isArray(baseRaw) ? baseRaw : [];
    var byTid = {};
    base.forEach(function (a) { byTid[String(a.tid)] = Object.assign({}, a); });
    var now = nowParts();

    return fetchForumPage(FORUM_URL, 0, 0, force).then(function (listRes) {
      var listHtml = listRes.html;
      var genAt = listRes.fetchedAt || (now.dt + '+08:00');
      var stubs = parseListPage(listHtml);
      if (!stubs.length) throw new Error('列表页无有效帖子');

      var detailQueue = [], seenQ = {};
      function enqueue(tid) {
        tid = String(tid);
        if (!seenQ[tid]) { seenQ[tid] = 1; detailQueue.push(tid); }
      }

      stubs.forEach(function (s) {
        var tid = String(s.tid), old = byTid[tid];
        if (!old) {
          enqueue(tid);
          return;
        }
        if ((s.title && s.title !== old.title) || s.replies !== old.replies || s.views !== old.views) {
          enqueue(tid);
        }
        old.title = s.title || old.title;
        old.author = s.author || old.author;
        old.replies = s.replies;
        old.views = s.views;
        if (!old.post_time && s.post_date) old.post_time = normDt(s.post_date + ' 00:00');
      });

      // 补充抓取列表中近期未结束的活动，以刷新报名名单与时间
      var today = new Date(now.date + 'T00:00:00');
      var upcoming = stubs.filter(function (s) {
        var a = byTid[String(s.tid)];
        if (!a) return false;
        var d = toLocalDate(a.activity_end) || toLocalDate(a.activity_start);
        return d && d >= today;
      }).sort(function (a, b) {
        var da = toLocalDate(byTid[String(a.tid)].activity_start) || new Date(9999, 0, 1);
        var db = toLocalDate(byTid[String(b.tid)].activity_start) || new Date(9999, 0, 1);
        return da - db;
      });
      for (var i = 0; i < upcoming.length && detailQueue.length < MAX_DETAILS; i++) {
        enqueue(upcoming[i].tid);
      }
      detailQueue = detailQueue.slice(0, MAX_DETAILS);

      // 列表信息已就绪，先回调刷新页面与「数据更新至」时间
      if (typeof onList === 'function') {
        var snapshot = Object.keys(byTid).map(function (k) { return Object.assign({}, byTid[k]); });
        onList(snapshot, genAt);
      }

      return mapLimit(detailQueue, CONCURRENCY, function (tid) {
        return fetchForumPage(BASE_URL + '/forum.php?mod=viewthread&tid=' + tid, 0, 0, force)
          .then(function (res) { return { tid: tid, info: parseThreadPage(res.html) }; });
      }).then(function (results) {
        var updated = 0;
        results.forEach(function (r) {
          if (!r) return;
          var tid = String(r.tid), info = r.info, a = byTid[tid] || { tid: tid };
          var stub = stubs.filter(function (s) { return String(s.tid) === tid; })[0];
          var start = info.activity_start, end = info.activity_end;
          if (!start) {
            var pt = info.post_time || (stub && stub.post_date);
            var ym = pt && String(pt).match(/(20\d{2})/);
            var yr = ym ? +ym[1] : null;
            var g = guessTimeFromText(stub ? stub.title : '', yr);
            start = g.start; end = end || g.end;
            if (!start) {
              g = guessTimeFromText(info.content || '', yr);
              start = start || g.start; end = end || g.end;
            }
          }
          Object.assign(a, {
            tid: tid,
            title: (stub && stub.title) || a.title || '',
            author: (stub && stub.author) || a.author || '',
            post_time: info.post_time || (stub && stub.post_date ? normDt(stub.post_date + ' 00:00') : null) || a.post_time,
            activity_type: info.activity_type || a.activity_type || '',
            activity_start: start,
            activity_end: end,
            time_tbd: !!info.time_tbd,
            signup_deadline: info.signup_deadline || a.signup_deadline,
            signup_count: info.signup_count,
            approved_names: info.approved_names,
            pending_names: info.pending_names,
            approved_total: info.approved_total,
            pending_total: info.pending_total,
            location: info.location || a.location || '',
            replies: stub ? stub.replies : a.replies,
            views: stub ? stub.views : a.views,
            post_url: BASE_URL + '/forum.php?mod=viewthread&tid=' + tid,
            content: info.content,
            first_seen: a.first_seen || now.dt,
            updated_at: now.dt
          });
          byTid[tid] = a;
          updated++;
        });

        var activities = Object.keys(byTid).map(function (k) { return byTid[k]; });
        return {
          ok: true,
          activities: activities,
          generatedAt: genAt,
          live: true,
          detailCount: updated,
          stubCount: stubs.length
        };
      });
    });
  }

  global.SRVFLive = { refresh: refresh, nowParts: nowParts };
})(window);
