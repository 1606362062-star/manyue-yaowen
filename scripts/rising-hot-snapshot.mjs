#!/usr/bin/env node
/**
 * 微博「实时上升热点」+「文娱热搜」快照。
 *
 * 只读 m.weibo.cn 的公开热搜接口（匿名访客身份）：实时上升取展开后的完整 100 条，
 * 文娱榜取完整 50 条，分别输出 rising-hot.json、weibo-ent.json。
 *
 * 不登录、不付费、不绕风控；抓不到就保留旧文件，绝不补数。
 *
 * 用法：
 *   node scripts/rising-hot-snapshot.mjs --dry-run --verbose
 *   node scripts/rising-hot-snapshot.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'rising-hot.json');
const OUT_ENT = path.resolve(ROOT, 'weibo-ent.json');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const API = 'https://m.weibo.cn/api/container/getIndex?containerid=106003type%3D25%26t%3D3%26disable_hot%3D1%26filter_type%3Drealtimehot';
const SOURCE_URL = 'https://s.weibo.com/top/summary';

const log = (...p) => { if (VERBOSE) console.log(...p); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function absorbCookies(jar, res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const raw of list) {
    const pair = String(raw).split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
  }
}

function cookieHeader(jar) {
  return [...jar].map(([k, v]) => k + '=' + v).join('; ');
}

function jsonpPayload(text) {
  const a = text.indexOf('(');
  const b = text.lastIndexOf(')');
  return JSON.parse(text.slice(a + 1, b));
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
  if (!genRes.ok) throw new Error('genvisitor2 HTTP ' + genRes.status);
  const data = jsonpPayload(await genRes.text()).data;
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
  log('visitor session HTTP', incRes.status, 'cookies=' + [...jar.keys()].join(','));
  if (!jar.has('SUB') || !jar.has('SUBP')) {
    throw new Error('visitor session has no SUB/SUBP (HTTP ' + incRes.status + ')');
  }
  return jar;
}

function cleanWord(value) {
  return String(value || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
}

function formatHeat(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (value >= 1e8) return (value / 1e8).toFixed(2) + '亿';
  if (value >= 1e4) return (value / 1e4).toFixed(1) + '万';
  return String(value);
}

async function fetchBoards(jar) {
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetch(API, {
        headers: {
          'user-agent': UA,
          referer: 'https://m.weibo.cn/',
          'x-requested-with': 'XMLHttpRequest',
          cookie: cookieHeader(jar)
        }
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(2000 * attempt);
      continue;
    }
    log('hot boards API HTTP', res.status, 'attempt=' + attempt);
    if (res.status !== 200) { lastError = 'HTTP ' + res.status; await sleep(1500 * attempt); continue; }
    let json;
    try { json = await res.json(); } catch (e) { lastError = 'JSON parse failed'; await sleep(1500); continue; }
    const cards = (json && json.data && json.data.cards) || [];
    const risingCard = cards.find((c) => c && String(c.title || '').includes('实时上升热点'));
    if (!risingCard || !Array.isArray(risingCard.card_group)) { lastError = '实时上升热点分组缺失'; await sleep(1200); continue; }
    // 文娱热搜分组的首行是一条带 title 的入口，正文行才有 desc。
    const entCard = cards.find((c) => c && Array.isArray(c.card_group) &&
      c.card_group.some((row) => /文娱热搜|文娱榜|娱乐榜/.test(String((row && row.title) || ''))));
    const ent = entCard ? entCard.card_group.filter((row) => row && row.desc) : [];
    return { rising: risingCard.card_group, ent };
  }
  throw new Error(lastError || 'unknown');
}

function buildItems(group) {
  const items = [];
  for (const row of group) {
    const word = cleanWord(row && (row.desc || row.word));
    if (!word || word.includes('查看更多')) continue;
    const raw = row.desc_extr;
    const heat = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    items.push({
      rank: items.length + 1,
      word,
      heat,
      heat_text: heat === null ? (typeof raw === 'string' && raw ? raw : null) : formatHeat(heat),
      scheme: row.scheme || ''
    });
    if (items.length >= 100) break;
  }
  return items;
}

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* 桌面公开接口的「实时上升热点」，列表比访客卡片更长 */
async function fetchDesktopRealtime() {
  const res = await fetch('https://weibo.com/ajax/side/hotSearch', {
    headers: { 'user-agent': DESKTOP_UA, referer: 'https://weibo.com/' }
  });
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const list = json && json.data && Array.isArray(json.data.realtime) ? json.data.realtime : [];
  return list.map((row) => {
    const word = cleanWord(row && (row.word || row.note));
    const heat = Number(row && row.num);
    return word ? { word, heat: Number.isFinite(heat) && heat > 0 ? heat : null } : null;
  }).filter(Boolean);
}

function mergeRealtime(items, extra) {
  const seen = new Set(items.map((it) => it.word));
  for (const row of extra) {
    if (!row.word || seen.has(row.word)) continue;
    seen.add(row.word);
    items.push({
      rank: items.length + 1,
      word: row.word,
      heat: row.heat,
      heat_text: row.heat === null ? null : formatHeat(row.heat),
      scheme: ''
    });
    if (items.length >= 100) break;
  }
  return items;
}

function buildEntItems(group) {
  const items = [];
  for (const row of group) {
    const word = cleanWord(row && (row.desc || row.word));
    if (!word || word.includes('查看更多')) continue;
    const raw = row.desc_extr;
    const heat = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    items.push({
      rank: items.length + 1,
      word,
      heat,
      heat_text: heat === null ? (typeof raw === 'string' && raw ? raw : null) : formatHeat(heat),
      scheme: row.scheme || ''
    });
    if (items.length >= 50) break;
  }
  return items;
}

/* 完整文娱榜（50 条）：访客身份下 filter_type=fun 的「文娱热点」卡片 */
async function fetchEntFull(jar) {
  const url = 'https://m.weibo.cn/api/container/getIndex?containerid=' +
    encodeURIComponent('106003type=25&t=3&disable_hot=1&filter_type=fun');
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer: 'https://m.weibo.cn/',
      'x-requested-with': 'XMLHttpRequest',
      cookie: cookieHeader(jar)
    }
  });
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const cards = (json && json.data && json.data.cards) || [];
  const card = cards.find((c) => c && Array.isArray(c.card_group) &&
    /文娱/.test(String(c.title || '')));
  if (!card) throw new Error('文娱榜分组缺失');
  return card.card_group.filter((row) => row && row.desc);
}

/* 完整「实时上升热点」（100 条）：访客身份下 filter_type=realtimespot 的展开页 */
async function fetchRisingFull(jar) {
  const url = 'https://m.weibo.cn/api/container/getIndex?containerid=' +
    encodeURIComponent('106003_-_type:25_-_filter_type:realtimespot');
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer: 'https://m.weibo.cn/',
      'x-requested-with': 'XMLHttpRequest',
      cookie: cookieHeader(jar)
    }
  });
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const cards = (json && json.data && json.data.cards) || [];
  const card = cards.find((c) => c && Array.isArray(c.card_group) &&
    /实时上升/.test(String(c.title || '')));
  if (!card) throw new Error('实时上升完整列表分组缺失');
  return card.card_group.filter((row) => row && row.desc);
}

async function main() {
  let jar = null;
  try {
    jar = await createVisitorSession();
  } catch (e) {
    log('session failed:', e.message);
  }
  let boards = null;
  if (jar) {
    try {
      boards = await fetchBoards(jar);
    } catch (e) {
      log('visitor boards failed:', e.message);
    }
  }
  let riseGroup = boards ? boards.rising : [];
  if (jar) {
    try {
      const full = await fetchRisingFull(jar);
      if (full.length > riseGroup.length) riseGroup = full;
    } catch (e) {
      log('full rising failed:', e.message);
    }
  }
  const items = riseGroup.length ? buildItems(riseGroup) : [];
  let method = boards ? 'public_visitor_session' : '';
  if (!items.length) {
    /* 访客接口失败时才用桌面实时榜兜底，避免主榜词条混进「实时上升」 */
    const realtime = await fetchDesktopRealtime().catch((e) => {
      log('desktop realtime failed:', e.message);
      return [];
    });
    mergeRealtime(items, realtime);
    if (realtime.length) method = 'desktop_ajax_fallback';
  }
  if (!items.length) throw new Error('实时上升热点为空');
  let entGroup = boards ? boards.ent : [];
  if (jar) {
    try {
      const full = await fetchEntFull(jar);
      if (full.length) entGroup = full;
    } catch (e) {
      log('full ent board failed:', e.message);
    }
  }
  const entItems = entGroup.length ? buildEntItems(entGroup) : [];

  const payload = {
    meta: {
      checked_at: new Date().toISOString(),
      source: '微博实时热搜 · 实时上升热点',
      source_url: SOURCE_URL,
      method: method || 'desktop_ajax',
      status: 'ok',
      total: items.length,
      note: '接口只给出「热度」字段，未单独给出阅读量与讨论量；页面不补数。'
    },
    items
  };

  if (VERBOSE) {
    console.log('meta', payload.meta);
    for (const it of items) console.log(`  #${it.rank} ${it.word} heat=${it.heat_text || '-'}`);
  }
  if (DRY) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('rising hot snapshot written:', OUT, 'total=' + items.length);

  if (entItems.length) {
    const entPayload = {
      meta: {
        checked_at: payload.meta.checked_at,
        source: '微博文娱热搜',
        source_url: 'https://m.weibo.cn/p/index?containerid=106003type%3D25%26t%3D3%26filter_type%3Dfun',
        method: 'public_visitor_session',
        status: 'ok',
        total: entItems.length,
        note: '文娱榜顺序即名次；热度来自接口 desc_extr。'
      },
      items: entItems
    };
    fs.writeFileSync(OUT_ENT, JSON.stringify(entPayload, null, 2) + '\n');
    console.log('weibo ent snapshot written:', OUT_ENT, 'total=' + entItems.length);
  } else {
    console.error('weibo ent board missing; keep existing weibo-ent.json');
  }
}

main().catch((e) => {
  console.error('weibo hot fetch failed (' + ((e && e.message) || e) + '); keep existing rising-hot.json / weibo-ent.json');
  process.exitCode = 0;
});
