#!/usr/bin/env node
/**
 * 抖音热榜快照（公开 H5 接口，免登录、免签名）。
 *
 * 接口：https://so-landing.douyin.com/aweme/v1/hot/search/list/
 * 一次抓 5 个榜：热点榜 / 娱乐榜 / 社会榜 / 种草榜 / 挑战榜，
 * 每个榜记录名次、词条与官方热度值；不抓视频、不登录。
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
const API = 'https://so-landing.douyin.com/aweme/v1/hot/search/list/?aid=581610&detail_list=1&board_type={type}&board_sub_type={sub}&need_board_tab=true&need_covid_tab=false&version_code=32.3.0';
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const SOURCE = '抖音热榜';
const SOURCE_URL = 'https://www.douyin.com/hot';

// board_type / board_sub_type 取自页面自带的 board_tabs 元数据。
const BOARDS = [
  { key: 'hot', name: '热点榜', type: 0, sub: '' },
  { key: 'ent', name: '娱乐榜', type: 2, sub: '2' },
  { key: 'society', name: '社会榜', type: 2, sub: '4' },
  { key: 'seeding', name: '种草榜', type: 2, sub: 'seeding' },
  { key: 'challenge', name: '挑战榜', type: 2, sub: 'hotspot_challenge' }
];

const KEYWORDS = [
  { id: 'liuyaowen', name: '刘耀文', words: ['刘耀文', '耀文'] },
  { id: 'ssbx', name: '声生不息', words: ['声生不息'] },
  { id: 'ys2', name: '宇宙闪烁', words: ['宇宙闪烁'] },
  { id: 'tnt', name: '时代少年团', words: ['时代少年团'] }
];

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...p) => { if (VERBOSE) console.log(...p); };

async function fetchBoard(board) {
  const url = API.replace('{type}', board.type).replace('{sub}', encodeURIComponent(board.sub));
  let lastStatus = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: { 'user-agent': UA, referer: 'https://so-landing.douyin.com/' }
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(1200 * attempt);
      continue;
    }
    lastStatus = res.status;
    if (res.status === 200) {
      let json;
      try { json = await res.json(); } catch (e) { lastError = 'JSON parse failed'; await sleep(800); continue; }
      const data = json && json.data;
      const words = Array.isArray(data && data.word_list) ? data.word_list : [];
      if (!words.length) { lastError = 'empty word_list'; break; }
      const list = words.map((w) => ({
        rank: Number(w.position) || 0,
        word: String(w.word || '').trim(),
        hot: Number(w.hot_value || 0),
        label: Number(w.label || 0)
      })).filter((w) => w.word && w.rank > 0);
      return { status: 'ok', http: res.status, activeTime: String(data.active_time || ''), list };
    }
    if (res.status === 429 || res.status === 403 || res.status >= 500) {
      lastError = 'HTTP ' + res.status;
      await sleep(1600 * attempt);
      continue;
    }
    lastError = 'HTTP ' + res.status;
    break;
  }
  return { status: 'error', http: lastStatus, error: lastError || 'unknown error', activeTime: '', list: [] };
}

function matchRows(list, boardName) {
  const out = [];
  for (const kw of KEYWORDS) {
    for (const row of list) {
      if (kw.words.some((w) => row.word.includes(w))) {
        out.push({
          keyword: kw.id,
          keyword_name: kw.name,
          board: boardName,
          word: row.word,
          rank: row.rank,
          hot: row.hot
        });
      }
    }
  }
  return out;
}

function withMove(rows, prevMap) {
  return rows.map((row) => {
    const prevRank = prevMap.get(row.word) || 0;
    return { ...row, rank_delta: prevRank > 0 ? prevRank - row.rank : null, is_new: prevRank === 0 };
  });
}

async function main() {
  log('start', nowIso());
  const results = [];
  for (const board of BOARDS) {
    const res = await fetchBoard(board);
    log('board', board.name, res.status, res.list.length, res.activeTime);
    results.push({ board, res });
    await sleep(700);
  }

  const hot = results.find((r) => r.board.key === 'hot');
  if (!hot || hot.res.status !== 'ok') {
    console.error('douyin hot board fetch failed; keep existing douyin-hot.json');
    if (DRY) process.exitCode = 1;
    return;
  }

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}

  const prevFor = (key) => {
    const map = new Map();
    const oldBoards = old && Array.isArray(old.boards) ? old.boards : [];
    const src = oldBoards.find((b) => b && b.key === key);
    const rows = (src && Array.isArray(src.list) ? src.list : (key === 'hot' && old && Array.isArray(old.top) ? old.top : []));
    for (const row of rows) if (row && row.word && row.rank) map.set(String(row.word), Number(row.rank));
    return map;
  };

  const boards = results.map(({ board, res }) => {
    const list = withMove(res.list.slice(0, 50), prevFor(board.key));
    return {
      key: board.key,
      name: board.name,
      board_type: board.type,
      board_sub_type: board.sub,
      status: res.status,
      active_time: res.activeTime,
      list,
      matches: matchRows(list, board.name)
    };
  });

  const matches = boards.flatMap((b) => b.matches);
  const hotBoard = boards.find((b) => b.key === 'hot');
  const top = hotBoard ? hotBoard.list : [];
  const okBoards = boards.filter((b) => b.status === 'ok');
  const activeTimes = okBoards.map((b) => b.active_time).filter(Boolean).sort();
  const meta = {
    checked_at: nowIso(),
    source: SOURCE,
    source_url: SOURCE_URL,
    method: 'public_landing_api',
    status: okBoards.length === boards.length ? 'ok' : 'partial',
    board: '热点榜',
    boards: boards.map((b) => ({ key: b.key, name: b.name, status: b.status, total: b.list.length, active_time: b.active_time })),
    active_time: activeTimes.length ? activeTimes[activeTimes.length - 1] : '',
    total: hotBoard ? hotBoard.list.length : 0,
    matched: matches.length,
    previous_checked_at: old && old.meta ? old.meta.checked_at || null : null,
    note: '名次变化按上一次公开快照计算；供页面按需使用，未命中不补数。'
  };

  if (VERBOSE) {
    console.log(meta);
    for (const m of matches) console.log(`  match [${m.board}] #${m.rank} ${m.word} hot=${m.hot} kw=${m.keyword}`);
  }

  if (DRY) {
    console.log(JSON.stringify({ meta, matches, boards: boards.map((b) => ({ key: b.key, name: b.name, total: b.list.length, sample: b.list.slice(0, 3) })) }, null, 2));
    return;
  }

  const baseOf = (rows) => (rows || []).map((row) => ({ rank: row.rank, word: row.word, hot: row.hot }));
  const oldBoards = old && Array.isArray(old.boards) ? old.boards : [];
  const unchanged = old && oldBoards.length === boards.length && boards.every((b) => {
    const prev = oldBoards.find((x) => x && x.key === b.key);
    return prev && JSON.stringify(baseOf(prev.list)) === JSON.stringify(baseOf(b.list));
  });
  if (unchanged) {
    console.log('douyin hot snapshot unchanged');
    return;
  }

  fs.writeFileSync(OUT, JSON.stringify({ meta, matches, boards, top }, null, 2) + '\n');
  console.log('douyin hot snapshot written:', OUT, 'boards=' + okBoards.length + ' total=' + meta.total + ' matched=' + meta.matched);
}

main().catch((e) => {
  console.error('fatal:', e && e.stack || e);
  process.exit(1);
});
