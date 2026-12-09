#!/usr/bin/env node
/**
 * 蓝鹰 / 美兰德公开综艺日榜快照。
 *
 * 只请求榜单页自己使用的公开接口，低频、每天一次；不登录、不绕过风控。
 * 用法：
 *   node scripts/blue-eagle-snapshot.mjs --dry-run --verbose
 *   node scripts/blue-eagle-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.cwd(), 'blue-eagle.json');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ENDPOINT = 'http://bigdata.cmmrmedia.com/tops/gettopdataDynamic.php';
const SOURCE_URL = 'http://bigdata.cmmrmedia.com/tops/';
const TARGET = '声生不息';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => { if (VERBOSE) console.log(...a); };

function formatDate(raw) {
  const s = String(raw || '').trim();
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (!m) return s;
  return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
}

async function fetchRanking() {
  const body = new URLSearchParams({
    c1: '1',
    c2: '1',
    diff: 'day',
    top: '20',
    refresh: '0',
    date: '',
    week: '0',
    type: '',
    debug_sql: '0',
    sort_key: 'index'
  });
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'user-agent': UA,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json, text/javascript, */*; q=0.01',
          referer: SOURCE_URL,
          origin: 'http://bigdata.cmmrmedia.com',
          'x-requested-with': 'XMLHttpRequest'
        },
        body
      });
      log('blue-eagle HTTP', res.status, 'attempt=' + attempt);
      if (!res.ok) {
        lastError = 'HTTP ' + res.status;
        await sleep(2500 * attempt);
        continue;
      }
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (e) {
        lastError = 'JSON parse failed: ' + text.slice(0, 120);
        await sleep(2500 * attempt);
        continue;
      }
      if (!json || !Array.isArray(json.data)) {
        lastError = 'unexpected payload';
        await sleep(2500 * attempt);
        continue;
      }
      return { json, http: res.status };
    } catch (e) {
      lastError = 'network ' + e.message;
      await sleep(2500 * attempt);
    }
  }
  throw new Error(lastError || 'blue-eagle fetch failed');
}

function buildSnapshot(json, http) {
  const date = formatDate(json.realdate || json.sysdate);
  const list = json.data.map((item, i) => ({
    rank: i + 1,
    title: String(item.title || ''),
    index: item.index === null || item.index === undefined ? null : Number(item.index),
    pubs: String(item.pubs || '')
  }));
  const hit = list.find((item) => item.title.indexOf(TARGET) !== -1);
  const program = hit ? {
    title: hit.title,
    index: hit.index,
    rank: hit.rank,
    pubs: hit.pubs,
    listed: true
  } : {
    title: '声生不息',
    index: null,
    rank: null,
    pubs: '',
    listed: false
  };
  return {
    meta: {
      updated_at: new Date().toISOString(),
      date,
      source: '蓝鹰·美兰德（公开综艺日榜）',
      source_url: SOURCE_URL,
      http,
      status: 'ok',
      total: list.length
    },
    date,
    program,
    list
  };
}

function contentKey(s) {
  const p = s && s.program || {};
  return [s && s.date, p.title, p.index, p.rank, p.listed, s && s.list && s.list.length].join('|');
}

async function main() {
  const { json, http } = await fetchRanking();
  const next = buildSnapshot(json, http);
  log('date=' + next.date, 'total=' + next.list.length, 'program=' +
    (next.program.listed ? next.program.title + ' ' + next.program.index + ' 第 ' + next.program.rank : '未上榜'));

  if (DRY) {
    console.log(JSON.stringify(next, null, 2));
    return;
  }

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  if (old && contentKey(old) === contentKey(next)) {
    console.log('blue-eagle snapshot unchanged');
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify(next, null, 2) + '\n');
  console.log('blue-eagle snapshot written:', OUT, 'date=' + next.date);
}

main().catch((e) => {
  console.error('fatal:', e && e.stack || e);
  process.exit(1);
});
