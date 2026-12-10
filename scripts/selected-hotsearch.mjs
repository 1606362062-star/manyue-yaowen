#!/usr/bin/env node
/**
 * 精选热搜：只收两档综艺相关的公开在榜词条 + 猫眼综艺热度。
 *
 * 数据来源：
 *   hotsearch.json        微博实时热搜（前 20）
 *   douyin-hot.json       抖音热搜总榜（前 50）
 *   maoyan-variety.json   猫眼专业版微博「综艺TOP10」
 *
 * 规则：
 *   - 只保留命中「声生不息 / 天涯共此时」或「宇宙闪烁」的词条，不列全站热搜。
 *   - 没命中就空数组，页面显示「-」；不补数、不猜名次。
 *   - 猫眼未进 TOP10 记 unlisted，页面显示「-」；日期照抄榜单日期。
 *
 * 用法：
 *   node scripts/selected-hotsearch.mjs --dry-run --verbose
 *   node scripts/selected-hotsearch.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'selected-hotsearch.json');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const SHOWS = [
  {
    id: 'shengsheng',
    name: '声生不息 · 天涯共此时',
    short: '声生不息',
    match: /声生不息|天涯共此时/
  },
  {
    id: 'yushan2',
    name: '宇宙闪烁请注意2',
    short: '宇闪2',
    match: /宇宙闪烁/
  }
];

const nowIso = () => new Date().toISOString();
const log = (...parts) => { if (VERBOSE) console.log(...parts); };

function readJson(name) {
  try { return JSON.parse(fs.readFileSync(path.resolve(ROOT, name), 'utf8')); } catch (e) { return null; }
}

function cleanWord(raw) {
  return String(raw || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/^#+|#+$/g, '')
    .trim();
}

function beijingDate(value) {
  if (!value) return '';
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return s.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d);
}

function weiboItems(snapshot) {
  const rows = snapshot && (Array.isArray(snapshot.items) ? snapshot.items : snapshot.top);
  return (rows || []).map((row) => ({
    platform: 'weibo',
    platform_name: '微博热搜',
    word: cleanWord(row.word),
    rank: Number(row.rank) || null,
    hot: Number(row.hot) > 0 ? Number(row.hot) : null,
    url: row.url || ('https://s.weibo.com/weibo?q=%23' + encodeURIComponent(cleanWord(row.word)) + '%23'),
    date: beijingDate(snapshot && snapshot.meta && snapshot.meta.checked_at)
  })).filter((row) => row.word && row.rank);
}

function douyinItems(snapshot) {
  const rows = (snapshot && Array.isArray(snapshot.top)) ? snapshot.top : [];
  return rows.map((row) => ({
    platform: 'douyin',
    platform_name: '抖音热搜',
    word: cleanWord(row.word),
    rank: Number(row.rank) || null,
    hot: Number(row.hot) > 0 ? Number(row.hot) : null,
    url: 'https://www.douyin.com/search/' + encodeURIComponent(cleanWord(row.word)),
    date: beijingDate(snapshot && snapshot.meta && snapshot.meta.checked_at)
  })).filter((row) => row.word && row.rank);
}

function pickHot(items, show) {
  return items
    .filter((item) => show.match.test(item.word))
    .sort((a, b) => (a.rank - b.rank) || (b.hot || 0) - (a.hot || 0))
    .slice(0, 8);
}

function parseSiteMaoyan(value) {
  const m = /猫眼\s*(\d{4}-\d{2}-\d{2})[：:]\s*第\s*(\d+)(?:\s*[（(]([\d.]+)[）)])?/.exec(String(value || ''));
  if (!m) return null;
  return { date: m[1], rank: Number(m[2]), heat: Number(m[3]) || null };
}

function siteMaoyanRank(show, siteData) {
  // 站点每日记录里的猫眼名次/热度优先，比微博 TOP10 的榜单日期更新。
  if (!siteData) return null;
  const rows = Array.isArray(siteData.programs)
    ? siteData.programs
    : Object.values(siteData.programs || {});
  const row = rows.find((item) => item && (item.name === show.name || String(item.name || '').indexOf(show.short) >= 0));
  if (row) {
    const parsed = parseSiteMaoyan(row.value);
    if (parsed) {
      return {
        ...parsed,
        source: '猫眼专业版 · 综艺热度',
        source_url: 'https://piaofang.maoyan.com/dashboard/web-heat'
      };
    }
  }
  if (show.id !== 'shengsheng' || !Array.isArray(siteData.platform_heat)) return null;
  const heat = siteData.platform_heat.find((item) => item && item.key === 'maoyan_heat');
  if (!heat || !heat.updated_at) return null;
  const m = /第\s*(\d+)/.exec(String(heat.value || ''));
  if (!m) return null;
  return {
    date: String(heat.updated_at).slice(0, 10),
    rank: Number(m[1]),
    heat: null,
    source: heat.source || '猫眼专业版',
    source_url: heat.source_url || 'https://weibo.com/u/5585973943'
  };
}

function buildMaoyan(show, snapshot, siteData) {
  const today = beijingDate(new Date());
  const current = siteMaoyanRank(show, siteData);
  const p = snapshot && snapshot.programs ? snapshot.programs[show.id] : null;
  const meta = (snapshot && snapshot.meta) || {};
  const boardDate = meta.board_date || null;

  let picked = null;
  if (current && (!boardDate || current.date >= boardDate)) {
    picked = {
      rank: current.rank,
      heat: current.heat,
      date: current.date,
      source: current.source,
      source_url: current.source_url,
      board: '',
      board_name: null
    };
  } else if (p) {
    picked = {
      rank: p.listed ? p.rank : null,
      heat: p.listed ? p.heat : null,
      date: boardDate,
      source: meta.source || '猫眼专业版 · 微博',
      source_url: meta.source_url || 'https://weibo.com/u/5585973943',
      board: meta.board || '综艺TOP10',
      board_name: p.board_name || null
    };
  } else if (current) {
    picked = {
      rank: current.rank,
      heat: current.heat,
      date: current.date,
      source: current.source,
      source_url: current.source_url,
      board: '',
      board_name: null
    };
  }

  if (!picked) {
    return {
      status: 'error',
      rank: null,
      heat: null,
      date: null,
      source: '猫眼专业版',
      source_url: 'https://weibo.com/u/5585973943',
      detail: '猫眼综艺榜暂不可用',
      last_listed: null
    };
  }

  let status = picked.rank ? 'ok' : 'unlisted';
  if (picked.date) {
    const age = Math.floor((Date.parse(today) - Date.parse(picked.date)) / 86400000);
    if (age > 2) status = picked.rank ? 'stale' : 'unlisted';
  }

  const known = [];
  if (current && current.rank) {
    known.push({ date: current.date, rank: current.rank, heat: current.heat, source: current.source, source_url: current.source_url });
  }
  if (p && p.listed && p.rank) {
    known.push({ date: boardDate, rank: p.rank, heat: p.heat, source: meta.source || '猫眼专业版 · 微博', source_url: meta.source_url || 'https://weibo.com/u/5585973943' });
  }
  const last = known
    .filter((item) => item.date && item.rank)
    .sort((a, b) => (a.date < b.date ? 1 : -1))[0] || null;

  return {
    status,
    rank: picked.rank || null,
    heat: picked.heat || null,
    date: picked.date,
    board: picked.board,
    board_name: picked.board_name,
    source: picked.source,
    source_url: picked.source_url,
    detail: picked.rank
      ? '猫眼 ' + (picked.date || '') + ' 第 ' + picked.rank + ' 名' + (picked.heat ? ' · 热度 ' + picked.heat : '')
      : '未进猫眼 ' + (picked.date || '') + ' TOP10',
    last_listed: picked.rank ? null : last
  };
}

function main() {
  const hotsearch = readJson('hotsearch.json');
  const douyin = readJson('douyin-hot.json');
  const maoyan = readJson('maoyan-variety.json');
  const siteData = readJson('data.json');

  const weibo = weiboItems(hotsearch);
  const dy = douyinItems(douyin);

  const shows = SHOWS.map((show) => {
    const hot = pickHot(weibo.concat(dy), show);
    const m = buildMaoyan(show, maoyan, siteData);
    let summary;
    if (hot.length) {
      summary = '微博/抖音命中 ' + hot.length + ' 条';
    } else {
      summary = '微博/抖音今日暂无在榜词条';
    }
    return {
      id: show.id,
      name: show.name,
      short: show.short,
      hot,
      maoyan: m,
      summary
    };
  });

  const hotCount = shows.reduce((n, s) => n + s.hot.length, 0);
  const listedCount = shows.filter((s) => s.maoyan.status === 'ok' || s.maoyan.status === 'stale').length;
  let status = 'ok';
  if (!hotCount && !listedCount) status = 'empty';
  else if (!maoyan) status = 'partial';

  const payload = {
    meta: {
      generated_at: nowIso(),
      scope: '声生不息·天涯共此时 / 宇宙闪烁请注意2',
      status,
      weibo_checked_at: hotsearch && hotsearch.meta ? hotsearch.meta.checked_at || null : null,
      douyin_checked_at: douyin && douyin.meta ? douyin.meta.checked_at || null : null,
      maoyan_board_date: maoyan && maoyan.meta ? maoyan.meta.board_date || null : null,
      hot_count: hotCount,
      maoyan_listed_count: listedCount,
      note: '只收两档综艺相关的公开在榜词条与猫眼节目页热度；未命中/未上榜显示「-」，不列全站热搜，不补数。'
    },
    shows
  };

  if (VERBOSE) console.log(JSON.stringify(payload, null, 2));
  if (DRY) return;

  const old = readJson('selected-hotsearch.json');
  const same = old && JSON.stringify(old.shows) === JSON.stringify(shows) &&
    old.meta && old.meta.status === payload.meta.status &&
    old.meta.hot_count === hotCount &&
    old.meta.maoyan_listed_count === listedCount &&
    old.meta.maoyan_board_date === payload.meta.maoyan_board_date &&
    old.meta.note === payload.meta.note;
  if (same) {
    console.log('selected hotsearch unchanged');
    return;
  }

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('selected hotsearch written:', OUT, 'hot=' + hotCount, 'maoyan_listed=' + listedCount);
  for (const show of shows) console.log('  ' + show.id + ': ' + show.summary);
}

main();
