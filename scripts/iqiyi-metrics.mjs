#!/usr/bin/env node
/**
 * 爱奇艺公开数据整理：弹幕量与评论量。
 *
 * 只读取公开页面与公开接口，不登录、不带账号信息。
 * 频率约束（页面约定）：
 *   - 评论：每 30–60 分钟最多一次（本脚本随 30 分钟定时任务运行）；
 *   - 弹幕：每 6–24 小时一次，脚本内按 12 小时节流；
 *   - 失败退避：403/风控一律视为“没有拿到数据”，保留上次数值，不编造。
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
const OUT = path.resolve(process.cwd(), 'iqiyi-metrics.json');
const KEYWORD = '宇宙闪烁请注意第2季';
const ALBUM_ID = '6206056351576301';
const DANMAKU_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function log(...parts) {
  if (VERBOSE) console.log(...parts);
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

async function get(url, { timeout = 20000, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': UA,
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...headers
      }
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 搜索：找到节目与最新物料 ---------- */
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
  const res = await get(searchUrl(KEYWORD), {
    headers: { origin: 'https://www.iqiyi.com', referer: 'https://www.iqiyi.com/' }
  });
  if (!res.ok) throw new Error('search HTTP ' + res.status);
  const data = await res.json();
  const templates = (data && data.data && data.data.templates) || [];
  for (const tpl of templates) {
    const album = tpl && tpl.albumInfo;
    if (!album) continue;
    if (String(album.qipuId) !== ALBUM_ID && !/宇宙闪烁请注意/.test(album.title || '')) continue;
    const auto = album.autoPlayVideo || {};
    const tvMatch = String(auto.playUrl || '').match(/tvid=(\d+)/);
    const prevues = Array.isArray(album.prevues) ? album.prevues : [];
    const autoTitle = (prevues.find((p) => String(p.qipuId) === String(auto.qipuId)) || {}).title || '';
    return {
      albumId: String(album.qipuId || ALBUM_ID),
      title: album.title || KEYWORD,
      tvId: tvMatch ? tvMatch[1] : '',
      pageUrl: auto.pageUrl || '',
      episodeTitle: autoTitle || '最新物料'
    };
  }
  throw new Error('album not found in search');
}

/* ---------- 分集：优先找正片 ---------- */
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
              order: Number(ep.album_order) || 0,
              contentType: Number(ep.content_type)
            });
          }
        }
      }
    }
  }
  return rows;
}

/* ---------- 弹幕：分片头部的累计值 ---------- */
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
async function fetchDanmakuTotal(tvId) {
  const padded = '0000' + tvId;
  const bulletPath = padded.slice(-4, -2) + '/' + padded.slice(-2);
  const sign = md5Hex(`${tvId}_60_1cbzuw1259a`).slice(-8);
  const url = `https://cmts.iqiyi.com/bullet/${bulletPath}/${tvId}_60_1_${sign}.br`;
  const res = await get(url, { headers: { referer: 'https://www.iqiyi.com/', 'accept-encoding': 'br' } });
  if (!res.ok) throw new Error('danmaku HTTP ' + res.status);
  const compressed = Buffer.from(await res.arrayBuffer());
  const payload = zlib.brotliDecompressSync(compressed);
  const fields = parseProtoFields(payload);
  const code = fields.find((f) => f.number === 1 && f.bytes);
  if (code && code.bytes.toString('utf8') !== 'A00000') {
    throw new Error('danmaku code ' + code.bytes.toString('utf8'));
  }
  const values = fields
    .filter((f) => (f.number === 2 || f.number === 3) && f.value !== undefined)
    .map((f) => Number(f.value))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return values.length ? Math.max(...values) : null;
}

/* ---------- 评论：第一页 totalCount ---------- */
async function fetchComments(tvId) {
  const url = 'https://sns-comment.iqiyi.com/v3/comment/get_comments.action?business_type=17&agent_type=1&content_id=' +
    encodeURIComponent(tvId) + '&page_size=10&page=1';
  const res = await get(url, { headers: { referer: 'https://www.iqiyi.com/' } });
  if (!res.ok) throw new Error('comments HTTP ' + res.status);
  const data = await res.json();
  const total = Number(data && data.data && data.data.totalCount);
  return Number.isFinite(total) && total >= 0 ? total : null;
}

async function main() {
  const existing = readExisting();
  const prev = existing && existing.items && existing.items.ys2 ? existing.items.ys2 : null;
  const item = {
    program: '宇宙闪烁请注意2',
    platform: '爱奇艺',
    albumId: ALBUM_ID,
    tvId: prev ? prev.tvId : '',
    episodeTitle: prev ? prev.episodeTitle : '',
    pageUrl: prev ? prev.pageUrl : '',
    danmaku: prev && typeof prev.danmaku === 'number' ? prev.danmaku : null,
    comments: prev && typeof prev.comments === 'number' ? prev.comments : null,
    capturedAt: nowIso(),
    danmakuCapturedAt: prev ? prev.danmakuCapturedAt || null : null,
    commentCapturedAt: prev ? prev.commentCapturedAt || null : null,
    note: ''
  };
  const errors = [];

  let target = null;
  try {
    const album = await findAlbum();
    item.albumId = album.albumId || item.albumId;
    let tvId = album.tvId;
    let episodeTitle = album.episodeTitle;
    let pageUrl = album.pageUrl;
    try {
      await sleep(3000);
      const base = await baseInfo(videoIdToEntity((pageUrl.match(/v_([a-z0-9]+)\.html/i) || [])[1] || ''));
      const episodes = collectEpisodes(base).filter((ep) => ep.contentType === 1);
      if (episodes.length) {
        episodes.sort((a, b) => (a.order || 0) - (b.order || 0));
        const latest = episodes[episodes.length - 1];
        tvId = latest.tvid;
        episodeTitle = latest.title || episodeTitle;
        pageUrl = 'https://www.iqiyi.com/a_1qa82m2hda9.html';
      }
    } catch (e) {
      log('正片列表获取失败，使用最新物料：' + e.message);
    }
    if (tvId) {
      target = { tvId, episodeTitle, pageUrl };
      item.tvId = tvId;
      item.episodeTitle = episodeTitle;
      item.pageUrl = pageUrl;
    }
  } catch (e) {
    errors.push('节目信息：' + e.message);
  }

  if (target) {
    const lastDanmaku = item.danmakuCapturedAt ? Date.parse(item.danmakuCapturedAt) : 0;
    const danmakuFresh = prev && prev.tvId === target.tvId && item.danmaku !== null &&
      lastDanmaku && (Date.now() - lastDanmaku < DANMAKU_MIN_INTERVAL_MS);
    if (danmakuFresh) {
      log('弹幕量仍在 12 小时窗口内，跳过本次请求');
    } else {
      try {
        const total = await fetchDanmakuTotal(target.tvId);
        if (total !== null) {
          if (total !== item.danmaku) item.danmakuCapturedAt = nowIso();
          item.danmaku = total;
        }
      } catch (e) {
        errors.push('弹幕量：' + e.message);
      }
    }

    try {
      await sleep(3000);
      const total = await fetchComments(target.tvId);
      if (total !== null) {
        if (total !== item.comments) item.commentCapturedAt = nowIso();
        item.comments = total;
      }
    } catch (e) {
      errors.push('评论量：' + e.message);
    }
  }

  if (errors.length) {
    item.note = errors.join('；');
    log('未获取项：' + item.note);
  }

  // 采集时间取最近一次成功拿到数值的时间；数值没变就不改时间，避免定时任务无意义地反复提交。
  const stamps = [item.danmakuCapturedAt, item.commentCapturedAt].filter(Boolean).sort();
  item.capturedAt = stamps.length ? stamps[stamps.length - 1] : (prev ? prev.capturedAt : null);

  const payload = { updatedAt: nowIso(), items: { ys2: item } };
  if (existing && existing.items && JSON.stringify(existing.items) === JSON.stringify(payload.items)) {
    payload.updatedAt = existing.updatedAt || payload.updatedAt;
  } else if (prev && prev.note === item.note && prev.tvId === item.tvId && prev.danmaku === item.danmaku && prev.comments === item.comments) {
    payload.updatedAt = existing.updatedAt || payload.updatedAt;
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
