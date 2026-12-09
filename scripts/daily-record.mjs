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
const VERBOSE = new Set(process.argv.slice(2)).has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[daily-record]', ...p); };

const KEEP_DAYS = 366;

// CSV 列顺序：节目 / 日期 + 各指标（两个节目共用一张表，缺的留空）
const CSV_COLUMNS = [
  ['heat', '热度'],
  ['danmaku', '弹幕'],
  ['comments', '评论'],
  ['rank_rising', '飙升榜'],
  ['rank_reality', '真人秀'],
  ['rank_mustsee', '必看'],
  ['rank_hot', '热播'],
  ['rank_score', '高分'],
  ['lanying_index', '蓝鹰指数'],
  ['lanying_rank', '蓝鹰排名'],
  ['yunhe_share', '云合市占'],
  ['yunhe_rank', '云合排名'],
  ['dengta_rank', '灯塔排名'],
  ['maoyan', '猫眼热度'],
  ['douyin', '抖音'],
  ['weibo', '微博']
];

const PROGRAMS = {
  ys2: {
    name: '宇宙闪烁请注意2',
    platform: '爱奇艺',
    weibo: ['宇宙闪烁', '宇闪'],
    douyin: 'ys2'
  },
  ssbx: {
    name: '声生不息·天涯共此时',
    platform: '芒果TV · 湖南卫视',
    weibo: ['声生不息', '声生'],
    douyin: 'ssbx'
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
  return best ? best.board + ' #' + best.rank : '';
}

function buildValues(key, files) {
  const { iqiyi, mango, rank, lanying, maoyan, douyin, hot } = files;
  const program = PROGRAMS[key];
  const base = {
    maoyan: null,
    douyin: bestDouyin(douyin, program.douyin),
    weibo: bestWeibo(hot, program.weibo)
  };

  const my = maoyan && maoyan.programs ? maoyan.programs[key] : null;
  if (my && my.listed && num(my.heat) !== null) {
    base.maoyan = num(my.rank) ? num(my.heat) + ' · #' + num(my.rank) : num(my.heat);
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
  const ly = lanying && lanying.program && lanying.program.listed ? lanying.program : null;
  return {
    lanying_index: ly ? num(ly.index) : null,
    lanying_rank: ly ? num(ly.rank) : null,
    danmaku: item ? num(item.danmakuTotal) : null,
    comments: item ? num(item.commentsTotal) : null,
    ...base
  };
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
    hot: readJson('hotsearch.json')
  };

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  const manual = readJson('manual-record.json');

  const programs = {};
  for (const key of Object.keys(PROGRAMS)) {
    const prev = old && old.programs && old.programs[key] ? old.programs[key] : { rows: [] };
    const rows = Array.isArray(prev.rows) ? prev.rows.slice() : [];
    const values = buildValues(key, files);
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
    rows.sort((a, b) => String(a.date).localeCompare(String(b.date)));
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
  const lines = [['节目', '日期'].concat(CSV_COLUMNS.map((col) => col[1])).join(',')];
  for (const key of Object.keys(programs)) {
    const program = programs[key];
    for (const row of program.rows) {
      const values = row.values || {};
      lines.push([program.name, row.date].concat(CSV_COLUMNS.map((col) => values[col[0]])).map(csvCell).join(','));
    }
  }
  fs.writeFileSync(OUT_CSV, '\ufeff' + lines.join('\n') + '\n');

  log('wrote', OUT, 'rows', Object.keys(programs).map((k) => k + ':' + programs[k].rows.length).join(' '));
}

main();
