#!/usr/bin/env node
/**
 * 每日数据记录：把当天各公开数据源的最新值汇总成一行，追加到 daily-record.json。
 *
 * 数据来自仓库里已有的快照文件（不额外发请求）：
 *   iqiyi-metrics.json   宇宙闪烁：热度 / 弹幕 / 评论
 *   iqiyi-rank.json      宇宙闪烁：爱奇艺风云榜 5 个榜位
 *   mango-metrics.json   声生不息：弹幕 / 评论
 *   blue-eagle.json      声生不息：蓝鹰指数 / 排名
 *   maoyan-heat.json     两台节目：猫眼综艺网播热度（未上榜记空）
 *   douyin-hot.json      两台节目：抖音热榜最好名次
 *   hotsearch.json       两台节目：微博热搜最好名次
 *   manual-record.json   手动填报（云合市占/排名等没有公开接口的指标）
 *
 * 同一日期重复运行时按「非空覆盖」合并，不会产生重复行；
 * manual-record.json 里的值优先于自动抓取，并可补录历史日期。
 * 由 .github/workflows/daily-record.yml 每天北京时间 03:00 触发。
 *
 * 用法：
 *   node scripts/daily-record.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'daily-record.json');
const OUT_CSV = path.resolve(ROOT, 'daily-record.csv');
const TOPIC_OUT = path.resolve(ROOT, 'topic-plays.json');
const TOPIC_METRIC_IDS = { douyin_liuyaowen: 'douyin_topic_liuyaowen' };
const VERBOSE = new Set(process.argv.slice(2)).has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[daily-record]', ...p); };

const KEEP_DAYS = 366;

// CSV 列顺序：节目 / 日期 + 各指标（两个节目共用一张表，缺的留空）
const CSV_COLUMNS = [
  ['yunhe_rank', '云合排名'],
  ['dengta_rank', '灯塔排名'],
  ['maoyan_heat', '猫眼热度'],
  ['lanying_index', '蓝鹰指数'],
  ['lanying_rank', '蓝鹰排名'],
  ['heat_max', '站内峰值']
];

const PROGRAMS = {
  ys2: {
    name: '宇宙闪烁请注意2',
    platform: '爱奇艺',
    weibo: ['宇宙闪烁', '宇闪'],
    douyin: 'ys2',
    episode: { start: '2026-12-12' }
  },
  ssbx: {
    name: '声生不息·天涯共此时',
    platform: '芒果TV · 湖南卫视',
    weibo: ['声生不息', '声生'],
    douyin: 'ssbx',
    episode: { start: '2026-11-20' }
  }
};

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(ROOT, name), 'utf8'));
  } catch (e) {
    log('skip', name, e.message);
    return null;
  }
}

const num = (v) => {
  const n = Number(v);
  return isFinite(n) && v !== '' && v !== null && v !== undefined ? n : null;
};

function bjDate(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 某天（北京时间）站内热度的最高采样值
function heatPeak(history, date) {
  let max = null;
  (Array.isArray(history) ? history : []).forEach((p) => {
    const t = Date.parse(p && p.t);
    const v = Number(p && p.v);
    if (!isFinite(t) || !isFinite(v)) return;
    if (bjDate(new Date(t)) !== date) return;
    if (max === null || v > max) max = v;
  });
  return max;
}

// 按每周一期的排播把日期归到「第 N 期」（以正片首播日为第 1 期）
function episodeOf(date, cfg) {
  if (!cfg || !cfg.start) return '';
  const day = Date.parse(date + 'T00:00:00Z');
  const start = Date.parse(cfg.start + 'T00:00:00Z');
  if (!isFinite(day) || !isFinite(start) || day < start) return '';
  return '第' + (Math.floor((day - start) / (7 * 86400000)) + 1) + '期';
}

function bestWeibo(hot, words) {
  const items = (hot && Array.isArray(hot.items)) ? hot.items : [];
  let best = null;
  for (const row of items) {
    if (!row || !row.word) continue;
    if (!words.some((w) => row.word.includes(w))) continue;
    const rank = num(row.rank);
    if (rank && (!best || rank < best)) best = rank;
  }
  return best;
}

function bestDouyin(douyin, keyword) {
  const matches = (douyin && Array.isArray(douyin.matches)) ? douyin.matches : [];
  let best = null;
  for (const m of matches) {
    if (!m || m.keyword !== keyword) continue;
    const rank = num(m.rank);
    if (!rank) continue;
    if (!best || rank < best.rank) best = { rank, board: m.board || '', word: m.word || '' };
  }
  return best ? String(best.board || '').replace(/榜$/, '') + ' #' + best.rank : '';
}

function buildValues(key, files, date) {
  const { iqiyi, mango, rank, lanying, maoyan, douyin, hot } = files;
  const program = PROGRAMS[key];
  const base = {
    maoyan_heat: null,
    maoyan_rank: null,
    douyin: bestDouyin(douyin, program.douyin),
    weibo: bestWeibo(hot, program.weibo)
  };

  const my = maoyan && maoyan.programs ? maoyan.programs[key] : null;
  if (my && my.listed) {
    base.maoyan_heat = num(my.heat);
    base.maoyan_rank = num(my.rank);
  }

  if (key === 'ys2') {
    const item = iqiyi && iqiyi.items ? iqiyi.items.ys2 : null;
    const boards = rank && Array.isArray(rank.boards) ? rank.boards : [];
    const boardRank = (boardKey) => {
      const b = boards.find((x) => x && x.key === boardKey);
      return b ? num(b.rank) : null;
    };
    return {
      heat: item ? num(item.heat) : null,
      heat_max: item ? heatPeak(item.heatHistory, date) : null,
      danmaku: item ? num(item.danmakuTotal) : null,
      comments: item ? num(item.commentsTotal) : null,
      rank_rising: boardRank('rising'),
      rank_reality: boardRank('reality'),
      rank_mustsee: boardRank('mustsee'),
      rank_hot: boardRank('hot'),
      rank_score: boardRank('score'),
      ...base
    };
  }

  const item = mango && mango.items ? mango.items.ssbx : null;
  return {
    danmaku: item ? num(item.danmakuTotal) : null,
    comments: item ? num(item.commentsTotal) : null,
    ...base
  };
}


function topicDisplay(v) {
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(v);
}

// 话题播放量：抖音取 liuyaowen-metrics.json 的最新值，小红书取 manual-record.json 的 topics
function appendTopics(metricsData, manual) {
  let file = { meta: {}, topics: {} };
  try { file = JSON.parse(fs.readFileSync(TOPIC_OUT, 'utf8')); } catch (e) {}
  file.topics = file.topics || {};
  const day = bjDate();
  let changed = false;
  const upsert = (id, date, value) => {
    if (!isFinite(value) || value <= 0) return;
    const topic = file.topics[id] || (file.topics[id] = { name: '', platform: '', url: '', unit: '', samples: [] });
    const samples = Array.isArray(topic.samples) ? topic.samples : [];
    const idx = samples.findIndex((s) => s && s.date === date);
    if (idx >= 0) {
      if (value > Number(samples[idx].value)) {
        samples[idx] = { ...samples[idx], value, display: topicDisplay(value) };
        changed = true;
      }
    } else {
      samples.push({ t: date + 'T23:59:00+08:00', date, value, display: topicDisplay(value) });
      changed = true;
    }
    samples.sort((a, b) => String(a.t || a.date).localeCompare(String(b.t || b.date)));
    topic.samples = samples.slice(-400);
  };
  const metrics = metricsData && Array.isArray(metricsData.metrics) ? metricsData.metrics : [];
  for (const [topicId, metricId] of Object.entries(TOPIC_METRIC_IDS)) {
    const m = metrics.find((x) => x && x.id === metricId);
    if (m && m.status === 'ok') upsert(topicId, day, num(m.value));
  }
  const manualTopics = manual && manual.topics ? manual.topics : {};
  for (const [topicId, byDate] of Object.entries(manualTopics)) {
    if (!byDate || typeof byDate !== 'object') continue;
    for (const [date, raw] of Object.entries(byDate)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      upsert(topicId, date, num(raw));
    }
  }
  if (changed) {
    file.meta = { ...(file.meta || {}), updated_at: nowIso() };
    fs.writeFileSync(TOPIC_OUT, JSON.stringify(file, null, 2) + '\n');
    log('topics updated', Object.keys(file.topics).map((k) => k + ':' + (file.topics[k].samples || []).length).join(' '));
  }
}

function mergeValues(prev, next) {
  const out = { ...(prev || {}) };
  for (const [k, v] of Object.entries(next || {})) {
    if (v === null || v === undefined || v === '') {
      if (!(k in out)) out[k] = v;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function main() {
  const now = new Date();
  const date = bjDate(now);
  const files = {
    iqiyi: readJson('iqiyi-metrics.json'),
    mango: readJson('mango-metrics.json'),
    rank: readJson('iqiyi-rank.json'),
    lanying: readJson('blue-eagle.json'),
    maoyan: readJson('maoyan-heat.json'),
    douyin: readJson('douyin-hot.json'),
    hot: readJson('hotsearch.json'),
    metrics: readJson('liuyaowen-metrics.json')
  };

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  const manual = readJson('manual-record.json');

  const programs = {};
  for (const key of Object.keys(PROGRAMS)) {
    const prev = old && old.programs && old.programs[key] ? old.programs[key] : { rows: [] };
    const rows = Array.isArray(prev.rows) ? prev.rows.slice() : [];
    const values = buildValues(key, files, date);
    const idx = rows.findIndex((r) => r && r.date === date);
    if (idx >= 0) {
      rows[idx] = { ...rows[idx], recorded_at: now.toISOString(), values: mergeValues(rows[idx].values, values) };
    } else {
      rows.push({ date, recorded_at: now.toISOString(), values });
    }
    const manualRows = manual && manual.programs && manual.programs[key] ? manual.programs[key] : {};
    for (const [day, valuesObj] of Object.entries(manualRows)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !valuesObj || typeof valuesObj !== 'object') continue;
      const j = rows.findIndex((r) => r && r.date === day);
      if (j >= 0) rows[j] = { ...rows[j], values: mergeValues(rows[j].values, valuesObj) };
      else rows.push({ date: day, recorded_at: now.toISOString(), values: mergeValues(null, valuesObj) });
    }
    // 蓝鹰是日榜，按榜单自己的日期入表，而不是抓取当天
    if (key === 'ssbx' && files.lanying && files.lanying.program && files.lanying.program.listed) {
      const ly = files.lanying.program;
      const lyDate = files.lanying.meta && /^\d{4}-\d{2}-\d{2}$/.test(String(files.lanying.meta.date || ''))
        ? String(files.lanying.meta.date) : '';
      rows.forEach((r) => {
        if (r.values) { delete r.values.lanying_index; delete r.values.lanying_rank; }
      });
      if (lyDate) {
        const lyValues = { lanying_index: num(ly.index), lanying_rank: num(ly.rank) };
        const j = rows.findIndex((r) => r && r.date === lyDate);
        if (j >= 0) rows[j] = { ...rows[j], values: mergeValues(rows[j].values, lyValues) };
        else rows.push({ date: lyDate, recorded_at: now.toISOString(), values: mergeValues(null, lyValues) });
      }
    }

    rows.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    rows.forEach((r) => {
      r.episode = episodeOf(r.date, PROGRAMS[key].episode);
      if (r.values) delete r.values.maoyan;
      // 用历史采样回填每天的热度峰值（含次日凌晨补前一天）
      if (key === 'ys2' && files.iqiyi && files.iqiyi.items && files.iqiyi.items.ys2) {
        const peak = heatPeak(files.iqiyi.items.ys2.heatHistory, r.date);
        if (peak !== null) {
          r.values = r.values || {};
          r.values.heat_max = peak;
        }
      }
    });
    programs[key] = {
      name: PROGRAMS[key].name,
      platform: PROGRAMS[key].platform,
      rows: rows.slice(-KEEP_DAYS)
    };
    log(key, date, JSON.stringify(values));
  }

  const payload = {
    updatedAt: now.toISOString(),
    date,
    programs
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');

  const csvCell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [['节目', '日期', '期数'].concat(CSV_COLUMNS.map((col) => col[1])).join(',')];
  for (const key of Object.keys(programs)) {
    const program = programs[key];
    for (const row of program.rows) {
      const values = row.values || {};
      lines.push([program.name, row.date, row.episode || ''].concat(CSV_COLUMNS.map((col) => values[col[0]])).map(csvCell).join(','));
    }
  }
  fs.writeFileSync(OUT_CSV, '\ufeff' + lines.join('\n') + '\n');

  appendTopics(files.metrics, manual);

  log('wrote', OUT, 'rows', Object.keys(programs).map((k) => k + ':' + programs[k].rows.length).join(' '));
}

main();
