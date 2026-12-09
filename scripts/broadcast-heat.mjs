#!/usr/bin/env node
/**
 * 宇闪正片开播热度表：只在正片播出窗口内每 10 分钟采一次站内热度，
 * 写入 ys2-broadcast-heat.json 供任务页表格使用。窗口外直接跳过。
 */
import fs from 'node:fs';
import path from 'node:path';
import { activeBroadcast } from './lib/broadcast-window.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ALBUM_URL = 'https://www.iqiyi.com/a_1qa82m2hda9.html';
const OUT = path.resolve(process.cwd(), 'ys2-broadcast-heat.json');
const MIN_GAP_MS = 9 * 60 * 1000;
const MAX_POINTS = 200;
const MAX_BROADCASTS = 20;

function readLog() {
  try {
    const data = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (data && Array.isArray(data.broadcasts)) return data;
  } catch (e) {}
  return { updatedAt: null, broadcasts: [] };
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
      signal: controller.signal,
      headers: { 'user-agent': UA, referer: 'https://www.iqiyi.com/', 'accept-language': 'zh-CN,zh;q=0.9' }
    });
    if (!res.ok) throw new Error('heat HTTP ' + res.status);
    const value = parseHeat(await res.text());
    if (value === null) throw new Error('heat not found');
    return value;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const win = activeBroadcast();
  if (!win) {
    console.log('outside broadcast window; skip');
    return;
  }
  const log = readLog();
  let entry = log.broadcasts.find((item) => item && item.id === win.id);
  if (!entry) {
    entry = {
      id: win.id,
      label: win.label,
      date: win.date,
      start: new Date(win.start).toISOString(),
      end: new Date(win.end).toISOString(),
      points: []
    };
    log.broadcasts.push(entry);
  }
  const last = entry.points.length ? entry.points[entry.points.length - 1] : null;
  if (last && Date.now() - Date.parse(last.t) < MIN_GAP_MS) {
    console.log('recent sample; skip');
    return;
  }
  const value = await fetchHeat();
  const now = new Date().toISOString();
  entry.points.push({ t: now, v: value });
  if (entry.points.length > MAX_POINTS) entry.points = entry.points.slice(-MAX_POINTS);
  log.broadcasts = log.broadcasts.slice(-MAX_BROADCASTS);
  log.updatedAt = now;
  fs.writeFileSync(OUT, JSON.stringify(log, null, 1) + '\n');
  console.log('saved heat', value, 'for', win.id);
}

main().catch((e) => {
  console.error('broadcast heat failed:', e.message);
  process.exitCode = 0;
});
