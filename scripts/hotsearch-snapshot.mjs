#!/usr/bin/env node
/**
 * 微博实时热搜榜快照（桌面公开接口）。
 *
 * 主源：https://weibo.com/ajax/statuses/hot_band
 * 备用：https://weibo.com/ajax/side/hotSearch
 *
 * 只需要浏览器 UA + Referer，不登录、不带账号 Cookie、不用访客系统、不绕频控。
 * 每次抓取读取上一份 hotsearch.json，按词条计算名次变化：
 *   rank_delta = 上一份名次 - 当前名次
 * - >= 2 时页面显示 ↑n
 * - 上一份没有该词条时标「新上榜」
 *
 * 输出 hotsearch.json：
 *   meta + items（页面用）+ top（liuyaowen-metrics.mjs 兼容字段）
 *
 * 抓取失败时保留旧文件，不写入空榜；403/429 退避后重试一次，再失败就退出。
 *
 * 用法：
 *   node scripts/hotsearch-snapshot.mjs --dry-run --verbose
 *   node scripts/hotsearch-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'hotsearch.json');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SOURCE = '微博热搜';
const SOURCE_URL = 'https://weibo.com/';
const NOTE = '热度为官方热度值，非阅读量；接口未提供阅读量/讨论量。';
const MAX_ITEMS = 50;
const APIS = [
  {
    url: 'https://weibo.com/ajax/statuses/hot_band',
    pick: (json) => json && json.data && json.data.band_list
  },
  {
    url: 'https://weibo.com/ajax/side/hotSearch',
    pick: (json) => json && json.data && json.data.realtime
  }
];

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...parts) => { if (VERBOSE) console.log(...parts); };

function readPrevious() {
  try {
    const data = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    return data && Array.isArray(data.top) ? data : null;
  } catch (e) {
    return null;
  }
}

function cleanWord(raw) {
  return String(raw || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/^#+|#+$/g, '')
    .trim();
}

function wordUrl(word) {
  return 'https://s.weibo.com/weibo?q=%23' + encodeURIComponent(word) + '%23';
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function buildItems(list, previous) {
  const prevMap = new Map();
  for (const row of (previous && previous.top) || []) {
    if (!row || !row.word || !row.rank) continue;
    prevMap.set(cleanWord(row.word), row);
  }

  const seen = new Set();
  const items = [];
  for (const raw of list) {
    if (!raw || raw.is_ad || !raw.word) continue;
    const word = cleanWord(raw.word);
    const rank = Number(raw.realpos);
    if (!word || !rank || seen.has(word)) continue;
    seen.add(word);

    const prev = prevMap.get(word);
    const prevRank = prev ? Number(prev.rank) : 0;
    const isNew = !prev;
    const delta = prevRank > 0 ? prevRank - rank : null;

    items.push({
      rank,
      word,
      hot: numberOrNull(raw.num),
      label: String(raw.label_name || raw.icon_desc || raw.small_icon_desc || ''),
      category: String(raw.category || ''),
      onboard_time: numberOrNull(raw.onboard_time),
      rank_delta: delta,
      is_new: isNew,
      url: wordUrl(word)
    });
  }

  items.sort((a, b) => a.rank - b.rank);
  // 页面每张卡只展示前 5 条命中词，但数据保留整榜，避免漏掉 20 名之后的词条。
  return items.slice(0, MAX_ITEMS);
}

async function fetchApi(api) {
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetch(api.url, {
        headers: {
          'user-agent': UA,
          referer: 'https://weibo.com/',
          accept: 'application/json, text/plain, */*'
        }
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(2500 * attempt);
      continue;
    }
    log('hotsearch API', api.url, 'HTTP', res.status, 'attempt=' + attempt);
    if (res.status === 403 || res.status === 429) {
      lastError = 'HTTP ' + res.status;
      await sleep(5000 * attempt);
      continue;
    }
    if (!res.ok) {
      lastError = 'HTTP ' + res.status;
      break;
    }
    let json;
    try {
      json = await res.json();
    } catch (e) {
      lastError = 'JSON parse failed';
      await sleep(1500);
      continue;
    }
    if (!json || json.ok !== 1) {
      lastError = 'API ok=' + (json && json.ok);
      continue;
    }
    const list = api.pick(json);
    if (!Array.isArray(list) || !list.length) {
      lastError = 'empty band_list/realtime';
      continue;
    }
    return { list, api: api.url };
  }
  return { error: lastError || 'unknown error', api: api.url };
}

async function main() {
  const checkedAt = nowIso();
  log('start', checkedAt);

  const previous = readPrevious();
  let result = null;
  let lastError = '';
  for (const api of APIS) {
    const r = await fetchApi(api);
    if (r.list) {
      result = r;
      break;
    }
    lastError = r.error;
    log('hotsearch source failed:', api.url, r.error);
  }

  if (!result) {
    console.error('hotsearch fetch failed (' + lastError + '); keep existing hotsearch.json');
    process.exitCode = 1;
    return;
  }

  const items = buildItems(result.list, previous);
  if (!items.length) {
    console.error('hotsearch produced no ranked items; keep existing hotsearch.json');
    process.exitCode = 1;
    return;
  }

  const top = items.map((item) => ({
    rank: item.rank,
    word: item.word,
    hot: item.hot,
    label: item.label
  }));

  const payload = {
    meta: {
      checked_at: checkedAt,
      source: SOURCE,
      source_url: SOURCE_URL,
      api: result.api,
      method: 'desktop_public_ajax',
      status: 'ok',
      total: items.length,
      previous_checked_at: previous && previous.meta ? previous.meta.checked_at || null : null,
      note: NOTE
    },
    items,
    top
  };

  if (VERBOSE) {
    console.log(payload.meta);
    for (const item of items.slice(0, 8)) {
      console.log(`  #${item.rank} ${item.word} hot=${item.hot} label=${item.label || '-'} delta=${item.rank_delta === null ? 'new' : item.rank_delta}`);
    }
  }

  if (DRY) {
    console.log(JSON.stringify({ meta: payload.meta, items: items.slice(0, 20) }, null, 2));
    return;
  }

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('hotsearch snapshot written:', OUT, 'total=' + items.length, 'api=' + result.api);
}

main().catch((e) => {
  console.error('fatal:', (e && e.stack) || e);
  process.exit(1);
});
