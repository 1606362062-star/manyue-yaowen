#!/usr/bin/env node
/**
 * 芒果TV公开数据整理：弹幕量与评论量（声生不息·天涯共此时 / 专辑 918293）。
 *
 * 只读取公开页面与公开接口，不登录、不带账号信息。
 * 数据来源：
 *   - 正片列表：pcweb.api.mgtv.com/list/master（按月份分页）
 *   - 弹幕量：galaxy.bz.mgtv.com/rdbarrage（按 60 秒窗口累加，量即公开弹幕条数）
 *   - 评论量：comment.mgtv.com/v4/comment/getCount（页面「讨论」Tab 展示的评论数）
 *
 * 频率约束（与爱奇艺脚本一致，避免打扰对方）：
 *   - 弹幕：上线 36 小时内的新内容跟随评论 10 分钟窗口同步刷新，其余同一视频 6 小时内最多统计一次；
 *   - 评论：同一视频 10 分钟内最多读取一次，访问受限后 6 小时内不重试；
 *   - 弹幕窗口请求并发 3，逐个之间留间隔；任一窗口重试仍失败则保留上一次真实值，
 *     不估算、不补数。
 *
 * 用法：
 *   node scripts/mango-metrics.mjs --dry-run --verbose
 *   node scripts/mango-metrics.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OUT = path.resolve(process.cwd(), 'mango-metrics.json');
const ALBUM_ID = '918293';
const ALBUM_URL = `https://www.mgtv.com/h/${ALBUM_ID}.html`;
const PROGRAM = '声生不息·天涯共此时';
const PLATFORM = '芒果TV';
const SEED_VID = process.env.MANGO_SEED_VID || '24850964';
const MAX_ITEMS = 6;
const DANMAKU_TTL = 6 * 60 * 60 * 1000;
const DANMAKU_TTL_FRESH = 10 * 60 * 1000;
const DANMAKU_FRESH_DAYS = 36 * 60 * 60 * 1000;
const DANMAKU_ZERO_TTL = 30 * 60 * 1000;
const DANMAKU_TTL_JITTER = 2 * 60 * 60 * 1000;
const DANMAKU_REFRESH_PER_RUN = 8;
const COMMENT_TTL = 10 * 60 * 1000;
const COMMENT_BLOCK_TTL = 6 * 60 * 60 * 1000;
const WINDOW_MS = 60 * 1000;
const MAX_WINDOWS = 300;
const CONCURRENCY = 3;

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const FORCE_REFRESH = args.has('--force');
const VERBOSE = args.has('--verbose') || DRY;
const nowIso = () => new Date().toISOString();

function log(...parts) {
  if (VERBOSE) console.log(...parts);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function recent(iso, ttl) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) && Date.now() - t < ttl;
}
function freshRelease(date) {
  const t = Date.parse(String(date || '').slice(0, 10) + 'T00:00:00+08:00');
  return Number.isFinite(t) && Date.now() - t < DANMAKU_FRESH_DAYS;
}
function danmakuTtl(vid, date) {
  if (freshRelease(date)) return DANMAKU_TTL_FRESH;
  const text = String(vid || '');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return DANMAKU_TTL + (hash % (DANMAKU_TTL_JITTER + 1));
}
let danmakuRefreshed = 0;
function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}
function readExisting() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch (e) {
    return null;
  }
}

/* 芒果 pcweb 接口要求的 tk2：base64(did|pno|ver|clit) 反转 */
function makeTk2() {
  const raw = `did=${crypto.randomUUID()}|pno=1030|ver=0.3.0301|clit=${Math.floor(Date.now() / 1000)}`;
  const b64 = Buffer.from(raw).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  return Array.from(b64).reverse().join('');
}
function apiUrl(base, params) {
  const query = Object.keys(params)
    .map((k) => k + '=' + encodeURIComponent(params[k]))
    .join('&');
  return base + '?' + query;
}

async function get(url, { timeout = 20000, headers = {}, as = 'json' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': UA,
        accept: as === 'json' ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: ALBUM_URL,
        ...headers
      }
    });
    if (!res.ok) {
      const error = new Error('HTTP ' + res.status);
      error.status = res.status;
      throw error;
    }
    if (as === 'text') return await res.text();
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
      await sleep(90 + Math.random() * 60);
    }
  }
  const workers = Math.min(limit, items.length) || 1;
  await Promise.all(Array.from({ length: workers }, run));
  return results;
}

/* ---------- 正片列表 ---------- */
function masterUrl(extra) {
  return apiUrl('https://pcweb.api.mgtv.com/list/master', {
    _support: '10000000',
    filterpre: 'true',
    vid: SEED_VID,
    cid: ALBUM_ID,
    pn: '1',
    ps: '60',
    platform: '4',
    src: 'mgtv',
    tk2: makeTk2(),
    ...(extra || {})
  });
}
function parseDuration(text) {
  const parts = String(text || '').split(':').map((n) => Number(n));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return parts[0] || null;
}
function episodeRank(title) {
  const m = String(title || '').match(/^第\s*(\d+)\s*期\s*(上|下)?/);
  if (!m) return null;
  const partOrder = { 上: 0, 下: 1 };
  return { no: Number(m[1]), part: m[2] || '', order: partOrder[m[2]] ?? 5 };
}
function episodeLabel(title) {
  const r = episodeRank(title);
  return r ? `第${r.no}期${r.part}` : '正片';
}
function bjToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function updateInfo(it) {
  const t1 = String(it.t1 || '').trim();
  const t3 = String(it.t3 || '').trim();
  const all = t1 + ' ' + t3;
  const special = all.match(/(超前营业|加更版)(?:第)?\s*(\d+)\s*期/);
  const main = episodeRank(t1);
  const isSpecial = Boolean(special);
  const label = isSpecial
    ? (special[1] === '超前营业'
        ? `第${Number(special[2]) + 1}期超前营业`
        : `${special[1]}第${special[2]}期`)
    : (main ? episodeLabel(t1) : '');
  const split = t1.split('：');
  const text = split.length > 1 ? split.slice(1).join('：').trim() : t1;
  const date = String(it.t2 || '').match(/^\d{4}-\d{2}-\d{2}/);
  return {
    label,
    text: text || t1,
    title: t1,
    date: date ? date[0] : '',
    url: `https://www.mgtv.com/b/${ALBUM_ID}/${it.video_id}.html`,
    videoId: String(it.video_id),
    kind: isSpecial ? 'special' : (main ? 'main' : 'preview')
  };
}
async function collectUpdates() {
  const data = await get(masterUrl({ filterpre: 'false' }), { headers: { origin: 'https://www.mgtv.com' } });
  const list = ((data && data.data && data.data.list) || [])
    .filter((it) => it && it.video_id && /^\d{4}-\d{2}-\d{2}/.test(String(it.t2 || '')));
  const day = (it) => String(it.t2).slice(0, 10);
  const today = bjToday();
  const past = list.filter((it) => day(it) <= today)
    .sort((a, b) => day(b).localeCompare(day(a)) || Number(b.video_id) - Number(a.video_id));
  const future = list.filter((it) => day(it) > today)
    .sort((a, b) => day(a).localeCompare(day(b)) || Number(a.video_id) - Number(b.video_id));
  return {
    latest: past.length ? updateInfo(past[0]) : null,
    next: future.length ? updateInfo(future[0]) : null
  };
}

function isoDay(value) {
  const m = String(value || '').match(/^\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}
function episodePageUrl(vid) {
  return `https://www.mgtv.com/b/${ALBUM_ID}/${vid}.html`;
}
function mediaCover(it) {
  const src = String((it && (it.image || it.pic || it.cover || it.img || it.poster || '')) || '').trim();
  const hitv = src.match(/^(https?:\/\/[^/]*hitv\.com[^?#]+?\.(?:jpe?g|png|webp))(?:_\d+x\d+\.(?:jpe?g|png|webp)|_\d+)?(?:[?#].*)?$/i);
  if (hitv) return hitv[1] + '?x-oss-process=image/resize,w_360';
  return /^https?:\/\//i.test(src) ? src : '';
}
function clipItem(it, group, label) {
  return {
    key: String(it.video_id),
    tvId: String(it.video_id),
    kind: 'clip',
    group,
    label,
    title: String(it.t1 || label || ''),
    pageUrl: episodePageUrl(it.video_id),
    cover: mediaCover(it),
    durationSec: parseDuration(it.time),
    date: isoDay(it.t2),
    danmaku: null,
    comments: null,
    capturedAt: null,
    danmakuCapturedAt: null,
    commentCapturedAt: null,
    commentCheckedAt: null,
    commentBlockedUntil: null,
    note: ''
  };
}
async function collectCatalog() {
  const seed = await get(masterUrl(), { headers: { origin: 'https://www.mgtv.com' } });
  const months = ((seed && seed.data && seed.data.tab_m) || []).map((t) => String(t.m)).filter(Boolean);
  const monthList = months.length ? months : [''];
  const rows = new Map();
  for (const month of monthList) {
    const data = await get(masterUrl(month ? { month } : {}), { headers: { origin: 'https://www.mgtv.com' } });
    const list = (data && data.data && data.data.list) || [];
    for (const it of list) {
      if (it && it.video_id) rows.set(String(it.video_id), it);
    }
  }

  const main = [];
  const special = [];
  const extra = [];
  const companion = [];
  const tidbits = [];
  const seenTidbits = new Set();
  const addTidbit = (it, label) => {
    const vid = String(it.video_id);
    if (seenTidbits.has(vid)) return;
    seenTidbits.add(vid);
    const ep = clipItem(it, 'tidbits', label);
    tidbits.push(ep);
  };

  for (const it of rows.values()) {
    const t1 = String(it.t1 || '').trim();
    const t3 = String(it.t3 || '').trim();
    const rank = episodeRank(t1);
    if (rank) {
      main.push({
        tvId: String(it.video_id),
        title: t1,
        duration: parseDuration(it.time),
        rank,
        date: isoDay(it.t2),
        cover: mediaCover(it),
        pageUrl: episodePageUrl(it.video_id)
      });
      continue;
    }
    if (/^超前营业/.test(t1)) {
      const m = t3.match(/超前营业\s*第?\s*(\d+)\s*期/) || t1.match(/超前营业\s*第?\s*(\d+)\s*期/);
      special.push(clipItem(it, 'special', m ? `第${Number(m[1]) + 1}期超前营业` : '超前营业'));
      continue;
    }
    if (/^加更版/.test(t1)) {
      const m = t3.match(/加更版\s*第?\s*(\d+)\s*期/) || t1.match(/加更版\s*第?\s*(\d+)\s*期/);
      extra.push(clipItem(it, 'extra', m ? `加更版第${m[1]}期` : '加更版'));
      continue;
    }
    if (/^陪录100分/.test(t1)) {
      const m = t3.match(/陪录100分\s*第?\s*(\d+)\s*期/) || t1.match(/陪录100分\s*第?\s*(\d+)\s*期/);
      companion.push(clipItem(it, 'companion', m ? `陪录100分第${m[1]}期` : '陪录100分'));
      continue;
    }
    if (/刘耀文/.test(t1 + ' ' + t3) && /特别企划|先导|初见面|此时就见面|阵容公布/.test(t1)) {
      addTidbit(it, t1);
    }
  }

  let pureRows = [];
  try {
    const packet = await get(apiUrl('https://pcweb.api.mgtv.com/list/packet', {
      _support: '10000000', vid: SEED_VID, cid: ALBUM_ID, pn: '1', ps: '60', platform: '4', src: 'mgtv'
    }), { headers: { origin: 'https://www.mgtv.com' } });
    pureRows = (packet && packet.data && packet.data.shortList) || [];
  } catch (e) {
    log('纯享列表获取失败：' + e.message);
  }
  const pure = pureRows
    .filter((it) => it && it.video_id)
    .map((it) => {
      const label = String(it.t1 || '').replace(/^纯享[：:]\s*/, '纯享 · ');
      const ep = clipItem(it, 'pure', label);
      ep.performers = String(it.t3 || '').replace(/^纯享[：:]\s*/, '').trim();
      return ep;
    })
    .filter((ep) => /刘耀文/.test([ep.title, ep.label, ep.performers].join(' ')))
    .sort((a, b) => Number(b.tvId) - Number(a.tvId))
    .slice(0, 6);

  try {
    const tid = await get(apiUrl('https://pcweb.api.mgtv.com/list/tidbits', {
      _support: '10000000', vid: SEED_VID, cid: ALBUM_ID, pn: '0', ps: '60', platform: '4', src: 'mgtv'
    }), { headers: { origin: 'https://www.mgtv.com' } });
    const list = (tid && tid.data && tid.data.list) || [];
    for (const it of list) {
      if (!it || !it.video_id) continue;
      if (!/刘耀文/.test(String(it.t1 || '') + ' ' + String(it.t3 || ''))) continue;
      addTidbit(it, String(it.t1 || '花絮'));
    }
  } catch (e) {
    log('花絮列表获取失败：' + e.message);
  }

  const byDate = (a, b) => String(b.date || '').localeCompare(String(a.date || '')) || Number(b.tvId) - Number(a.tvId);
  main.sort((a, b) => (b.rank.no - a.rank.no) || (b.rank.order - a.rank.order));
  special.sort(byDate);
  extra.sort(byDate);
  companion.sort(byDate);
  tidbits.sort((a, b) => Number(b.tvId) - Number(a.tvId));

  return {
    main: main.slice(0, MAX_ITEMS),
    pure,
    special,
    extra,
    companion,
    tidbits: tidbits.slice(0, 8)
  };
}

/* ---------- 弹幕量 ---------- */
async function fetchDanmakuTotal(vid, durationSec) {
  const durationMs = Math.max(0, (Number(durationSec) || 0) * 1000);
  const windowCount = Math.min(MAX_WINDOWS, Math.max(1, Math.ceil((durationMs + WINDOW_MS) / WINDOW_MS)));
  const truncated = Math.ceil((durationMs + WINDOW_MS) / WINDOW_MS) > MAX_WINDOWS;
  const windows = Array.from({ length: windowCount }, (_, i) => i * WINDOW_MS);
  let total = 0;
  let failed = 0;

  const results = await mapLimit(windows, CONCURRENCY, async (time) => {
    const url = `https://galaxy.bz.mgtv.com/rdbarrage?version=2.0.0&vid=${encodeURIComponent(vid)}&cid=${ALBUM_ID}&time=${time}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const data = await get(url, { headers: { referer: `https://www.mgtv.com/b/${ALBUM_ID}/${vid}.html` } });
        const items = (data && data.data && data.data.items) || [];
        return Array.isArray(items) ? items.length : 0;
      } catch (e) {
        if (attempt === 3) return null;
        await sleep(400 * attempt);
      }
    }
    return null;
  });

  for (const n of results) {
    if (n === null) failed += 1;
    else total += n;
  }
  if (failed && failed === results.length) throw new Error('danmaku all windows failed');
  if (failed) throw new Error(`danmaku ${failed}/${windowCount} windows failed`);
  return { total, windows: windowCount, truncated };
}

/* ---------- 评论量 ---------- */
async function fetchCommentCount(vid) {
  // 评论数走讨论接口，避免视频页 SSR 被 CDN 边缘缓存读到旧值。
  const url = apiUrl('https://comment.mgtv.com/v4/comment/getCount', {
    version: '2.6.8',
    platform: 'msite',
    osType: 'android',
    appVersion: '2.6.8',
    abroad: '0',
    _support: '10000000',
    subjectType: 'hunantv2014',
    subjectId: vid,
    cid: ALBUM_ID
  });
  const data = await get(url, { headers: { referer: `https://m.mgtv.com/b/${ALBUM_ID}/${vid}.html` } });
  const payload = data && data.data;
  const total = payload ? (payload.commentCount !== undefined ? payload.commentCount : payload.commentNum) : null;
  return asNumber(total);
}

/* ---------- 单项采集 ---------- */
const SAMPLE_KEEP_MS = 25 * 60 * 60 * 1000;
const SAMPLE_MAX = 320;
function mergeSamples(prevSamples, item) {
  const list = Array.isArray(prevSamples)
    ? prevSamples.filter((sample) => sample && Number.isFinite(Date.parse(sample.t)))
    : [];
  const t = item.capturedAt;
  const d = typeof item.danmaku === 'number' ? item.danmaku : null;
  const c = typeof item.comments === 'number' ? item.comments : null;
  if (t && (d !== null || c !== null)) {
    const at = Date.parse(t);
    const sample = {
      t,
      d,
      c,
      td: item.danmakuCapturedAt || null,
      tc: item.commentCapturedAt || null
    };
    const index = list.findIndex((old) => Date.parse(old.t) === at);
    if (index >= 0) list[index] = sample;
    else list.push(sample);
  }
  const cutoff = Date.now() - SAMPLE_KEEP_MS;
  return list.filter((sample) => Date.parse(sample.t) >= cutoff)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
    .slice(-SAMPLE_MAX);
}
function previousFor(prevItem, vid) {
  if (!prevItem || !Array.isArray(prevItem.episodes)) return null;
  return prevItem.episodes.find((ep) => ep && ep.tvId === vid) || null;
}

async function collectMetrics(vid, durationSec, prev, notes, date) {
  const item = {
    danmaku: prev ? asNumber(prev.danmaku) : null,
    comments: prev ? asNumber(prev.comments) : null,
    capturedAt: prev ? prev.capturedAt || null : null,
    danmakuCapturedAt: prev ? prev.danmakuCapturedAt || null : null,
    commentCapturedAt: prev ? prev.commentCapturedAt || null : null,
    commentCheckedAt: prev ? prev.commentCheckedAt || null : null,
    commentBlockedUntil: prev ? prev.commentBlockedUntil || null : null
  };

  const knownDuration = Number(durationSec) > 0;
  const fresh = freshRelease(date);
  const blocked = item.commentBlockedUntil && Date.parse(item.commentBlockedUntil) > Date.now();
  const commentFresh = !FORCE_REFRESH && item.comments !== null && recent(item.commentCapturedAt, COMMENT_TTL);
  // 新片弹幕跟随评论的 10 分钟心跳一起刷新，避免两个指标时间越差越远；评论退避时仍按自身窗口抽样。
  const danmakuFresh = !FORCE_REFRESH && item.danmaku !== null &&
    (fresh && !blocked ? commentFresh : recent(item.danmakuCapturedAt, item.danmaku === 0 ? DANMAKU_ZERO_TTL : danmakuTtl(vid, date)));
  if (!knownDuration) {
    if (item.danmaku === null) notes.push('时长未知，弹幕暂未统计');
    log(vid, '时长未知，跳过弹幕量');
  } else if (danmakuFresh) {
    log(vid, '弹幕量仍在新鲜期内，跳过');
  } else if (danmakuRefreshed >= DANMAKU_REFRESH_PER_RUN) {
    log(vid, '本轮弹幕刷新额度已用完，留到下轮');
  } else {
    danmakuRefreshed += 1;
    try {
      const result = await fetchDanmakuTotal(vid, durationSec);
      if (result.total === 0 && Number(item.danmaku) > 0) {
        notes.push('弹幕量本次返回 0，保留上次结果');
      } else {
        item.danmaku = result.total;
        item.danmakuCapturedAt = nowIso();
      }
      if (result.truncated) notes.push('弹幕窗口较多，已统计前 ' + result.windows + ' 分钟');
    } catch (e) {
      notes.push('弹幕量暂未获取');
      log(vid, '弹幕失败：' + e.message);
    }
  }

  if (blocked || commentFresh) {
    log(vid, '评论量在退避/节流窗口内，跳过');
  } else {
    try {
      const total = await fetchCommentCount(vid);
      if (total !== null) {
        item.comments = total;
        item.commentCapturedAt = nowIso();
        item.commentBlockedUntil = null;
      } else {
        notes.push('评论量暂未获取');
      }
      item.commentCheckedAt = nowIso();
    } catch (e) {
      item.commentCheckedAt = nowIso();
      if (e.status === 403) {
        item.commentBlockedUntil = new Date(Date.now() + COMMENT_BLOCK_TTL).toISOString();
      }
      notes.push('评论量暂未获取');
      log(vid, '评论失败：' + e.message);
    }
  }

  if (item.danmaku === null) notes.push('弹幕量暂未获取');
  if (item.comments === null) notes.push('评论量暂未获取');
  item.note = Array.from(new Set(notes)).join('；');
  item.capturedAt = maxIso(item.danmakuCapturedAt, item.commentCapturedAt);
  item.samples = mergeSamples(prev && prev.samples, item);
  return item;
}

async function collectEpisode(ep, prevItem) {
  const prev = previousFor(prevItem, ep.tvId);
  const metrics = await collectMetrics(ep.tvId, ep.duration, prev, [], ep.date);
  return {
    key: ep.tvId,
    tvId: ep.tvId,
    kind: 'episode',
    group: 'main',
    label: episodeLabel(ep.title),
    title: ep.title,
    pageUrl: ep.pageUrl,
    cover: ep.cover || '',
    durationSec: ep.duration,
    date: ep.date || '',
    ...metrics
  };
}

async function collectClip(clip, prevItem) {
  const prev = previousFor(prevItem, clip.tvId);
  const metrics = await collectMetrics(clip.tvId, clip.durationSec, prev, [], clip.date);
  return { ...clip, ...metrics };
}

function sumBy(list, field) {
  let total = 0;
  let covered = 0;
  for (const item of list) {
    if (item && typeof item[field] === 'number' && Number.isFinite(item[field])) {
      total += item[field];
      covered += 1;
    }
  }
  return covered ? { total, covered } : { total: null, covered: 0 };
}

async function main() {
  const existing = readExisting();
  const prevSsBx = (existing && existing.items && existing.items.ssbx) || null;

  const ssbx = {
    program: PROGRAM,
    platform: PLATFORM,
    albumId: ALBUM_ID,
    status: 'pending',
    browser: 'tabs',
    browserGroups: ['main', 'pure', 'special', 'extra', 'companion', 'tidbits'],
    browserLabels: { extra: '加更版', companion: '陪录' },
    browserHints: { pure: '纯享只列刘耀文的作品。', tidbits: '花絮只列与刘耀文相关的内容。' },
    selectorLabel: '内容',
    note: '',
    latest: prevSsBx ? prevSsBx.latest || null : null,
    next: prevSsBx && prevSsBx.next && String(prevSsBx.next.date || '') >= bjToday()
      ? prevSsBx.next
      : null,
    episodes: []
  };

  let updates = null;
  try {
    updates = await collectUpdates();
  } catch (e) {
    log('节目动态获取失败：' + e.message);
  }

  try {
    const catalog = await collectCatalog();
    for (const ep of catalog.main) {
      ssbx.episodes.push(await collectEpisode(ep, prevSsBx));
    }
    for (const clip of [...catalog.pure, ...catalog.special, ...catalog.extra, ...catalog.companion, ...catalog.tidbits]) {
      ssbx.episodes.push(await collectClip(clip, prevSsBx));
    }
    ssbx.status = ssbx.episodes.length ? 'ok' : 'error';
    ssbx.note = ssbx.episodes.length
      ? (catalog.main.length ? '' : '暂未找到正片，先展示其他内容；数值保持「-」。')
      : '暂未找到可采集的内容；数值保持「-」。';
  } catch (e) {
    ssbx.status = 'error';
    ssbx.note = '暂时没能获取节目信息；数值保持「-」，稍后自动重试。';
    if (prevSsBx && Array.isArray(prevSsBx.episodes)) {
      ssbx.episodes = prevSsBx.episodes;
      ssbx.status = prevSsBx.status || 'error';
      ssbx.note = prevSsBx.note || ssbx.note;
    }
    log('节目获取失败：' + e.message);
  }

  if (updates) {
    const newestMain = ssbx.episodes[0];
    ssbx.latest = updates.latest && (!newestMain || updates.latest.videoId !== newestMain.tvId)
      ? updates.latest
      : null;
    ssbx.next = updates.next;
  }

  const danmakuAgg = sumBy(ssbx.episodes, 'danmaku');
  const commentAgg = sumBy(ssbx.episodes, 'comments');
  ssbx.danmakuTotal = danmakuAgg.total;
  ssbx.commentsTotal = commentAgg.total;
  ssbx.danmakuCovered = danmakuAgg.covered;
  ssbx.commentsCovered = commentAgg.covered;

  const payload = {
    updatedAt: nowIso(),
    items: { ssbx }
  };
  const content = JSON.stringify({ items: payload.items });
  if (existing && JSON.stringify({ items: existing.items }) === content && existing.updatedAt) {
    payload.updatedAt = existing.updatedAt;
  }

  if (DRY) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (existing && JSON.stringify(existing) === JSON.stringify(payload)) {
    log('没有变化，不重写文件');
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('wrote ' + OUT);
}

main().catch((error) => {
  console.error('mango-metrics failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
});
