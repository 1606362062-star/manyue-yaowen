#!/usr/bin/env node
/**
 * 微博公开访客页快照。
 *
 * 只读取 m.weibo.cn 的公开访客接口，不登录、不使用账号 Cookie、不绕过验证码。
 * 访客身份通过 passport.weibo.com 的公开 visitor 流程获取，属于正常的匿名访问。
 *
 * 用法：
 *   node scripts/weibo-snapshot.mjs --dry-run --verbose   # 只探测，不写文件
 *   node scripts/weibo-snapshot.mjs                        # 写 weibo.json（内容变化时）
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const OUT = path.resolve(process.cwd(), 'weibo.json');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

// 昵称号已通过 https://m.weibo.cn/n/<昵称> 的公开跳转解析为 UID（2026-12-09）。
const ACCOUNTS = [
  { id: 'liuyaowen', name: 'FM月亮来信', uid: '7768186064' },
  { id: 'yaowen', name: '刘耀文本人', uid: '6177367279' },
  { id: 'main', name: '文后数据组', uid: '3579419321' },
  { id: 'promo', name: '文后网宣组', uid: '6755959233' },
  { id: 'comment', name: '文后控评组', uid: '7195335657', nickname: '刘耀文月光汇集所' },
  { id: 'report', name: '文后音源组', uid: '3157145971', nickname: 'SilverTape_刘耀文音乐磁带' }
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
const FETCH_TIMEOUT_MS = 20000;

/* 单次网络抖动不应让整批快照停摆：每个请求 20 秒超时，访客会话最多重试 3 次。 */
function fetchTimed(url, options) {
  return fetch(url, Object.assign({}, options, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }));
}

function log(...parts) {
  if (VERBOSE) console.log(...parts);
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorbCookies(jar, res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const pair = line.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

function jsonpPayload(text) {
  const start = text.indexOf('({');
  const end = text.lastIndexOf('})');
  if (start < 0 || end < 0) throw new Error('unexpected JSONP response');
  return JSON.parse(text.slice(start + 1, end + 1));
}

async function createVisitorSession() {
  const jar = new Map();
  const requestId = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const rid = String(Date.now()) + Math.floor(Math.random() * 1000);

  const body = new URLSearchParams({
    cb: 'visitor_gray_callback',
    ver: '20250916',
    request_id: requestId,
    tid: '',
    from: 'weibo',
    webdriver: 'false',
    rid,
    return_url: 'https://m.weibo.cn/'
  });

  const genRes = await fetchTimed('https://visitor.passport.weibo.cn/visitor/genvisitor2', {
    method: 'POST',
    headers: {
      'user-agent': UA,
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://visitor.passport.weibo.cn',
      referer: 'https://visitor.passport.weibo.cn/'
    },
    body
  });
  absorbCookies(jar, genRes);
  const genText = await genRes.text();
  log('genvisitor2: HTTP', genRes.status);
  if (!genRes.ok) throw new Error('genvisitor2 HTTP ' + genRes.status);

  let data;
  try {
    data = jsonpPayload(genText).data;
  } catch (e) {
    throw new Error('genvisitor2 parse failed: ' + genText.slice(0, 160));
  }
  if (!data || !data.tid) throw new Error('genvisitor2 no tid');
  if (data.sub && data.subp) {
    // 某些边缘节点只在 JSON 里返回 sub/subp，直接补进会话兜底。
    if (!jar.has('SUB')) jar.set('SUB', data.sub);
    if (!jar.has('SUBP')) jar.set('SUBP', data.subp);
  }

  const incUrl = 'https://visitor.passport.weibo.cn/visitor/visitor?a=incarnate' +
    '&t=' + encodeURIComponent(data.tid) +
    '&w=2&c=' + encodeURIComponent(String(data.confidence || 100)) +
    '&gc=&cb=cross_domain&from=weibo&_rand=' + Math.random();
  const incRes = await fetchTimed(incUrl, {
    headers: { 'user-agent': UA, referer: 'https://visitor.passport.weibo.cn/' },
    redirect: 'manual'
  });
  absorbCookies(jar, incRes);
  log('incarnate: HTTP', incRes.status, 'cookies=' + [...jar.keys()].join(','));
  if (!jar.has('SUB') || !jar.has('SUBP')) {
    throw new Error('visitor session has no SUB/SUBP (HTTP ' + incRes.status + ')');
  }
  return jar;
}

async function openVisitorSession() {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await createVisitorSession();
    } catch (e) {
      lastError = e;
      log('visitor session attempt ' + attempt + ' failed:', e.message);
      if (attempt < 3) await sleep(2500 * attempt);
    }
  }
  throw lastError || new Error('visitor session failed');
}

const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

function parseWeiboDate(raw) {
  const s = String(raw || '').trim();
  const m = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-]\d{4}) (\d{4})$/.exec(s);
  if (m) {
    const mm = MONTHS[m[1]] || '01';
    const dd = String(m[2]).padStart(2, '0');
    const iso = `${m[7]}-${mm}-${dd}T${m[3]}:${m[4]}:${m[5]}${m[6].slice(0, 3)}:${m[6].slice(3)}`;
    return {
      ms: Date.parse(iso),
      iso,
      display: `${m[7]}-${mm}-${dd} ${m[3]}:${m[4]}`
    };
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    return { ms: d.getTime(), iso: d.toISOString(), display: s };
  }
  return { ms: 0, iso: s, display: s };
}

function cleanText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function collectMblogs(cards, out) {
  for (const card of cards || []) {
    if (card && card.mblog) out.push(card.mblog);
    if (card && Array.isArray(card.card_group)) collectMblogs(card.card_group, out);
  }
}

async function fetchAccount(session, account) {
  const url = 'https://m.weibo.cn/api/container/getIndex?type=uid&value=' +
    encodeURIComponent(account.uid) + '&containerid=107603' + encodeURIComponent(account.uid);
  let lastStatus = 0;
  let lastError = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetchTimed(url, {
        headers: {
          'user-agent': UA,
          referer: 'https://m.weibo.cn/u/' + account.uid,
          cookie: cookieHeader(session)
        }
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(2000 * attempt);
      continue;
    }
    lastStatus = res.status;
    log(account.id + ': API HTTP', res.status, 'attempt=' + attempt);
    if (res.status === 200) {
      let json;
      try { json = await res.json(); } catch (e) {
        lastError = 'JSON parse failed';
        await sleep(1500);
        continue;
      }
      if (!json || json.ok !== 1) {
        lastError = 'API ok=' + (json && json.ok);
        await sleep(1500);
        continue;
      }
      const mblogs = [];
      collectMblogs(json.data && json.data.cards, mblogs);
      if (!mblogs.length) {
        lastError = 'no mblog in cards';
        break;
      }
      const posts = mblogs.map((mb) => {
        const t = parseWeiboDate(mb.created_at);
        const mblogid = mb.mblogid || mb.mid;
        return {
          mid: String(mb.mid || ''),
          mblogid: String(mblogid || ''),
          created_at: String(mb.created_at || ''),
          published_at: t.display,
          published_iso: t.iso,
          text: cleanText(mb.text),
          url: 'https://m.weibo.cn/status/' + encodeURIComponent(mblogid),
          screen_name: mb.user && mb.user.screen_name ? String(mb.user.screen_name) : ''
        };
      }).filter((p) => p.mid || p.mblogid).sort((a, b) => {
        const ta = parseWeiboDate(a.created_at).ms;
        const tb = parseWeiboDate(b.created_at).ms;
        return tb - ta;
      });
      if (!posts.length) {
        lastError = 'no usable mblog';
        break;
      }
      return {
        status: 'ok',
        http: res.status,
        latest: posts[0],
        posts: posts.slice(0, 3)
      };
    }
    if (res.status === 432 || res.status === 403 || res.status === 429) {
      lastError = 'HTTP ' + res.status;
      await sleep(2500 * attempt);
      continue;
    }
    lastError = 'HTTP ' + res.status;
    await sleep(1500);
    break;
  }
  return { status: 'error', http: lastStatus, error: lastError || 'unknown error', latest: null, posts: [] };
}

function contentKey(accounts) {
  return accounts.map((a) => [
    a.id,
    a.status,
    a.latest ? a.latest.mid : '',
    a.latest ? a.latest.published_at : ''
  ].join(':')).join('|');
}

async function main() {
  const started = nowIso();
  log('start', started);

  let session;
  try {
    session = await openVisitorSession();
  } catch (e) {
    console.error('weibo timelines unavailable (' + ((e && e.message) || e) + '); keep existing weibo.json');
    return;
  }
  const accounts = [];
  for (let i = 0; i < ACCOUNTS.length; i++) {
    const account = ACCOUNTS[i];
    const result = await fetchAccount(session, account);
    const entry = {
      id: account.id,
      name: account.name,
      uid: account.uid,
      nickname: account.nickname || '',
      status: result.status,
      http: result.http,
      checked_at: nowIso(),
      latest: result.latest,
      posts: result.posts || []
    };
    if (result.status !== 'ok') entry.error = result.error;
    accounts.push(entry);
    if (VERBOSE) {
      const latest = entry.latest;
      console.log(`${account.name} (${account.uid}) status=${entry.status} http=${entry.http}` +
        (latest ? ` latest=${latest.published_at} mid=${latest.mid} text=${latest.text.slice(0, 50)}` : ` error=${entry.error || ''}`));
    }
    if (i < ACCOUNTS.length - 1) await sleep(1300);
  }

  const okCount = accounts.filter((a) => a.status === 'ok').length;
  const summary = {
    checked_at: nowIso(),
    ok: okCount === accounts.length,
    ok_count: okCount,
    total: accounts.length
  };

  if (DRY) {
    console.log(JSON.stringify({ meta: summary, accounts }, null, 2));
    if (okCount === 0) process.exitCode = 1;
    return;
  }

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  const oldById = new Map(((old && old.accounts) || []).map((a) => [a.id, a]));

  // 抓取失败的号保留上次最新一条，页面可以继续显示并标记为旧数据。
  for (const entry of accounts) {
    if (entry.status !== 'ok' && !entry.latest) {
      const prev = oldById.get(entry.id);
      if (prev && prev.latest) {
        entry.latest = prev.latest;
        entry.posts = prev.posts || [];
        entry.stale = true;
      }
    }
  }

  if (okCount === 0) {
    console.error('all accounts failed; keep existing weibo.json');
    process.exitCode = 1;
    return;
  }

  const next = { meta: summary, accounts };
  const changed = !old || contentKey(old.accounts || []) !== contentKey(accounts);
  if (!changed) {
    console.log('weibo snapshot unchanged');
    return;
  }

  fs.writeFileSync(OUT, JSON.stringify(next, null, 2) + '\n');
  console.log('weibo snapshot written:', OUT, 'ok=' + okCount + '/' + accounts.length);
}

main().catch((e) => {
  console.error('fatal:', e && e.stack || e);
  process.exit(1);
});
