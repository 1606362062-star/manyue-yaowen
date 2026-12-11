#!/usr/bin/env node
/**
 * 猫眼专业版 · 综艺热度榜快照（公开微博，免登录）。
 *
 * 猫眼专业版每天上午在微博发布前一日「综艺TOP10」：
 *   #xxx登猫眼综艺热度榜TOP1# 猫眼专业版榜单·12月9日综艺TOP10
 *   冠军：平台 播出 #节目# 猫眼昨日热度值9793.23
 *   第4名：…… 第5名：……
 *
 * 只读公开微博正文（含展开全文），不登录、不抓图、不绕接口风控。
 * 只记录 TOP10 名次；前三名附带猫眼昨日热度值，4–10 名只有名次。
 * 未进 TOP10 的节目记 listed=false，页面显示「-」。
 *
 * 用法：
 *   node scripts/maoyan-variety-snapshot.mjs --dry-run --verbose
 *   node scripts/maoyan-variety-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const OUT = path.resolve(process.cwd(), 'maoyan-variety.json');
const MAOYAN_UID = '5585973943';
const MAOYAN_URL = 'https://weibo.com/u/' + MAOYAN_UID;
const API = 'https://m.weibo.cn/api/container/getIndex?type=uid&value=' + MAOYAN_UID + '&containerid=107603' + MAOYAN_UID;
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const SHOWS = [
  {
    id: 'shengsheng',
    name: '声生不息 · 天涯共此时',
    // 当前季叫「声生不息·天涯共此时」；旧季（大湾区/宝岛/港乐）不算。
    match: (name) => /声生不息/.test(name) && !/大湾区|宝岛|港乐|金曲/.test(name)
  },
  {
    id: 'yushan2',
    name: '宇宙闪烁请注意2',
    // 猫眼榜可能写「宇宙闪烁请注意2」或「宇宙闪烁请注意 第二季」。
    match: (name) => /宇宙闪烁请注意/.test(name)
  }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const log = (...parts) => { if (VERBOSE) console.log(...parts); };

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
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

  const genRes = await fetch('https://visitor.passport.weibo.cn/visitor/genvisitor2', {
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
  log('genvisitor2 HTTP', genRes.status);
  if (!genRes.ok) throw new Error('genvisitor2 HTTP ' + genRes.status);

  let data;
  try { data = jsonpPayload(genText).data; } catch (e) {
    throw new Error('genvisitor2 parse failed: ' + genText.slice(0, 160));
  }
  if (!data || !data.tid) throw new Error('genvisitor2 no tid');
  if (data.sub && data.subp) {
    if (!jar.has('SUB')) jar.set('SUB', data.sub);
    if (!jar.has('SUBP')) jar.set('SUBP', data.subp);
  }

  const incUrl = 'https://visitor.passport.weibo.cn/visitor/visitor?a=incarnate' +
    '&t=' + encodeURIComponent(data.tid) +
    '&w=2&c=' + encodeURIComponent(String(data.confidence || 100)) +
    '&gc=&cb=cross_domain&from=weibo&_rand=' + Math.random();
  const incRes = await fetch(incUrl, {
    headers: { 'user-agent': UA, referer: 'https://visitor.passport.weibo.cn/' },
    redirect: 'manual'
  });
  absorbCookies(jar, incRes);
  log('incarnate HTTP', incRes.status, 'cookies=' + [...jar.keys()].join(','));
  if (!jar.has('SUB') || !jar.has('SUBP')) {
    throw new Error('visitor session has no SUB/SUBP (HTTP ' + incRes.status + ')');
  }
  return jar;
}

function cleanText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function parseBoardDate(text, createdAt) {
  const m = /猫眼专业版榜单·\s*(\d{1,2})月(\d{1,2})日综艺TOP10/.exec(text);
  if (!m) return null;
  const base = new Date(createdAt);
  const year = Number.isFinite(base.getTime()) ? base.getFullYear() : new Date().getFullYear();
  const mm = String(Number(m[1])).padStart(2, '0');
  const dd = String(Number(m[2])).padStart(2, '0');
  return year + '-' + mm + '-' + dd;
}

function parseTop10(text) {
  const lines = String(text || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    const m = /^(冠军|亚军|季军)：(.+?)播出\s*#([^#]+)#\s*猫眼昨日热度值\s*([\d.]+)/.exec(line);
    if (!m) continue;
    const rank = { 冠军: 1, 亚军: 2, 季军: 3 }[m[1]];
    rows.push({
      rank,
      name: m[3].trim(),
      platform: m[2].trim(),
      heat: Number(m[4])
    });
  }

  const restLine = lines.find((line) => /第4名：/.test(line)) || '';
  for (const part of restLine.split(/(?=第\d+名：)/)) {
    const m = /^第(\d+)名：(.+)$/.exec(part.trim());
    if (!m) continue;
    const rank = Number(m[1]);
    if (rank < 4 || rank > 10) continue;
    if (rows.some((row) => row.rank === rank)) continue;
    rows.push({ rank, name: m[2].trim(), platform: '', heat: null });
  }

  rows.sort((a, b) => a.rank - b.rank);
  return rows.slice(0, 10);
}

function findShow(rows, show) {
  for (const row of rows) {
    if (show.match(row.name)) return row;
  }
  return null;
}

async function fetchTimeline(session) {
  const res = await fetch(API, {
    headers: {
      'user-agent': UA,
      referer: 'https://m.weibo.cn/u/' + MAOYAN_UID,
      cookie: cookieHeader(session)
    }
  });
  log('timeline HTTP', res.status);
  if (!res.ok) throw new Error('timeline HTTP ' + res.status);
  const json = await res.json();
  if (!json || json.ok !== 1) throw new Error('timeline ok=' + (json && json.ok));
  const cards = (json.data && json.data.cards) || [];
  const posts = [];
  for (const card of cards) {
    if (card && card.mblog) posts.push(card.mblog);
  }
  return posts;
}

async function fetchFullPost(session, id) {
  const res = await fetch('https://m.weibo.cn/statuses/show?id=' + encodeURIComponent(id), {
    headers: {
      'user-agent': UA,
      referer: 'https://m.weibo.cn/detail/' + id,
      cookie: cookieHeader(session)
    }
  });
  log('status show HTTP', res.status);
  if (!res.ok) throw new Error('status show HTTP ' + res.status);
  const json = await res.json();
  if (!json || json.ok !== 1 || !json.data) throw new Error('status show ok=' + (json && json.ok));
  return json.data;
}

function pickCandidate(posts) {
  for (const post of posts) {
    const text = cleanText(post.text);
    if (/猫眼专业版榜单·\s*\d{1,2}月\d{1,2}日综艺TOP10/.test(text)) return post;
  }
  return null;
}

async function main() {
  log('start', nowIso());
  const session = await createVisitorSession();
  const posts = await fetchTimeline(session);
  log('timeline posts', posts.length);

  const candidate = pickCandidate(posts);
  if (!candidate) throw new Error('no 综艺TOP10 post in latest timeline');

  const id = String(candidate.mblogid || candidate.mid || '');
  if (!id) throw new Error('candidate has no id');

  let full = null;
  try {
    full = await fetchFullPost(session, id);
  } catch (e) {
    log('full post failed, fallback to timeline text:', e.message);
  }

  const text = cleanText(full ? full.text : candidate.text);
  const boardDate = parseBoardDate(text, candidate.created_at);
  if (!boardDate) throw new Error('cannot parse board date');

  const top10 = parseTop10(text);
  if (!top10.length) throw new Error('cannot parse TOP10 rows');

  const programs = {};
  for (const show of SHOWS) {
    const row = findShow(top10, show);
    programs[show.id] = {
      id: show.id,
      name: show.name,
      listed: !!row,
      rank: row ? row.rank : null,
      heat: row && Number.isFinite(row.heat) ? row.heat : null,
      board_name: row ? row.name : null,
      board_platform: row ? row.platform : ''
    };
  }

  const payload = {
    meta: {
      checked_at: nowIso(),
      status: 'ok',
      source: '猫眼专业版 · 微博公开榜单',
      source_url: 'https://m.weibo.cn/status/' + id,
      account_url: MAOYAN_URL,
      board: '综艺TOP10',
      board_date: boardDate,
      published_at: String(candidate.created_at || ''),
      top_count: top10.length,
      note: '猫眼每天上午发布前一日综艺热度 TOP10；前三名有热度值，4–10 名只有名次；未进 TOP10 记 unlisted，页面显示「-」。'
    },
    programs,
    top10
  };

  if (VERBOSE) {
    console.log(JSON.stringify(payload, null, 2));
  }
  if (DRY) return;

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('maoyan variety snapshot written:', OUT, 'board_date=' + boardDate, 'top=' + top10.length);
  for (const show of SHOWS) {
    const p = programs[show.id];
    console.log('  ' + show.id + ' listed=' + p.listed + (p.rank ? ' rank=' + p.rank : '') + (p.heat ? ' heat=' + p.heat : ''));
  }
}

main().catch((e) => {
  const message = String((e && e.message) || e);
  // 当天还没发榜属于正常情况，不算采集失败；等 6 小时后再看。
  const benign = /no 综艺TOP10 post/.test(message);
  console.error('maoyan variety fetch failed:', message);
  /* 失败也记下检查时间：否则文件里的 checked_at 永远不前进，
     调度会每 5 分钟重试一次，把每一轮采集都标成失败。 */
  try {
    const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    prev.meta = Object.assign({}, prev.meta, {
      checked_at: nowIso(),
      status: benign ? 'empty' : 'error',
      error: message.slice(0, 200)
    });
    if (!DRY) fs.writeFileSync(OUT, JSON.stringify(prev, null, 2) + '\n');
  } catch (err) {}
  console.error('keep existing maoyan-variety.json');
  process.exitCode = benign ? 0 : 1;
});
