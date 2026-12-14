#!/usr/bin/env node
/**
 * 任务进度采集：读取 Supabase goal_tasks 里配置了 progress_metrics 的在架任务，
 * 按任务链接抓取平台公开累计数，写入 task-progress.json。
 *
 * 支持：
 *   - 芒果TV动态：评论 / 点赞 / 转发（mgccmt 公开接口）
 *   - 芒果TV视频：评论（comment getCount，按 cid 统计）/ 弹幕（rdbarrage 分窗口累加）
 *   - 爱奇艺节目：热度（节目页公开文本）
 *   - 爱奇艺单条：评论 / 弹幕（按 episode_key 读 iqiyi-metrics.json 的按期数据）
 *   - 抖音话题：播放量（challenge detail 公开接口）
 *
 * 约束：
 *   - 只读公开接口，不登录、不带账号信息；
 *   - 单个指标失败时保留上一次成功值，不估算；
 *   - 任务或指标被删除后，对应结果从 JSON 中移除。
 *
 * 用法：
 *   node scripts/task-metrics.mjs --dry-run --verbose
 *   node scripts/task-metrics.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.cwd(), 'task-progress.json');
const CFG = path.resolve(process.cwd(), 'supabase-config.js');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CONCURRENCY = 3;
const WINDOW_MS = 60 * 1000;
const MAX_WINDOWS = 300;
const RETRY = 2;

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...p) => { if (VERBOSE) console.log(...p); };

const METRICS = {
  'mango.dynamic.comments': { label: '评论', unit: '条' },
  'mango.dynamic.likes': { label: '点赞', unit: '个' },
  'mango.dynamic.shares': { label: '转发', unit: '次' },
  'mango.video.comments': { label: '评论', unit: '条' },
  'mango.video.danmaku': { label: '弹幕', unit: '条' },
  'iqiyi.video.comments': { label: '评论', unit: '条' },
  'iqiyi.video.danmaku': { label: '弹幕', unit: '条' },
  'iqiyi.album.heat': { label: '热度', unit: '' },
  'douyin.topic.plays': { label: '播放', unit: '次' }
};

function readConfig() {
  const text = fs.readFileSync(CFG, 'utf8');
  const url = (text.match(/SUPABASE_URL\s*=\s*'([^']+)'/) || [])[1] || '';
  const key = (text.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/) || [])[1] || '';
  if (!url || !key) throw new Error('supabase-config.js 缺少 URL 或 anon key');
  return { url, key };
}

async function request(url, options = {}, as = 'json') {
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY; attempt++) {
    if (attempt) await sleep(700 * attempt);
    try {
      const res = await fetch(url, {
        ...options,
        headers: { 'user-agent': UA, ...(options.headers || {}) },
        signal: AbortSignal.timeout(25000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return as === 'text' ? res.text() : res.json();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('request failed');
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function parseProgress(list) {
  let rows = list;
  if (typeof rows === 'string') {
    try { rows = JSON.parse(rows); } catch (e) { rows = []; }
  }
  if (!Array.isArray(rows)) return [];
  return rows.map((item) => {
    const metric = String(item && item.metric || '');
    const target = Number(item && item.target);
    if (!METRICS[metric] || !Number.isFinite(target) || target <= 0) return null;
    return { metric, target: Math.floor(target) };
  }).filter(Boolean);
}

function detect(url) {
  const text = String(url || '');
  let m;
  if ((m = text.match(/[?&]dynamicId=(\d+)/)) && /mgtv\.com\//.test(text)) {
    return { kind: 'mango.dynamic', dynamicId: m[1] };
  }
  if ((m = text.match(/mgtv\.com\/b\/(\d+)\/(\d+)\.html/i))) {
    return { kind: 'mango.video', cid: m[1], vid: m[2] };
  }
  if ((m = text.match(/https?:\/\/[^\s]*iqiyi\.com\/a_[a-z0-9]+\.html/i))) {
    return { kind: 'iqiyi.album', albumUrl: m[0] };
  }
  if ((m = text.match(/douyin\.com\/hashtag\/(\d+)/i))) {
    return { kind: 'douyin.topic', topicId: m[1] };
  }
  return null;
}

async function fetchMangoDynamic(id) {
  const data = await request('https://mgccmt.api.mgtv.com/online/dynamic/detail?dynamicId=' + encodeURIComponent(id) + '&platform=wap&abroad=0', {
    headers: { referer: 'https://app.mgtv.com/' }
  });
  const d = data && data.data && data.data.dynamic;
  if (!d) throw new Error('dynamic not found');
  return {
    'mango.dynamic.comments': toNumber(d.commentNum),
    'mango.dynamic.likes': toNumber(d.praiseNum),
    'mango.dynamic.shares': toNumber(d.shareNum)
  };
}

async function fetchMangoComments(cid, vid) {
  const data = await request('https://comment.mgtv.com/v4/comment/getCount?subjectId=' + encodeURIComponent(vid) + '&subjectType=hunantv2014&cid=' + encodeURIComponent(cid) + '&platform=pc', {
    headers: { referer: 'https://www.mgtv.com/b/' + cid + '/' + vid + '.html' }
  });
  const n = toNumber(data && data.data && data.data.commentCount);
  if (n === null) throw new Error('comment count missing');
  return n;
}

function parseDuration(text) {
  const parts = String(text || '').trim().split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}

async function fetchMangoDuration(vid) {
  const data = await request('https://pcweb.api.mgtv.com/video/info?vid=' + encodeURIComponent(vid), {
    headers: { referer: 'https://www.mgtv.com/' }
  });
  const seconds = parseDuration(data && data.data && data.data.info && data.data.info.time);
  if (!(seconds > 0)) throw new Error('duration missing');
  return seconds;
}

async function fetchMangoDanmaku(cid, vid, durationSec) {
  const totalMs = Math.max(0, Number(durationSec) * 1000);
  const count = Math.min(MAX_WINDOWS, Math.max(1, Math.ceil((totalMs + WINDOW_MS) / WINDOW_MS)));
  const times = Array.from({ length: count }, (_, i) => i * WINDOW_MS);
  const results = [];
  for (let i = 0; i < times.length; i += CONCURRENCY) {
    const batch = times.slice(i, i + CONCURRENCY);
    const part = await Promise.all(batch.map(async (time) => {
      const url = 'https://galaxy.bz.mgtv.com/rdbarrage?version=2.0.0&vid=' + encodeURIComponent(vid) + '&cid=' + encodeURIComponent(cid) + '&time=' + time;
      const data = await request(url, { headers: { referer: 'https://www.mgtv.com/b/' + cid + '/' + vid + '.html' } });
      const items = data && data.data && data.data.items;
      if (!Array.isArray(items)) throw new Error('danmaku items missing');
      return items.length;
    }));
    results.push(...part);
    await sleep(250);
  }
  return results.reduce((sum, n) => sum + n, 0);
}

async function fetchIqiyiHeat(albumUrl) {
  const html = await request(albumUrl, { headers: { referer: 'https://www.iqiyi.com/' } }, 'text');
  let m = html.match(/album-hot[\s\S]{0,160}?热度\s*([0-9][0-9,]*(?:\.[0-9]+)?\s*万?)/);
  if (!m) m = html.match(/热度\s*([0-9][0-9,]*(?:\.[0-9]+)?\s*万?)/);
  if (!m) throw new Error('heat not found');
  let raw = m[1].replace(/[,\s]/g, '');
  let scale = 1;
  if (/万$/.test(raw)) { raw = raw.replace(/万$/, ''); scale = 10000; }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error('heat invalid');
  return Math.round(n * scale);
}

let iqiyiEpisodeCache = null;
function iqiyiEpisodes() {
  if (iqiyiEpisodeCache) return iqiyiEpisodeCache;
  try {
    const data = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'iqiyi-metrics.json'), 'utf8'));
    iqiyiEpisodeCache = data && data.items && typeof data.items === 'object' ? data.items : {};
  } catch (e) {
    iqiyiEpisodeCache = {};
  }
  return iqiyiEpisodeCache;
}

function findIqiyiEpisode(tvId) {
  const id = String(tvId || '');
  if (!id) return null;
  const items = iqiyiEpisodes();
  for (const key of Object.keys(items)) {
    const eps = items[key] && items[key].episodes;
    if (!Array.isArray(eps)) continue;
    const found = eps.find((ep) => ep && String(ep.tvId || ep.key || '') === id);
    if (found) return found;
  }
  return null;
}

/* 弹幕口径跟管理页发布的内容配置保持一致（program-cards.yushan.danmakuMode）。
   valid = 旧字段 danmaku；sum = 爱奇艺累计值。读取失败时按有效处理。 */
let iqiyiDanmakuModeCache = null;
async function iqiyiDanmakuMode() {
  if (iqiyiDanmakuModeCache) return iqiyiDanmakuModeCache;
  try {
    const { url, key } = readConfig();
    const rows = await request(url + '/rest/v1/site_config?select=value&key=eq.module_items', {
      headers: { apikey: key, Authorization: 'Bearer ' + key, accept: 'application/json' }
    });
    const value = Array.isArray(rows) && rows[0] ? rows[0].value : null;
    const card = value && value['program-cards'] && value['program-cards'].yushan;
    iqiyiDanmakuModeCache = card && card.danmakuMode === 'sum' ? 'sum' : 'valid';
  } catch (e) {
    log('读取弹幕口径失败，按有效（valid）处理：' + e.message);
    return 'valid';
  }
  return iqiyiDanmakuModeCache;
}

async function fetchDouyinPlays(topicId) {
  const api = 'https://www.douyin.com/aweme/v1/web/challenge/detail/?ch_id=' + encodeURIComponent(topicId) + '&aid=6383&device_platform=webapp';
  const data = await request(api, {
    headers: {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: 'https://www.douyin.com/hashtag/' + topicId
    }
  });
  const info = data && (data.ch_info || data.challenge_info || data.data);
  const n = toNumber(info && info.view_count);
  if (n === null || n <= 0) throw new Error('view_count missing');
  return n;
}

async function collectValues(kind, info, wanted) {
  const values = {};
  if (kind === 'mango.dynamic') {
    const all = await fetchMangoDynamic(info.dynamicId);
    Object.keys(all).forEach((key) => { if (wanted.has(key) && all[key] !== null) values[key] = all[key]; });
  } else if (kind === 'mango.video') {
    if (wanted.has('mango.video.comments')) values['mango.video.comments'] = await fetchMangoComments(info.cid, info.vid);
    if (wanted.has('mango.video.danmaku')) {
      let duration = 0;
      try { duration = await fetchMangoDuration(info.vid); } catch (e) { log('duration failed: ' + e.message); }
      if (!(duration > 0)) throw new Error('时长未知，弹幕暂未统计');
      values['mango.video.danmaku'] = await fetchMangoDanmaku(info.cid, info.vid, duration);
    }
  } else if (kind === 'iqiyi.episode') {
    const ep = findIqiyiEpisode(info.tvId);
    if (!ep) throw new Error('这一期的爱奇艺数据还没采集到');
    if (wanted.has('iqiyi.video.comments')) {
      const n = toNumber(ep.comments);
      if (n === null) throw new Error('这期评论数还没采到');
      values['iqiyi.video.comments'] = n;
    }
    if (wanted.has('iqiyi.video.danmaku')) {
      const mode = await iqiyiDanmakuMode();
      const n = toNumber(mode === 'sum' ? ep.danmakuSum : ep.danmaku);
      if (n === null) throw new Error(mode === 'sum' ? '这期累计弹幕数还没采到' : '这期弹幕数还没采到');
      values['iqiyi.video.danmaku'] = n;
    }
  } else if (kind === 'iqiyi.album') {
    values['iqiyi.album.heat'] = await fetchIqiyiHeat(info.albumUrl);
  } else if (kind === 'douyin.topic') {
    values['douyin.topic.plays'] = await fetchDouyinPlays(info.topicId);
  }
  return values;
}

function readExisting() {
  try {
    const data = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    return data && typeof data === 'object' && data.tasks && typeof data.tasks === 'object' ? data : { tasks: {} };
  } catch (e) {
    return { tasks: {} };
  }
}

async function loadTasks() {
  const { url, key } = readConfig();
  const headers = { apikey: key, Authorization: 'Bearer ' + key };
  const base = url + '/rest/v1/goal_tasks?active=eq.true&order=sort_order.asc&select=id,title,url,goal_id';
  const tries = [',progress_metrics,episode_key', ',progress_metrics', ''];
  let lastError = null;
  let degraded = false;
  for (const extra of tries) {
    try {
      const data = await request(base + extra, { headers });
      if (!Array.isArray(data)) throw new Error('goal_tasks response invalid');
      if (extra && data.length && !data.some((row) => row && Object.prototype.hasOwnProperty.call(row, 'progress_metrics'))) {
        degraded = true;
        throw new Error('progress_metrics 字段缺失');
      }
      return { rows: data, degraded };
    } catch (e) {
      lastError = e;
      degraded = true;
      console.log('[goal_tasks 读字段失败] select' + extra + '：' + (e && e.message ? e.message : 'error'));
    }
  }
  throw lastError || new Error('goal_tasks request failed');
}

async function main() {
  let rows = [];
  let degraded = false;
  try {
    const loaded = await loadTasks();
    rows = loaded.rows;
    degraded = loaded.degraded;
  } catch (e) {
    console.log('读取任务失败，保留现有进度：' + e.message);
    return;
  }
  const existing = readExisting();
  const next = {};
  let changed = false;
  const existingCount = Object.keys(existing.tasks || {}).length;

  for (const row of rows) {
    const metrics = parseProgress(row && row.progress_metrics);
    if (!metrics.length) continue;
    const id = String(row.id || '');
    let info = detect(row.url);
    if (row.episode_key && (!info || info.kind === 'iqiyi.album')) {
      info = { kind: 'iqiyi.episode', tvId: String(row.episode_key) };
    }
    if (!id || !info) {
      log('跳过无法识别的任务：' + String(row.title || ''));
      continue;
    }
    const wanted = new Set(metrics.map((m) => m.metric));
    let values = {};
    let error = '';
    try {
      values = await collectValues(info.kind, info, wanted);
    } catch (e) {
      error = e && e.message ? e.message : 'fetch failed';
      log('抓取失败 ' + id + '：' + error);
    }
    const prevEntry = existing.tasks && existing.tasks[id];
    const prevItems = prevEntry && Array.isArray(prevEntry.items) ? prevEntry.items : [];
    const items = metrics.map((metric) => {
      const def = METRICS[metric.metric];
      const prev = prevItems.find((item) => item && item.metric === metric.metric);
      if (Object.prototype.hasOwnProperty.call(values, metric.metric)) {
        return { metric: metric.metric, label: def.label, unit: def.unit, target: metric.target, value: values[metric.metric], capturedAt: nowIso(), note: '' };
      }
      if (prev && Number.isFinite(Number(prev.value))) {
        return { metric: metric.metric, label: def.label, unit: def.unit, target: metric.target, value: Number(prev.value), capturedAt: prev.capturedAt || null, note: error ? '本次抓取失败，保留上次值' : (prev.note || '') };
      }
      return { metric: metric.metric, label: def.label, unit: def.unit, target: metric.target, value: null, capturedAt: null, note: error || '等待采集' };
    });
    const stamps = items.map((item) => Date.parse(item.capturedAt || '')).filter((t) => Number.isFinite(t));
    const updatedAt = stamps.length ? new Date(Math.max(...stamps)).toISOString() : nowIso();
    next[id] = { title: String(row.title || ''), goalId: String(row.goal_id || ''), updatedAt, items };
    changed = true;
    await sleep(300);
  }

  if (degraded && !Object.keys(next).length && existingCount) {
    console.log('进度指标读取降级且本轮无数据，保留现有进度（' + existingCount + ' 条）');
    return;
  }

  const output = { updatedAt: nowIso(), tasks: next };
  const serialized = JSON.stringify(output, null, 2) + '\n';
  if (DRY) {
    console.log(serialized);
    return;
  }
  fs.writeFileSync(OUT, serialized);
  console.log('wrote ' + OUT + ' (' + Object.keys(next).length + ' tasks)');
  if (!changed) log('nothing changed');
}

main().catch((e) => {
  console.error('task-metrics failed: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
