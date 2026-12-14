#!/usr/bin/env node
/**
 * 按关键词提取一条公开微博下的评论，供主页「我的 → 微博评论提取」使用。
 *
 * 输入（GitHub Actions workflow_dispatch 映射为环境变量）：
 *   WB_REQUEST_ID  请求 id（结果按它归档）
 *   WB_URL         微博链接（也接受纯 mid/bid，或包含链接的分享文案）
 *   WB_KEYWORDS    关键词（空格 / 逗号 / 顿号分隔；留空表示不过滤）
 *   WB_MAX         最多返回多少条（默认 100，上限 200）
 *   WB_OUT         可选：输出文件，默认 weibo-comments.json
 *   WB_DRY         可选：1 时只打印、不写文件
 *
 * 说明：
 *   - 只用 m.weibo.cn 的公开访客接口，不登录、不读账号 Cookie；
 *   - 同时抓热评和热评下已返回的回复；
 *   - 评论直达链接使用已在浏览器验证过的
 *     https://m.weibo.cn/detail/<博文id>?comment_id=<评论id>；
 *   - 抓取失败也会写一条 status=error 的结果，让页面能显示原因。
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const OUT = path.resolve(process.cwd(), process.env.WB_OUT || 'weibo-comments.json');
const REQUEST_ID = String(process.env.WB_REQUEST_ID || ('manual-' + Date.now())).trim();
const RAW_URL = String(process.env.WB_URL || process.env.WB_MID || '').trim();
const RAW_KEYWORDS = String(process.env.WB_KEYWORDS || '');
const DRY = process.env.WB_DRY === '1';
const MAX_RESULTS = clamp(Number(process.env.WB_MAX) || 20, 1, 20);
const MAX_FETCH = 1500;
const MAX_PAGES = 40;
const FETCH_TIMEOUT_MS = 20000;
const PAGE_GAP_MS = 700;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
const log = (...parts) => console.log('[weibo-comments]', ...parts);

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function fetchTimed(url, options) {
  return fetch(url, Object.assign({}, options, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }));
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
  const body = new URLSearchParams({
    cb: 'visitor_gray_callback',
    ver: '20250916',
    request_id: requestId,
    tid: '',
    from: 'weibo',
    webdriver: 'false',
    rid: String(Date.now()) + Math.floor(Math.random() * 1000),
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
  if (!genRes.ok) throw new Error('genvisitor2 HTTP ' + genRes.status);
  const data = jsonpPayload(genText).data;
  if (!data || !data.tid) throw new Error('genvisitor2 no tid');
  if (data.sub && data.subp) {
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
  if (!jar.has('SUB') || !jar.has('SUBP')) throw new Error('visitor session has no SUB/SUBP');
  return jar;
}

async function openVisitorSession() {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await createVisitorSession();
    } catch (e) {
      lastError = e;
      log('visitor session attempt ' + attempt + ' failed:', e.message);
      if (attempt < 3) await sleep(2000 * attempt);
    }
  }
  throw lastError || new Error('visitor session failed');
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function cleanText(html) {
  return decodeEntities(String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseKeywords(raw) {
  const list = [];
  String(raw || '').split(/[\s,，、;；|]+/).forEach((item) => {
    const word = String(item || '').trim();
    if (word && list.indexOf(word) < 0 && list.length < 20) list.push(word);
  });
  return list;
}

function parseDate(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const t = Date.parse(text);
  return isFinite(t) ? new Date(t).toISOString() : text;
}

/* 从链接或分享文案里取博文 id（数字 mid 或 base62 的 bid，接口两者都接受）。 */
function postKeyFromInput(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  if (/^[A-Za-z0-9]{8,}$/.test(text) && !/^https?:/i.test(text)) return text;
  const urls = text.match(/https?:\/\/[^\s]+/g) || [];
  for (const raw of urls) {
    let url;
    try { url = new URL(raw); } catch (e) { continue; }
    const host = url.hostname.toLowerCase();
    const segs = url.pathname.split('/').filter(Boolean);
    if (host.endsWith('m.weibo.cn')) {
      if ((segs[0] === 'status' || segs[0] === 'detail') && segs[1]) return segs[1].replace(/[?#].*$/, '');
    }
    if (host.endsWith('weibo.com') || host.endsWith('weibo.cn')) {
      if (segs[0] === '2' && segs[1] === 'detail' && segs[2]) return segs[2];
      if (segs.length >= 2 && /^\d+$/.test(segs[0])) return segs[1];
      if ((segs[0] === 'status' || segs[0] === 'detail') && segs[1]) return segs[1];
    }
  }
  const m = text.match(/[?&](?:mid|id)=([A-Za-z0-9]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9]{8,}$/.test(text)) return text;
  return '';
}

function commentLink(postMid, comment, isReply) {
  const cid = isReply ? (comment.rootId || comment.id) : comment.id;
  let url = 'https://m.weibo.cn/detail/' + encodeURIComponent(postMid) + '?cid=' + encodeURIComponent(cid);
  if (isReply) url += '&rid=' + encodeURIComponent(comment.id);
  return url;
}

function appCommentLink(comment, isReply) {
  let scheme;
  if (isReply) {
    scheme = 'sinaweibo://detailbulletincomment?is_show_bulletin=2&comment_id=' +
      encodeURIComponent(comment.id) + '&anchor_id=' + encodeURIComponent(comment.rootId || comment.id);
  } else {
    scheme = 'sinaweibo://detailbulletincomment?is_show_bulletin=3&comment_id=' +
      encodeURIComponent(comment.id);
  }
  return 'https://weibo.cn/sinaurl?goto=' + encodeURIComponent(scheme);
}

async function collect(session, postKey) {
  const cookie = cookieHeader(session);
  const headers = { 'user-agent': UA, cookie, referer: 'https://m.weibo.cn/status/' + encodeURIComponent(postKey) };

  const postRes = await fetchTimed('https://m.weibo.cn/statuses/show?id=' + encodeURIComponent(postKey), { headers });
  if (!postRes.ok) throw new Error('读取博文失败 HTTP ' + postRes.status);
  const postJson = await postRes.json().catch(() => null);
  const postData = postJson && postJson.ok === 1 && postJson.data ? postJson.data : null;
  if (!postData) throw new Error('博文不存在、已删除或没有公开访问权限');
  const mid = String(postData.id || postData.mid || postData.idstr || postKey);
  const post = {
    mid,
    bid: String(postData.bid || ''),
    url: 'https://m.weibo.cn/detail/' + encodeURIComponent(mid),
    text: cleanText(postData.text).slice(0, 500),
    author: String((postData.user && postData.user.screen_name) || ''),
    authorId: String((postData.user && postData.user.id) || ''),
    createdAt: parseDate(postData.created_at),
    commentsCount: Number(postData.comments_count) || null
  };

  const collected = [];
  const seen = new Set();
  let totalReported = Number(post.commentsCount) || null;
  let loginRequired = false;

  const rememberTotal = (value) => {
    const n = Number(value);
    if (isFinite(n) && n > 0) totalReported = Math.max(totalReported || 0, n);
  };

  const addItem = (item, isReply, parent) => {
    if (!item || !item.id) return;
    const id = String(item.id);
    if (seen.has(id)) return;
    const text = cleanText(item.text);
    if (!text) return;
    seen.add(id);
    const rootId = String(item.rootid || (parent && parent.id) || item.id);
    const likes = item.like_count !== undefined ? item.like_count : item.like_counts;
    const pics = Array.isArray(item.pics) ? item.pics.length : (Array.isArray(item.pic_ids) ? item.pic_ids.length : 0);
    const record = {
      id,
      text,
      author: String((item.user && item.user.screen_name) || ''),
      authorId: String((item.user && item.user.id) || ''),
      likes: Number(likes) || 0,
      picCount: Number(item.pic_num) || pics,
      createdAt: parseDate(item.created_at),
      isReply: !!isReply,
      rootId
    };
    record.link = commentLink(mid, record, !!isReply);
    record.appLink = appCommentLink(record, !!isReply);
    collected.push(record);
  };

  const addHotflowData = (data) => {
    if (!data) return;
    rememberTotal(data.total_number);
    for (const item of (Array.isArray(data.data) ? data.data : [])) {
      addItem(item, false, null);
      for (const reply of (Array.isArray(item.comments) ? item.comments : [])) addItem(reply, true, item);
    }
  };

  /* 游客访问时，微博在翻页（max_id / page>=3）会 302 登录；这里统一识别并停止。 */
  const fetchJsonPage = async (url) => {
    const res = await fetchTimed(url, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      if (/passport|signin|login/i.test(loc)) loginRequired = true;
      return null;
    }
    if (!res.ok) throw new Error('读取评论失败 HTTP ' + res.status);
    const text = await res.text();
    if (/^\s*</.test(text)) {
      loginRequired = true;
      return null;
    }
    try { return JSON.parse(text); } catch (e) { return null; }
  };

  /* 1) 热评第一页（含接口随附的回复）。 */
  const hot0 = await fetchJsonPage('https://m.weibo.cn/comments/hotflow?id=' + mid + '&mid=' + mid + '&max_id_type=0');
  addHotflowData(hot0 && hot0.data);
  if (!hot0 || hot0.ok !== 1) loginRequired = true;

  /* 2) 最新排序第一页（max_id_type=1）：补足部分最新评论/回复。 */
  await sleep(PAGE_GAP_MS);
  const hot1 = await fetchJsonPage('https://m.weibo.cn/comments/hotflow?id=' + mid + '&mid=' + mid + '&max_id_type=1');
  addHotflowData(hot1 && hot1.data);

  /* 3) 最新评论分页（游客通常只能取前两页，之后会跳登录）。 */
  for (let page = 1; page <= 5; page += 1) {
    await sleep(PAGE_GAP_MS);
    const show = await fetchJsonPage('https://m.weibo.cn/api/comments/show?id=' + mid + '&page=' + page);
    const data = show && show.data;
    if (!data) break;
    rememberTotal(data.total_number);
    const list = Array.isArray(data.data) ? data.data : [];
    for (const item of list) addItem(item, false, null);
    if (!list.length) break;
    if (data.max && page >= Number(data.max)) break;
    if (collected.length >= MAX_FETCH) break;
  }

  const keywords = parseKeywords(RAW_KEYWORDS);
  const lowered = keywords.map((k) => k.toLowerCase());
  const matched = collected.filter((item) => {
    if (!lowered.length) return true;
    const text = item.text.toLowerCase();
    return lowered.some((word) => text.indexOf(word) >= 0);
  }).sort((a, b) => b.likes - a.likes || String(a.id).localeCompare(String(b.id)));
  const incomplete = !!(totalReported && collected.length < totalReported);
  const truncated = incomplete || matched.length > MAX_RESULTS;

  return {
    requestId: REQUEST_ID,
    status: 'ok',
    generatedAt: nowIso(),
    keywords,
    post,
    coverage: 'guest',
    loginRequired: loginRequired || incomplete,
    fetched: collected.length,
    matched: matched.length,
    totalReported,
    truncated,
    note: incomplete
      ? '游客访问只能获取热门第一页和最新前几页评论；更多评论需要登录微博后翻页。'
      : '',
    comments: matched.slice(0, MAX_RESULTS),
    error: null
  };
}

async function runWithSession(postKey) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const session = await openVisitorSession();
      return await collect(session, postKey);
    } catch (e) {
      lastError = e;
      log('attempt ' + attempt + ' failed:', e.message);
      if (attempt < 3) await sleep(2500 * attempt);
    }
  }
  throw lastError || new Error('comment extraction failed');
}

function readResultFile() {
  try {
    const data = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (data && typeof data === 'object' && data.results && typeof data.results === 'object') return data;
  } catch (e) {}
  return { updatedAt: '', results: {} };
}

function writeResult(result) {
  if (DRY) {
    log('dry run result:', JSON.stringify(result).slice(0, 800));
    return;
  }
  const file = readResultFile();
  file.results[result.requestId] = result;
  const handled = Array.isArray(file.handled) ? file.handled.map(String) : [];
  if (handled.indexOf(String(result.requestId)) < 0) handled.push(String(result.requestId));
  file.handled = handled.slice(-200);
  const ids = Object.keys(file.results).sort((a, b) =>
    String(file.results[b].generatedAt || '').localeCompare(String(file.results[a].generatedAt || '')));
  ids.slice(20).forEach((id) => { delete file.results[id]; });
  file.updatedAt = result.generatedAt;
  const tmp = OUT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n');
  fs.renameSync(tmp, OUT);
  log('wrote', OUT, 'request', result.requestId, 'status', result.status, 'comments', (result.comments || []).length);
}

async function main() {
  const keywords = parseKeywords(RAW_KEYWORDS);
  const base = {
    requestId: REQUEST_ID,
    status: 'error',
    generatedAt: nowIso(),
    keywords,
    post: null,
    fetched: 0,
    matched: 0,
    totalReported: null,
    truncated: false,
    comments: [],
    error: null
  };
  if (!RAW_URL) {
    base.error = '缺少微博链接';
    writeResult(base);
    return;
  }
  const postKey = postKeyFromInput(RAW_URL);
  if (!postKey) {
    base.error = '无法从链接里识别微博 id，请粘贴 m.weibo.cn 或带数字 / bid 的微博链接';
    writeResult(base);
    return;
  }
  try {
    const result = await runWithSession(postKey);
    result.keywords = keywords;
    writeResult(result);
  } catch (e) {
    base.error = e && e.message ? e.message : String(e);
    writeResult(base);
    console.error('[weibo-comments] failed:', base.error);
  }
}

main().catch((e) => {
  console.error('[weibo-comments] fatal:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
