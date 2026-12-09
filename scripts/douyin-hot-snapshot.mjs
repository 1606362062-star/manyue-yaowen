#!/usr/bin/env node
/**
 * 抖音热搜总榜快照（公开 web 接口，免登录）。
 *
 * 接口：https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/
 * 只记录名次、词条与官方热度值；不抓视频、不登录、不签名。
 *
 * 用法：
 *   node scripts/douyin-hot-snapshot.mjs --dry-run --verbose
 *   node scripts/douyin-hot-snapshot.mjs
 *
 * 输出 douyin-hot.json；失败保留旧文件。
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const OUT = path.resolve(process.cwd(), 'douyin-hot.json');
const API = 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/';
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const SOURCE = '抖音热搜总榜';
const SOURCE_URL = 'https://www.douyin.com/hot';

const KEYWORDS = [
  { id: 'liuyaowen', name: '刘耀文', words: ['刘耀文'] },
  { id: 'ssbx', name: '声生不息', words: ['声生不息'] },
  { id: 'tnt', name: '时代少年团', words: ['时代少年团'] }
];

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...p) => { if (VERBOSE) console.log(...p); };

async function fetchBoard() {
  let lastStatus = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetch(API, {
        headers: { 'user-agent': UA, referer: 'https://www.douyin.com/' }
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(1800 * attempt);
      continue;
    }
    lastStatus = res.status;
    log('douyin hot API HTTP', res.status, 'attempt=' + attempt);
    if (res.status === 200) {
      let json;
      try { json = await res.json(); } catch (e) { lastError = 'JSON parse failed'; await sleep(1200); continue; }
      const words = Array.isArray(json && json.word_list) ? json.word_list : [];
      if (!words.length) { lastError = 'empty word_list'; break; }
      const list = words.map((w, i) => ({
        rank: i + 1,
        word: String(w.word || '').trim(),
        hot: Number(w.hot_value || 0),
        label: Number(w.label || 0)
      })).filter((w) => w.word && w.rank);
      return { status: 'ok', http: res.status, activeTime: String(json.active_time || ''), list };
    }
    if (res.status === 429 || res.status === 403) {
      lastError = 'HTTP ' + res.status;
      await sleep(2200 * attempt);
      continue;
    }
    lastError = 'HTTP ' + res.status;
    break;
  }
  return { status: 'error', http: lastStatus, error: lastError || 'unknown error', activeTime: '', list: [] };
}

function buildMatches(list, top) {
  const byWord = new Map((top || []).map((row) => [row.word, row]));
  const out = [];
  for (const kw of KEYWORDS) {
    for (const row of list) {
      if (kw.words.some((w) => row.word.includes(w))) {
        const topRow = byWord.get(row.word);
        out.push({
          keyword: kw.id,
          keyword_name: kw.name,
          word: row.word,
          rank: row.rank,
          hot: row.hot,
          rank_delta: topRow ? topRow.rank_delta : null,
          is_new: topRow ? topRow.is_new : false
        });
      }
    }
  }
  return out;
}

async function main() {
  log('start', nowIso());
  const result = await fetchBoard();

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  const prevMap = new Map();
  for (const row of (old && old.top) || []) {
    if (row && row.word && row.rank) prevMap.set(String(row.word), Number(row.rank));
  }

  const top = result.list.slice(0, 50).map((row) => {
    const prevRank = prevMap.get(row.word) || 0;
    return {
      ...row,
      rank_delta: prevRank > 0 ? prevRank - row.rank : null,
      is_new: prevRank === 0
    };
  });
  const matches = buildMatches(result.list, top);
  const meta = {
    checked_at: nowIso(),
    source: SOURCE,
    source_url: SOURCE_URL,
    method: 'public_web_api',
    status: result.status,
    http: result.http,
    active_time: result.activeTime,
    total: result.list.length,
    matched: matches.length,
    previous_checked_at: old && old.meta ? old.meta.checked_at || null : null,
    note: '名次变化按上一次公开快照计算；供页面按需使用，未命中不补数。'
  };
  if (result.status !== 'ok') meta.error = result.error;

  if (VERBOSE) {
    console.log(meta);
    for (const m of matches) console.log(`  match #${m.rank} ${m.word} hot=${m.hot} kw=${m.keyword} delta=${m.rank_delta === null ? 'new' : m.rank_delta}`);
  }

  if (DRY) {
    console.log(JSON.stringify({ meta, matches, top: top.slice(0, 5) }, null, 2));
    if (result.status !== 'ok') process.exitCode = 1;
    return;
  }
  if (result.status !== 'ok') {
    console.error('douyin hot fetch failed (' + (result.error || 'unknown') + '); keep existing douyin-hot.json');
    process.exitCode = 1;
    return;
  }

  const baseOf = (rows) => (rows || []).map((row) => ({ rank: row.rank, word: row.word, hot: row.hot, label: row.label }));
  const moveOf = (rows) => (rows || []).map((row) => ({ rank: row.rank, rank_delta: row.rank_delta === undefined ? null : row.rank_delta, is_new: !!row.is_new }));
  if (old &&
      JSON.stringify(baseOf(old.top)) === JSON.stringify(baseOf(top)) &&
      JSON.stringify(moveOf(old.top)) === JSON.stringify(moveOf(top))) {
    console.log('douyin hot snapshot unchanged');
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify({ meta, matches, top }, null, 2) + '\n');
  console.log('douyin hot snapshot written:', OUT, 'total=' + meta.total + ' matched=' + meta.matched);
}

main().catch((e) => {
  console.error('fatal:', e && e.stack || e);
  process.exit(1);
});
