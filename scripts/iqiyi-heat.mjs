#!/usr/bin/env node
/**
 * 爱奇艺站内热度轻量采样（只读节目页公开值，不登录、不带账号信息）。
 *
 * 与 iqiyi-metrics.mjs 共用同一个 iqiyi-metrics.json：
 *   - 只追加 heatHistory，不改弹幕/评论/分集；
 *   - 每个 10 分钟窗口只在前半段采一次，时间戳即实际采样时间；
 *   - 抓取失败不写入，保留上一次真实值，不估算、不补数。
 *
 * 用法：
 *   node scripts/iqiyi-heat.mjs --dry-run --verbose
 *   node scripts/iqiyi-heat.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ALBUM_URL = 'https://www.iqiyi.com/a_1qa82m2hda9.html';
const OUT = path.resolve(process.cwd(), 'iqiyi-metrics.json');
/* 每个 10 分钟窗口只在前半段采一次：时间戳写实际采样时间，调度晚了也不漂移。 */
const WINDOW_MS = 10 * 60 * 1000;
const WINDOW_OPEN_MS = 5 * 60 * 1000;
const HEAT_FULL_MS = 7 * 24 * 60 * 60 * 1000;
const HEAT_FINE_MS = 90 * 24 * 60 * 60 * 1000;
const HEAT_KEEP_MS = 3 * 365 * 24 * 60 * 60 * 1000;
const HEAT_MAX_POINTS = 6000;

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;
const nowIso = () => new Date().toISOString();
/* 管理页「立即执行」强制重采时由 collect-now.yml 注入。 */
const FORCE_SAMPLE = process.env.MANYUE_FORCE_SAMPLE === '1';
const windowIndex = (t) => Math.floor(t / WINDOW_MS);
const inSampleWindow = (t = Date.now()) => FORCE_SAMPLE || (t % WINDOW_MS) < WINDOW_OPEN_MS;
const log = (...parts) => { if (VERBOSE) console.log(...parts); };

function readFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (parsed && parsed.items && parsed.items.ys2) return parsed;
  } catch (e) {}
  return { items: { ys2: { heatHistory: [] } } };
}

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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(ALBUM_URL, {
      headers: { 'user-agent': UA, referer: 'https://www.iqiyi.com/', accept: 'text/html' },
      signal: controller.signal
    });
    if (!res.ok) throw new Error('heat HTTP ' + res.status);
    const value = parseHeat(await res.text());
    if (value === null) throw new Error('heat not found');
    return value;
  } finally {
    clearTimeout(timer);
  }
}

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

async function main() {
  const file = readFile();
  const ys2 = file.items.ys2;
  const history = trimHeat(Array.isArray(ys2.heatHistory) ? ys2.heatHistory : []);
  const last = history.length ? history[history.length - 1] : null;

  const sameWindow = !FORCE_SAMPLE && last && windowIndex(Date.parse(last.t)) === windowIndex(Date.now());
  if (!inSampleWindow() || sameWindow) {
    console.log('heat: skip, ' + (sameWindow ? 'this window already sampled' : 'outside the first half of the window'));
    ys2.heatHistory = history;
    return;
  }

  let value;
  try {
    value = await fetchHeat();
  } catch (e) {
    console.error('heat: failed, keep old value:', e.message);
    process.exitCode = 1;
    return;
  }

  const sample = { t: nowIso(), v: value };
  const next = trimHeat(history.concat([sample]));
  ys2.heatHistory = next;
  ys2.heat = value;
  ys2.heatCapturedAt = sample.t;
  file.updatedAt = sample.t;

  console.log('heat: ' + value + ' at ' + sample.t + ', points=' + next.length);

  if (DRY) return;
  const tmp = OUT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n');
  fs.renameSync(tmp, OUT);
}

main().catch((e) => {
  console.error('iqiyi-heat failed:', e.message);
  process.exitCode = 1;
});
