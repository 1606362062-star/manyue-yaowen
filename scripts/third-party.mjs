#!/usr/bin/env node
/**
 * 汇总外部公开数据源，生成 third-party.json。
 *
 * 目前接入：
 *   1. 蓝鹰 · 美兰德 综艺日榜（blue-eagle.json，每日 11:00 左右更新）
 *   2. 猫眼专业版 综艺网播热度（maoyan-heat.json，每 30 分钟更新）
 *   3. 抖音热榜 5 个分类榜（douyin-hot.json，每 30 分钟更新；只在节目上榜时输出）
 *
 * 两台节目各自输出一个 items 数组；前端只按 items 渲染，
 * 没上榜的写明「未上榜」并带数据日期，不估算、不补数。
 *
 * 用法：
 *   node scripts/third-party.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'third-party.json');
const VERBOSE = new Set(process.argv.slice(2)).has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[third-party]', ...p); };

const PROGRAMS = [
  { key: 'ys2', name: '宇宙闪烁请注意2' },
  { key: 'ssbx', name: '声生不息·天涯共此时' }
];

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(ROOT, name), 'utf8'));
  } catch (e) {
    log('skip', name, e.message);
    return null;
  }
}

function dateOf(value) {
  const s = String(value || '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
}

function heatText(hot) {
  const n = Number(hot);
  if (!isFinite(n) || n <= 0) return '';
  return n >= 10000 ? (Math.round(n / 1000) / 10) + '万' : String(n);
}

function buildRows() {
  const rows = { ys2: [], ssbx: [] };
  const checked = [];

  const lanying = readJson('blue-eagle.json');
  if (lanying && lanying.meta && lanying.meta.status === 'ok') {
    const date = dateOf(lanying.date || lanying.meta.date);
    const hit = lanying.program && lanying.program.listed ? lanying.program : null;
    rows.ssbx.push({
      key: 'lanying',
      source: '蓝鹰 · 美兰德',
      board: '综艺日榜',
      status: hit ? 'ok' : 'not_ranked',
      rank: hit && hit.rank ? hit.rank : null,
      value: hit && typeof hit.index === 'number' ? String(hit.index) : '',
      date,
      url: lanying.meta.source_url || 'http://bigdata.cmmrmedia.com/tops/'
    });
    checked.push(lanying.meta.checked_at || '');
  }

  const maoyan = readJson('maoyan-heat.json');
  if (maoyan && maoyan.meta && maoyan.meta.status === 'ok' && Array.isArray(maoyan.list) && maoyan.list.length) {
    const date = dateOf(maoyan.meta.date);
    PROGRAMS.forEach((program) => {
      const info = maoyan.programs && maoyan.programs[program.key];
      const listed = !!(info && info.listed);
      rows[program.key].push({
        key: 'maoyan',
        source: maoyan.meta.source || '猫眼专业版',
        board: maoyan.meta.board || '综艺网播热度',
        status: listed ? 'ok' : 'not_ranked',
        rank: listed ? info.rank : null,
        value: listed && typeof info.heat === 'number' ? String(info.heat) : '',
        date,
        time: maoyan.meta.update_time || '',
        url: maoyan.meta.source_url || 'https://piaofang.maoyan.com/dashboard/web-heat'
      });
    });
    checked.push(maoyan.meta.checked_at || '');
  }

  // 抖音热榜：只在节目真的上榜时输出一条，避免堆「未上榜」。
  const douyin = readJson('douyin-hot.json');
  if (douyin && Array.isArray(douyin.matches) && douyin.matches.length) {
    PROGRAMS.forEach((program) => {
      const hit = douyin.matches
        .filter((m) => m && m.keyword === program.key)
        .sort((a, b) => (a.rank || 999) - (b.rank || 999))[0];
      if (!hit) return;
      rows[program.key].push({
        key: 'douyin',
        source: '抖音热榜',
        board: hit.board || '热点榜',
        status: 'ok',
        rank: hit.rank || null,
        value: heatText(hit.hot),
        date: dateOf(douyin.meta && douyin.meta.checked_at),
        time: douyin.meta && douyin.meta.active_time ? String(douyin.meta.active_time).slice(11, 16) : '',
        url: (douyin.meta && douyin.meta.source_url) || 'https://www.douyin.com/hot'
      });
      checked.push(douyin.meta && douyin.meta.checked_at || '');
    });
  }

  const stamps = checked.filter(Boolean).sort();
  return {
    updatedAt: new Date().toISOString(),
    checkedAt: stamps.length ? stamps[stamps.length - 1] : '',
    programs: rows
  };
}

const payload = buildRows();
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
log('wrote', OUT, JSON.stringify(payload.programs).slice(0, 200));
