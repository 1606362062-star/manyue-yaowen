#!/usr/bin/env node
/**
 * 爱奇艺公开数据整理：弹幕量、评论量与站内热度。
 *
 * 只读取公开页面与公开接口，不登录、不带账号信息。
 * 频率约束：
 *   - 评论 / 弹幕 / 热度：每个 10 分钟窗口只在前半段采一次，时间戳即实际采集时间；
 *   - 评论访问受限后至少 6 小时内不重试；
 *   - 历史压缩后保留约 3 年；
 *   - 所有请求串行，间隔 2.5–4 秒；403 / 风控一律视为“没有拿到数据”，
 *     保留上一次的真实数值，不估算、不补数。
 *
 * 用法：
 *   node scripts/iqiyi-metrics.mjs --dry-run --verbose
 *   node scripts/iqiyi-metrics.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const OUT = path.resolve(process.cwd(), 'iqiyi-metrics.json');
const SEARCH_KEY = '宇宙闪烁请注意第2季';
const ALBUM_ID = '6206056351576301';
const ALBUM_URL = 'https://www.iqiyi.com/a_1qa82m2hda9.html';
/* 时间戳记实际采集时间。每个 10 分钟窗口只在前半段（:00–:04 / :10–:14 …）采一次，
   这样调度偶尔晚几分钟也不会把采样时间拖离整十分。 */
const WINDOW_MS = 10 * 60 * 1000;
const WINDOW_OPEN_MS = 5 * 60 * 1000;
const COMMENT_BLOCK_TTL = 6 * 60 * 60 * 1000;
const HEAT_FULL_MS = 7 * 24 * 60 * 60 * 1000;
const HEAT_FINE_MS = 90 * 24 * 60 * 60 * 1000;
const HEAT_KEEP_MS = 3 * 365 * 24 * 60 * 60 * 1000;
const HEAT_MAX_POINTS = 6000;
const MAX_DANMAKU_PAGES = 24;
const DANMAKU_PAGE_CAP = 80;
const MAX_ITEMS = 8;
const FOCUS_NAME = '刘耀文';
// 正片未上线时，只保留刘耀文相关的公开物料；这条是爱奇艺公开的宇闪2路透。
const FOCUS_FALLBACK = {
  tvid: '3142584982650000',
  title: '看到新鲜的刘耀文我就这样得意宇宙闪烁请注意第2季刘耀文宇宙爆闪团路透',
  label: '路透',
  pageUrl: 'https://m.iqiyi.com/v_violvh3i7w.html'
};
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;
const nowIso = () => new Date().toISOString();
/* 管理页「立即执行」走 collect-now.yml，会在 env 里带 MANYUE_FORCE_SAMPLE=1，
   强制绕过“十分钟窗口前半段才采样”的节流。 */
const FORCE_SAMPLE = process.env.MANYUE_FORCE_SAMPLE === '1';
const windowIndex = (t) => Math.floor(t / WINDOW_MS);
const inSampleWindow = (t = Date.now()) => FORCE_SAMPLE || (t % WINDOW_MS) < WINDOW_OPEN_MS;
const sampledThisWindow = (iso, t = Date.now()) => {
  if (FORCE_SAMPLE) return false;
  const parsed = Date.parse(iso || '');
  return Number.isFinite(parsed) && windowIndex(parsed) === windowIndex(t);
};

function log(...parts) {
  if (VERBOSE) console.log(...parts);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
let lastRequestAt = 0;
async function pace() {
  const wait = lastRequestAt + 2500 + Math.random() * 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}
function md5Upper(text) {
  return crypto.createHash('md5').update(text).digest('hex').toUpperCase();
}
function md5Hex(text) {
  return crypto.createHash('md5').update(text).digest('hex');
}
function readExisting() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch (e) {
    return null;
  }
}
function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
/* null / undefined / 空串保持为 null；不要像 Number(null) 那样变成 0，
   否则双口径里还没采到的 prevSum 会变成 0，切换后第一小时会算出虚高增量。 */
function asNullable(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null;
  return asNumber(value);
}
function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}
/* 北京时间当天日期（YYYY-MM-DD），用于「今日涨幅」的每日基线。 */
function shanghaiDayKey(ms) {
  const t = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  const d = new Date(t + 8 * 60 * 60 * 1000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

async function get(url, { timeout = 20000, headers = {} } = {}) {
  await pace();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': UA,
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...headers
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 搜索：找到节目 ---------- */
function searchUrl(key) {
  const params = {
    key,
    current_page: '1',
    mode: '1',
    source: 'input',
    suggest: '',
    pcv: '13.074.22699',
    version: '13.074.22699',
    pageNum: '1',
    pageSize: '25',
    pu: '',
    u: 'f6440fc5d919dca1aea12b6aff56e1c7',
    scale: '200',
    token: '',
    userVip: '0',
    conduit: '',
    vipType: '-1',
    os: '',
    osShortName: 'win10',
    dataType: '',
    appMode: '',
    ad: JSON.stringify({ lm: 3, azd: 1000000000951, azt: 733, position: 'feed' }),
    adExt: JSON.stringify({ r: '2.1.5-ares6-pure' })
  };
  return 'https://mesh.if.iqiyi.com/portal/lw/search/homePageV3?' +
    Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
}

async function findAlbum() {
  const res = await get(searchUrl(SEARCH_KEY), {
    headers: { origin: 'https://www.iqiyi.com', referer: 'https://www.iqiyi.com/' }
  });
  if (!res.ok) throw new Error('search HTTP ' + res.status);
  const data = await res.json();
  const templates = (data && data.data && data.data.templates) || [];
  for (const tpl of templates) {
    const album = tpl && tpl.albumInfo;
    if (!album) continue;
    const qipuId = String(album.qipuId || '');
    const title = String(album.title || '');
    // 只认《宇宙闪烁请注意2》：优先用专辑 ID，标题兜底也必须带 2/第二季，避免抓到第一季。
    const isTarget = qipuId === ALBUM_ID || /宇宙闪烁请注意.*(?:第\s*[2二]\s*季|[2²])/.test(title);
    if (!isTarget) continue;
    return album;
  }
  throw new Error('album not found in search');
}

/* ---------- 节目信息与分集 ---------- */
function xorOperation(num) {
  const XOR_KEY = 0x75706971676c;
  const n = num.toString(2).split('').reverse();
  const k = XOR_KEY.toString(2).split('').reverse();
  const out = [];
  for (let i = 0; i < Math.max(n.length, k.length); i++) {
    const a = n[i] || '0';
    const b = k[i] || '0';
    out.push(a === '1' && b === '1' ? '0' : (a === '1' || b === '1' ? '1' : '0'));
  }
  const bin = out.reverse().join('');
  return bin ? parseInt(bin, 2) : 0;
}
function videoIdToEntity(videoId) {
  const decoded = parseInt(videoId, 36);
  if (!Number.isFinite(decoded)) return '';
  const x = xorOperation(decoded);
  return String(x < 900000 ? 100 * (x + 900000) : x);
}
function createSign(params) {
  const clean = Object.keys(params).filter((k) => k !== 'sign').sort();
  const text = clean.map((k) => k + '=' + (params[k] === null || params[k] === undefined ? '' : params[k])).join('&');
  return md5Upper(text + '&secret_key=howcuteitis');
}
async function baseInfo(entityId) {
  const params = {
    entity_id: String(entityId),
    device_id: 'qd5fwuaj4hunxxdgzwkcqmefeb3ww5hx',
    auth_cookie: '',
    user_id: '0',
    vip_type: '-1',
    vip_status: '0',
    conduit_id: '',
    pcv: '13.082.22866',
    app_version: '13.082.22866',
    ext: '',
    app_mode: 'standard',
    scale: '100',
    timestamp: String(Date.now()),
    src: 'pca_tvg',
    os: '',
    ad_ext: '{"r":"2.2.0-ares6-pure"}'
  };
  params.sign = createSign(params);
  const url = 'https://www.iqiyi.com/prelw/tvg/v2/lw/base_info?' +
    Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
  const res = await get(url, { headers: { referer: 'https://www.iqiyi.com/' } });
  if (!res.ok) throw new Error('base_info HTTP ' + res.status);
  return res.json();
}
function collectEpisodes(data) {
  const rows = [];
  const tabs = (data && data.data && data.data.template && data.data.template.tabs) || [];
  for (const tab of tabs) {
    for (const block of tab.blocks || []) {
      const groups = block.data && block.data.data;
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        for (const videoGroup of group.videos || []) {
          for (const ep of videoGroup.data || []) {
            const tvid = ((ep.play_url || '').match(/tvid=(\d+)/) || [])[1];
            if (!tvid) continue;
            rows.push({
              tvid,
              title: ep.short_display_name || ep.title || '',
              subtitle: ep.subtitle || '',
              order: Number(ep.album_order) || 0,
              contentType: Number(ep.content_type),
              cover: mediaCover(ep)
            });
          }
        }
      }
    }
  }
  return rows;
}
function mediaCover(it) {
  const src = String((it && (it.image_url || it.image || it.pic || it.cover || it.img || it.poster || '')) || '').trim();
  return /^https?:\/\//i.test(src) ? src : '';
}
function prevuesOf(album) {
  return (album.prevues || []).map((p) => {
    const title = String(p.title || '').trim();
    const tvid = ((p.playUrl || '').match(/tvid=(\d+)/) || [])[1] || '';
    const durationSec = Number(p.duration) > 0 ? Math.round(Number(p.duration) / 1000) : 0;
    return { tvid, title, durationSec, cover: mediaCover(p) };
  }).filter((p) => p.tvid);
}
function clipLabel(title) {
  const text = String(title || '');
  const ep = text.match(/^第\s*\d+\s*期(?:衍生)?预告/);
  if (ep) return ep[0].replace(/\s+/g, '');
  if (/^抢先看/.test(text)) return '抢先看';
  if (/^(高能回顾|高光回顾)/.test(text)) return '高能回顾';
  if (/发布会/.test(text)) return '发布会';
  if (/^宣传片/.test(text)) return '宣传片';
  if (/^第\s*\d+\s*期衍生/.test(text)) return (text.match(/^第\s*\d+\s*期衍生/) || [''])[0].replace(/\s+/g, '');
  if (/^未播/.test(text)) return '未播集锦';
  if (/^(游戏)?纯享/.test(text)) return '游戏纯享';
  if (/^独家陪看/.test(text)) return '独家陪看';
  if (/^花絮合集/.test(text)) return '花絮合集';
  if (/路透/.test(text)) return '路透';
  if (/^侧拍/.test(text)) return '侧拍';
  if (/^MV/.test(text)) return 'MV';
  return '节目物料';
}
function clipGroup(title) {
  const text = String(title || '');
  if (/^第\s*\d+\s*期(?:衍生)?预告/.test(text)) return 'trailer';
  if (/^抢先看/.test(text)) return 'preview';
  if (/^(高能回顾|高光回顾)/.test(text)) return 'recap';
  if (/发布会/.test(text)) return 'press';
  if (/^宣传片/.test(text)) return 'promo';
  if (/^未播/.test(text)) return 'unreleased';
  if (/^(游戏)?纯享/.test(text)) return 'pure';
  if (/第\s*\d+\s*期衍生|^独家陪看|^花絮合集/.test(text)) return 'extra';
  return 'material';
}
/* 选集名对齐爱奇艺：第1期(一) / 第1期(二) / 抢鲜 / 发布会，不再把物料标成「正片 N」。 */
function episodeLabel(title) {
  const text = String(title || '').trim();
  let m = text.match(/^(第\s*\d+\s*期)\s*[（(]\s*([一二三四五六七八九十]+|\d+)\s*[）)]/);
  if (m) return m[1].replace(/\s+/g, '') + '(' + m[2] + ')';
  if (/^第\s*\d+\s*期\s*(抢鲜|抢先看)/.test(text)) return '抢鲜';
  m = text.match(/^(第\s*\d+\s*期)/);
  if (m) return m[1].replace(/\s+/g, '');
  if (/^(抢鲜|抢先看)/.test(text)) return '抢鲜';
  return clipLabel(text);
}
function episodeTitle(title) {
  return String(title || '').trim().replace(/^第\s*\d+\s*期\s*(?=抢鲜|抢先看)/, '');
}
/* 选集顺序跟爱奇艺一致：从早到晚，第1期(一) 在第1期(二) 前面，抢鲜排在期数之后。 */
const EPISODE_PARTS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function episodeRank(label) {
  const text = String(label || '').trim();
  const m = text.match(/^第\s*(\d+)\s*期(?:\(([一二三四五六七八九十]+|\d+)\))?/);
  if (m) {
    const period = Number(m[1]) || 0;
    const part = m[2] ? (EPISODE_PARTS[m[2]] || Number(m[2]) || 50) : 50;
    return period * 100 + part;
  }
  if (/^抢鲜|^抢先看/.test(text)) return 900000;
  return 950000;
}
function buildCandidates(album, baseRows) {
  const actual = baseRows.filter((row) => row.contentType === 1);
  const previews = baseRows.filter((row) => row.contentType !== 1);
  if (actual.length) {
    actual.sort((a, b) => (a.order || 0) - (b.order || 0));
    /* 正片只放真正的期数（第N期 / 抢鲜）；发布会、宣传片这类按物料分组，
       否则「正片」里会多出发布会，和爱奇艺的选集不一致。 */
    const isEpisodeRow = (row) => {
      const title = String(row.title || '');
      if (/(衍生|花絮|纯享|未播|陪看|发布会|宣传片)/.test(title)) return false;
      return /第\s*\d+\s*期|抢鲜|抢先看/.test(title);
    };
    const episodes = actual.filter(isEpisodeRow);
    const clips = actual.filter((row) => !isEpisodeRow(row));
    const picks = episodes.slice(-MAX_ITEMS).map((row) => ({
      tvid: row.tvid,
      kind: 'episode',
      label: episodeLabel(row.title),
      title: episodeTitle(row.title),
      cover: row.cover || '',
      pageUrl: ALBUM_URL
    })).sort((a, b) => episodeRank(a.label) - episodeRank(b.label));
    clips.reverse().forEach((row) => {
      if (picks.some((p) => p.tvid === row.tvid)) return;
      picks.push({
        tvid: row.tvid,
        kind: 'clip',
        group: clipGroup(row.title),
        label: clipLabel(row.title),
        title: String(row.title || '').trim(),
        cover: row.cover || '',
        pageUrl: ALBUM_URL
      });
    });
    // contentType=3 是未播预告/抢先看；旧版直接过滤掉了，导致「未播」空着。
    previews.forEach((row) => {
      const title = String(row.subtitle || row.title || '').trim();
      if (!title || picks.some((p) => p.tvid === row.tvid)) return;
      const label = clipLabel(title);
      picks.push({
        tvid: row.tvid,
        kind: 'clip',
        group: 'unreleased',
        label: label === '节目物料' ? '预告' : label,
        title,
        cover: row.cover || '',
        pageUrl: ALBUM_URL
      });
    });
    return picks;
  }

  // 没有正片时：预告片、抢先看、高能回顾、发布会、宣传片照常展示；
  // 只有「物料」分组按刘耀文过滤，避免混入其他嘉宾的路透/侧拍。
  const prevues = prevuesOf(album);
  const picks = [];
  const seen = new Set();
  function add(prevue, group) {
    if (!prevue || !prevue.tvid || seen.has(prevue.tvid) || picks.length >= MAX_ITEMS) return;
    seen.add(prevue.tvid);
    picks.push({
      tvid: prevue.tvid,
      kind: 'clip',
      group,
      label: clipLabel(prevue.title),
      title: prevue.title,
      durationSec: prevue.durationSec || 0,
      cover: prevue.cover || '',
      pageUrl: ALBUM_URL
    });
  }
  ['trailer', 'preview', 'recap', 'press', 'promo', 'pure', 'unreleased', 'extra'].forEach((group) => {
    add(prevues.find((p) => clipGroup(p.title) === group), group);
  });
  previews.forEach((row) => {
    add({
      tvid: row.tvid,
      title: String(row.subtitle || row.title || '').trim(),
      durationSec: 0,
      cover: row.cover || ''
    }, 'unreleased');
  });
  prevues
    .filter((p) => clipGroup(p.title) === 'material' && String(p.title || '').includes(FOCUS_NAME))
    .slice(0, 2)
    .forEach((p) => add(p, 'material'));
  if (!picks.some((p) => p.group === 'material') && FOCUS_FALLBACK.tvid) {
    add(FOCUS_FALLBACK, 'material');
  }
  return picks;
}

/* ---------- 弹幕：分片累计值 ---------- */
function readVarint(bytes, offset) {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset: pos };
    shift += 7n;
  }
  return { value, offset: pos };
}
function parseProtoFields(bytes) {
  const fields = [];
  let offset = 0;
  while (offset < bytes.length && fields.length < 500) {
    const key = readVarint(bytes, offset);
    offset = key.offset;
    const number = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (!number) break;
    if (wireType === 0) {
      const v = readVarint(bytes, offset);
      fields.push({ number, value: v.value.toString() });
      offset = v.offset;
    } else if (wireType === 2) {
      const len = readVarint(bytes, offset);
      const length = Number(len.value);
      offset = len.offset;
      const end = offset + length;
      if (end > bytes.length) break;
      fields.push({ number, bytes: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}
async function fetchDanmaku(tvId, durationSec) {
  let sum = 0;
  let valid = 0;
  let items = 0;
  let pages = 0;
  let truncated = false;
  const knownDuration = Number(durationSec) > 0;
  const wanted = Math.ceil((Number(durationSec) || 0) / 60) + 4;
  // 时长未知（例如刚上线的正片）时直接扫到 404，避免只统计前 24 分钟。
  const maxPages = knownDuration
    ? Math.min(DANMAKU_PAGE_CAP, Math.max(MAX_DANMAKU_PAGES, wanted))
    : DANMAKU_PAGE_CAP;
  for (let page = 1; page <= maxPages; page++) {
    const padded = '0000' + tvId;
    const bulletPath = padded.slice(-4, -2) + '/' + padded.slice(-2);
    const sign = md5Hex(`${tvId}_60_${page}cbzuw1259a`).slice(-8);
    const url = `https://cmts.iqiyi.com/bullet/${bulletPath}/${tvId}_60_${page}_${sign}.br`;
    const res = await get(url, { headers: { referer: 'https://www.iqiyi.com/', 'accept-encoding': 'br' } });
    if (res.status === 404) break;
    if (!res.ok) throw new Error('danmaku HTTP ' + res.status);
    const compressed = Buffer.from(await res.arrayBuffer());
    if (!compressed.length) break;
    let payload;
    try {
      payload = zlib.brotliDecompressSync(compressed);
    } catch (e) {
      payload = compressed;
    }
    const fields = parseProtoFields(payload);
    const code = fields.find((f) => f.number === 1 && f.bytes);
    if (code && code.bytes.toString('utf8') !== 'A00000') {
      throw new Error('danmaku code ' + code.bytes.toString('utf8'));
    }
    const sumField = fields.find((f) => f.number === 2 && f.bytes);
    const validField = fields.find((f) => f.number === 3 && f.bytes);
    const pageSum = sumField ? parseInt(sumField.bytes.toString('utf8'), 10) : null;
    const pageValid = validField ? parseInt(validField.bytes.toString('utf8'), 10) : null;
    const pageItems = fields.filter((f) => f.number === 6).length;
    /* 每个分页返回的 sum / valid 都是该视频的累计总数（各页相同），
       只能取最大值；累加会按页数把总数放大几十倍。 */
    if (Number.isFinite(pageSum)) sum = Math.max(sum, pageSum);
    if (Number.isFinite(pageValid)) valid = Math.max(valid, pageValid);
    items += pageItems;
    pages += 1;
    /* 第一页就带了整条视频的累计总数，后面几十页的数字完全一样，
       没必要再翻；分片数量按时长估算，只用于决定多久刷新一次。 */
    if (Number.isFinite(pageSum) || Number.isFinite(pageValid)) break;
    if (page === maxPages) truncated = true;
  }
  if (!pages) return null;
  const total = valid > 0 ? valid : sum;
  const estimatedPages = knownDuration ? Math.max(1, Math.ceil(wanted) + 1) : pages;
  return { total, sum, valid, items, pages: estimatedPages, truncated };
}

/* ---------- 评论：分享页 entityInfo.comment_count（与 App 显示一致） ---------- */
async function fetchCommentApi(tvId) {
  const url = 'https://sns-comment.iqiyi.com/v3/comment/get_comments.action?business_type=17&agent_type=1&content_id=' +
    encodeURIComponent(tvId) + '&page_size=10&page=1';
  const res = await get(url, {
    headers: {
      origin: 'https://www.iqiyi.com',
      referer: 'https://www.iqiyi.com/',
      accept: 'application/json, text/plain, */*'
    }
  });
  if (!res.ok) {
    const error = new Error('comments HTTP ' + res.status);
    error.status = res.status;
    throw error;
  }
  const data = await res.json();
  return asNumber(data && data.data && data.data.totalCount);
}
/* 爱奇艺页面「讨论」显示的就是 bulk_count 里的 commentReplyCount，
   分享页的 comment_count 是含回复/互动的累计值，会偏大好几倍。 */
async function fetchBulkComments(tvId) {
  const url = 'https://sns-comment.iqiyi.com/v3/comment/get_bulk_count_data.action?content_ids=' +
    encodeURIComponent(tvId) + '&business_type=17&agent_version=10.2&agent_type=30';
  const res = await get(url, {
    headers: {
      origin: 'https://www.iqiyi.com',
      referer: 'https://www.iqiyi.com/',
      accept: 'application/json, text/plain, */*'
    }
  });
  if (!res.ok) throw new Error('bulk comments HTTP ' + res.status);
  const data = await res.json();
  const row = Array.isArray(data && data.data) ? data.data[0] : null;
  const n = asNumber(row && (row.commentReplyCount != null ? row.commentReplyCount : row.commentCount));
  if (n === null) throw new Error('bulk comments empty');
  return n;
}
const bulkCommentCache = new Map();
/* 一次请求拿回全部期数的评论数，四期只花一个请求。 */
async function primeBulkComments(tvIds) {
  const ids = Array.from(new Set((tvIds || []).map((id) => String(id || '')).filter(Boolean)));
  if (!ids.length) return;
  try {
    const url = 'https://sns-comment.iqiyi.com/v3/comment/get_bulk_count_data.action?content_ids=' +
      encodeURIComponent(ids.join(',')) + '&business_type=17&agent_version=10.2&agent_type=30';
    const res = await get(url, {
      headers: {
        origin: 'https://www.iqiyi.com',
        referer: 'https://www.iqiyi.com/',
        accept: 'application/json, text/plain, */*'
      }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    for (const row of (Array.isArray(data && data.data) ? data.data : [])) {
      const n = asNumber(row && (row.commentReplyCount != null ? row.commentReplyCount : row.commentCount));
      if (n !== null) bulkCommentCache.set(String(row.contentId || ''), n);
    }
    log('批量评论已取 ' + bulkCommentCache.size + ' 条');
  } catch (e) {
    log('批量评论失败，逐条重试：' + e.message);
  }
}
async function fetchComments(tvId) {
  const cached = bulkCommentCache.get(String(tvId || ''));
  if (cached !== undefined) return cached;
  try {
    return await fetchBulkComments(tvId);
  } catch (e) {
    log(tvId, '评论总数接口失败，改用分享页：' + e.message);
  }
  try {
    const url = 'https://m.iqiyi.com/mp/sharePlay.html?tvid=' + encodeURIComponent(tvId);
    const res = await get(url, {
      headers: {
        'user-agent': MOBILE_UA,
        referer: 'https://m.iqiyi.com/',
        accept: 'text/html,application/xhtml+xml'
      }
    });
    if (!res.ok) throw new Error('share HTTP ' + res.status);
    const html = await res.text();
    const at = html.indexOf('entityInfo');
    const segment = at >= 0 ? html.slice(at, at + 6000) : html;
    const match = segment.match(/comment_count(?:&quot;|")\s*:\s*\[\s*0\s*,\s*(\d+)/);
    if (match) return Number(match[1]);
    throw new Error('comment count not found');
  } catch (e) {
    log(tvId, '分享页评论数失败，改用评论接口：' + e.message);
  }
  return fetchCommentApi(tvId);
}

/* ---------- 站内热度：节目页公开值 ---------- */
function parseHeat(html) {
  const text = String(html || '');
  let m = text.match(/album-hot[\s\S]{0,160}?热度\s*([0-9][0-9,]*(?:\.[0-9]+)?\s*万?)/);
  if (!m) m = text.match(/热度\s*([0-9][0-9,]*(?:\.[0-9]+)?\s*万?)/);
  if (!m) return null;
  let raw = m[1].replace(/[,\s]/g, '');
  let scale = 1;
  if (/万$/.test(raw)) {
    raw = raw.replace(/万$/, '');
    scale = 10000;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * scale) : null;
}
async function fetchHeat() {
  const res = await get(ALBUM_URL, { headers: { referer: 'https://www.iqiyi.com/' } });
  if (!res.ok) throw new Error('heat HTTP ' + res.status);
  const value = parseHeat(await res.text());
  if (value === null) throw new Error('heat not found');
  return value;
}
/* 热度历史压缩：近 7 天保留原始点；7–90 天降到 3 小时一个点；更早降到每天一个点。
   只压缩、不丢时间轴，保证几个月后打开仍能看到完整曲线。 */
function trimHeat(list) {
  const now = Date.now();
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const sorted = list
    .filter((p) => p && Number.isFinite(Date.parse(p.t)) && Number.isFinite(Number(p.v)))
    .map((p) => ({ t: p.t, v: Number(p.v) }))
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  const recent = [];
  const fine = new Map();
  const coarse = new Map();
  for (const p of sorted) {
    const time = Date.parse(p.t);
    const age = now - time;
    if (age <= HEAT_FULL_MS) {
      recent.push(p);
    } else if (age <= HEAT_FINE_MS) {
      fine.set(Math.floor(time / (3 * HOUR)), p);
    } else if (age <= HEAT_KEEP_MS) {
      coarse.set(Math.floor(time / DAY), p);
    }
  }
  return recent.concat(Array.from(fine.values()), Array.from(coarse.values()))
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
    .slice(-HEAT_MAX_POINTS);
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
  const dv = typeof item.danmakuValid === 'number' ? item.danmakuValid : null;
  const ds = typeof item.danmakuSum === 'number' ? item.danmakuSum : null;
  const c = typeof item.comments === 'number' ? item.comments : null;
  if (t && (d !== null || c !== null)) {
    const at = Date.parse(t);
    const sample = {
      t,
      d,
      c,
      td: item.danmakuCapturedAt || null,
      tc: item.commentCapturedAt || null,
      /* 弹幕双口径：dv = valid（有效），ds = sum（累计）。d 保留为旧口径兼容。 */
      dv,
      ds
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
function previousFor(prevItem, tvId) {
  if (!prevItem) return null;
  if (Array.isArray(prevItem.episodes)) {
    const found = prevItem.episodes.find((ep) => ep && ep.tvId === tvId);
    if (found) return found;
  }
  if (prevItem.tvId === tvId) return prevItem;
  return null;
}
async function collectCandidate(candidate, prevItem) {
  const prev = previousFor(prevItem, candidate.tvid);
  const key = candidate.tvid;
  const dayKey = shanghaiDayKey();
  const prevBase = prev && prev.dailyBase && prev.dailyBase.day === dayKey ? prev.dailyBase : null;
  /* 今日涨幅基线：当天沿用当天首次记录；跨天以昨天最后一次采集值作为零点近似。 */
  let baseDanmaku;
  let baseDanmakuValid;
  let baseDanmakuSum;
  let baseComments;
  if (prevBase) {
    baseDanmaku = asNumber(prevBase.danmaku);
    baseDanmakuValid = prevBase.danmakuValid != null ? asNumber(prevBase.danmakuValid) : baseDanmaku;
    baseDanmakuSum = prevBase.danmakuSum != null ? asNumber(prevBase.danmakuSum) : null;
    baseComments = asNumber(prevBase.comments);
  } else if (prev) {
    baseDanmaku = asNumber(prev.danmaku);
    baseDanmakuValid = prev.danmakuValid != null ? asNumber(prev.danmakuValid) : baseDanmaku;
    baseDanmakuSum = prev.danmakuSum != null ? asNumber(prev.danmakuSum) : null;
    baseComments = asNumber(prev.comments);
  } else {
    baseDanmaku = 0;
    baseDanmakuValid = 0;
    baseDanmakuSum = 0;
    baseComments = 0;
  }
  const item = {
    key,
    tvId: candidate.tvid,
    kind: candidate.kind,
    group: candidate.group || '',
    label: candidate.label,
    title: candidate.title,
    cover: candidate.cover || '',
    pageUrl: candidate.pageUrl,
    durationSec: Number(candidate.durationSec) || 0,
    danmaku: prev ? asNumber(prev.danmaku) : null,
    danmakuValid: prev ? asNullable(prev.danmakuValid) : null,
    danmakuSum: prev ? asNullable(prev.danmakuSum) : null,
    comments: prev ? asNumber(prev.comments) : null,
    capturedAt: prev ? prev.capturedAt || null : null,
    danmakuCapturedAt: prev ? prev.danmakuCapturedAt || null : null,
    commentCapturedAt: prev ? prev.commentCapturedAt || null : null,
    commentCheckedAt: prev ? prev.commentCheckedAt || null : null,
    commentBlockedUntil: prev ? prev.commentBlockedUntil || null : null,
    prevDanmaku: prev ? asNumber(prev.prevDanmaku) : null,
    prevDanmakuValid: prev ? asNullable(prev.prevDanmakuValid) : null,
    prevDanmakuSum: prev ? asNullable(prev.prevDanmakuSum) : null,
    prevDanmakuCapturedAt: prev ? prev.prevDanmakuCapturedAt || null : null,
    prevComments: prev ? asNumber(prev.prevComments) : null,
    prevCommentsCapturedAt: prev ? prev.prevCommentsCapturedAt || null : null,
    firstSeenAt: prev ? (prev.firstSeenAt || prev.capturedAt || prev.commentCapturedAt || null) : nowIso(),
    note: ''
  };
  const notes = [];

  const danmakuDone = sampledThisWindow(item.danmakuCapturedAt);
  if (!inSampleWindow() || danmakuDone) {
    log(key, danmakuDone ? '弹幕量这一轮已经采过，跳过' : '弹幕量不在本十分钟窗口的前半段，跳过');
  } else {
    try {
      const result = await fetchDanmaku(key, candidate.durationSec);
      if (result !== null) {
        item.prevDanmaku = asNumber(item.danmaku);
        item.prevDanmakuValid = asNullable(item.danmakuValid);
        item.prevDanmakuSum = asNullable(item.danmakuSum);
        item.prevDanmakuCapturedAt = item.danmakuCapturedAt;
        item.danmaku = result.total;
        item.danmakuValid = Number.isFinite(result.valid) ? result.valid : null;
        item.danmakuSum = Number.isFinite(result.sum) ? result.sum : null;
        item.danmakuCapturedAt = nowIso();
        item.danmakuPages = result.pages;
        if (result.truncated) notes.push('弹幕分片较多，已统计前 ' + result.pages + ' 个分片');
      }
    } catch (e) {
      notes.push('弹幕量暂未获取');
      log(key, '弹幕失败：' + e.message);
    }
  }

  const commentBlocked = item.commentBlockedUntil && Date.parse(item.commentBlockedUntil) > Date.now();
  const commentDone = sampledThisWindow(item.commentCapturedAt) || sampledThisWindow(item.commentCheckedAt);
  if (commentBlocked || commentDone || !inSampleWindow()) {
    log(key, commentBlocked ? '评论量在退避窗口内，跳过' : (commentDone ? '评论量这一轮已经采过，跳过' : '评论量不在本十分钟窗口的前半段，跳过'));
  } else {
    try {
      const total = await fetchComments(key);
      if (total !== null) {
        item.prevComments = asNumber(item.comments);
        item.prevCommentsCapturedAt = item.commentCapturedAt;
        item.comments = total;
        item.commentCapturedAt = nowIso();
        item.commentBlockedUntil = null;
      }
      item.commentCheckedAt = nowIso();
    } catch (e) {
      item.commentCheckedAt = nowIso();
      if (e.status === 403) {
        item.commentBlockedUntil = new Date(Date.now() + COMMENT_BLOCK_TTL).toISOString();
      }
      notes.push('评论量暂未获取');
      log(key, '评论失败：' + e.message);
    }
  }

  if (!item.danmaku && item.danmaku !== 0) notes.push('弹幕量暂未获取');
  if (!item.comments && item.comments !== 0) notes.push('评论量暂未获取');
  item.note = Array.from(new Set(notes)).join('；');
  item.capturedAt = maxIso(item.danmakuCapturedAt, item.commentCapturedAt);
  /* 基线缺失时，用当天第一次成功采集值兜底，避免凭空放大涨幅。 */
  if (baseDanmaku === null && item.danmaku !== null) baseDanmaku = item.danmaku;
  if (baseDanmakuValid === null && item.danmakuValid !== null) baseDanmakuValid = item.danmakuValid;
  if (baseDanmakuSum === null && item.danmakuSum !== null) baseDanmakuSum = item.danmakuSum;
  if (baseComments === null && item.comments !== null) baseComments = item.comments;
  item.dailyBase = { day: dayKey, danmaku: baseDanmaku, danmakuValid: baseDanmakuValid, danmakuSum: baseDanmakuSum, comments: baseComments };
  item.samples = mergeSamples(prev && prev.samples, item);
  return item;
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

function emptySsBx() {
  return {
    program: '声生不息·天涯共此时',
    platform: '芒果TV',
    status: 'not_supported',
    selectorLabel: '期数',
    note: '节目在芒果TV播出，爱奇艺弹幕/评论接口不适用；暂未接入。',
    episodes: [],
    danmakuTotal: null,
    commentsTotal: null,
    danmakuCovered: 0,
    commentsCovered: 0
  };
}

async function main() {
  const existing = readExisting();
  const prevItems = (existing && existing.items) || {};
  const prevYs2 = prevItems.ys2 || null;

  const ys2 = {
    program: '宇宙闪烁请注意2',
    platform: '爱奇艺',
    albumId: ALBUM_ID,
    browser: 'iqiyi',
    status: 'pending',
    focus: FOCUS_NAME,
    selectorLabel: '内容',
    note: '数据取自宇宙闪烁请注意2节目页；正片未上线时，未播、番外、发布会、宣传片照常展示，物料只保留刘耀文相关公开内容',
    episodes: []
  };

  try {
    const album = await findAlbum();
    let baseRows = [];
    try {
      const auto = album.autoPlayVideo || {};
      const vid = ((auto.pageUrl || '').match(/v_([a-z0-9]+)\.html/i) || [])[1] || '';
      if (vid) {
        const base = await baseInfo(videoIdToEntity(vid));
        baseRows = collectEpisodes(base);
      }
    } catch (e) {
      log('分集信息获取失败，使用公开物料：' + e.message);
    }
    const candidates = buildCandidates(album, baseRows);
    const hasEpisodes = candidates.some((c) => c.kind === 'episode');
    ys2.status = hasEpisodes ? 'ok' : 'clips_only';
    ys2.focus = hasEpisodes ? '' : FOCUS_NAME;
    ys2.selectorLabel = '内容';
    ys2.note = hasEpisodes
      ? ''
      : '数据取自宇宙闪烁请注意2节目页；正片未上线时，未播、番外、发布会、宣传片照常展示，物料只保留刘耀文相关公开内容';
    if (!candidates.length) {
      ys2.status = 'empty';
      ys2.note = '暂无刘耀文相关公开物料；数值保持「-」。';
    }
    await primeBulkComments(candidates.map((c) => c.tvid));
    for (const candidate of candidates) {
      const item = await collectCandidate(candidate, prevYs2);
      ys2.episodes.push(item);
    }
  } catch (e) {
    ys2.status = 'error';
    ys2.note = '暂时没能获取节目信息；数值保持「-」，稍后自动重试。';
    if (prevYs2 && Array.isArray(prevYs2.episodes)) {
      ys2.episodes = prevYs2.episodes;
      ys2.status = prevYs2.status || 'error';
      ys2.selectorLabel = prevYs2.selectorLabel || '内容';
      ys2.note = prevYs2.note || ys2.note;
    }
    log('节目获取失败：' + e.message);
  }

  const danmakuAgg = sumBy(ys2.episodes, 'danmaku');
  const danmakuValidAgg = sumBy(ys2.episodes, 'danmakuValid');
  const danmakuSumAgg = sumBy(ys2.episodes, 'danmakuSum');
  const commentsAgg = sumBy(ys2.episodes, 'comments');
  ys2.danmakuTotal = danmakuAgg.total;
  ys2.danmakuValidTotal = danmakuValidAgg.total;
  ys2.danmakuSumTotal = danmakuSumAgg.total;
  ys2.commentsTotal = commentsAgg.total;
  ys2.danmakuCovered = danmakuAgg.covered;
  ys2.danmakuValidCovered = danmakuValidAgg.covered;
  ys2.danmakuSumCovered = danmakuSumAgg.covered;
  ys2.commentsCovered = commentsAgg.covered;

  const prevHeat = trimHeat(Array.isArray(prevYs2 && prevYs2.heatHistory) ? prevYs2.heatHistory : []);
  let heatHistory = prevHeat;
  const lastHeat = heatHistory.length ? heatHistory[heatHistory.length - 1] : null;
  if (!inSampleWindow() || (lastHeat && sampledThisWindow(lastHeat.t))) {
    if (lastHeat) {
      ys2.heat = Number(lastHeat.v);
      ys2.heatCapturedAt = lastHeat.t;
    }
    log('热度不在本十分钟窗口的前半段或已经采过，跳过');
  } else {
    try {
      const value = await fetchHeat();
      heatHistory = trimHeat(heatHistory.concat([{ t: nowIso(), v: value }]));
      ys2.heat = value;
      ys2.heatCapturedAt = heatHistory[heatHistory.length - 1].t;
    } catch (e) {
      ys2.heat = lastHeat ? Number(lastHeat.v) : (prevYs2 && typeof prevYs2.heat === 'number' ? prevYs2.heat : null);
      ys2.heatCapturedAt = lastHeat ? lastHeat.t : (prevYs2 && prevYs2.heatCapturedAt) || null;
      log('热度失败：' + e.message);
    }
  }
  ys2.heatHistory = heatHistory;

  const payload = {
    updatedAt: nowIso(),
    items: {
      ys2,
      ssbx: emptySsBx()
    }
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
  console.error('iqiyi-metrics failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
});
