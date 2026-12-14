#!/usr/bin/env node
/**
 * 汇总外部公开数据源，生成 third-party.json。
 *
 * 目前接入：
 *   1. 云合数据 综艺霸屏榜（daily-record.json 最新一组记录）
 *   2. 灯塔专业版 正片播放市占（daily-record.json 最新一组记录）
 *   3. 猫眼专业版 综艺网播热度（maoyan-heat.json，每 30 分钟更新）
 *   4. 抖音热榜 5 个分类榜（douyin-hot.json，每 30 分钟更新；只在节目上榜时输出）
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

/* 管理页手动补录（Supabase site_config.manual_record）里的云合 / 灯塔排名优先于自动值；
   只取最新一天的有效值。读取失败不影响自动数据。 */
async function readCloudManual() {
  try {
    const cfg = fs.readFileSync(path.resolve(ROOT, 'supabase-config.js'), 'utf8');
    const url = ((cfg.match(/SUPABASE_URL\s*=\s*'([^']+)'/) || [])[1] || '').replace(/\/+$/, '');
    const key = (cfg.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/) || [])[1] || '';
    if (!url || !key) return null;
    const res = await fetch(url + '/rest/v1/site_config?select=value&key=eq.manual_record', {
      headers: { apikey: key, Authorization: 'Bearer ' + key, accept: 'application/json' }
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows[0] && rows[0].value ? rows[0].value : null;
  } catch (e) {
    log('cloud manual failed', e.message);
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

function rankOf(value) {
  const s = String(value === null || value === undefined ? '' : value).trim();
  return /^\d+$/.test(s) ? Number(s) : null;
}

function buildRows(cloudManual) {
  const rows = { ys2: [], ssbx: [] };
  const checked = [];

  // 云合 / 灯塔：没有公开接口，取 daily-record.json 里手动合并后的最新有效值
  const daily = readJson('daily-record.json');
  const ssbxRows = daily && daily.programs && daily.programs.ssbx && Array.isArray(daily.programs.ssbx.rows)
    ? daily.programs.ssbx.rows
    : [];
  const latestValue = (field) => {
    for (let i = ssbxRows.length - 1; i >= 0; i -= 1) {
      const values = ssbxRows[i].values || {};
      if (values[field] !== null && values[field] !== undefined && values[field] !== '') {
        return { raw: values[field], date: dateOf(ssbxRows[i].date) };
      }
    }
    return null;
  };
  [
    { key: 'yunhe', source: '云合数据', board: '综艺霸屏榜', field: 'yunhe_rank', url: 'https://www.enlightent.cn/' },
    { key: 'dengta', source: '灯塔专业版', board: '正片播放市占', field: 'dengta_rank', url: 'https://www.dengta.com/' }
  ].forEach((item) => {
    const hit = latestValue(item.field);
    const rank = hit ? rankOf(hit.raw) : null;
    if (!hit) return;
    rows.ssbx.push({
      key: item.key,
      source: item.source,
      board: item.board,
      status: rank ? 'ok' : 'not_ranked',
      rank,
      value: '',
      date: hit.date,
      url: item.url
    });
  });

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
  /* 手动补录：管理页上传的云合 / 灯塔排名优先于自动值（自动值日期更新时不覆盖）。 */
  const manualPrograms = cloudManual && cloudManual.programs ? cloudManual.programs : {};
  [
    { key: 'yunhe', source: '云合数据', board: '综艺霸屏榜', field: 'yunhe_rank', url: 'https://www.enlightent.cn/' },
    { key: 'dengta', source: '灯塔专业版', board: '正片播放市占', field: 'dengta_rank', url: 'https://www.dengta.com/' }
  ].forEach((spec) => {
    PROGRAMS.forEach((program) => {
      const entries = manualPrograms[program.key] || {};
      let best = null;
      for (const [day, values] of Object.entries(entries)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !values || typeof values !== 'object') continue;
        const raw = values[spec.field];
        if (raw === null || raw === undefined || raw === '') continue;
        if (!best || day > best.date) best = { raw, date: day };
      }
      if (!best) return;
      const existing = rows[program.key].find((row) => row.key === spec.key);
      if (existing && String(existing.date || '') > best.date) return;
      const rank = rankOf(best.raw);
      const row = {
        key: spec.key,
        source: spec.source,
        board: spec.board,
        status: rank ? 'ok' : 'not_ranked',
        rank,
        value: '',
        date: best.date,
        url: spec.url
      };
      const index = existing ? rows[program.key].indexOf(existing) : -1;
      if (index >= 0) rows[program.key][index] = row;
      else rows[program.key].push(row);
    });
  });
  const order = { yunhe: 0, maoyan: 1, dengta: 2 };
  rows.ssbx.sort((a, b) => (order[a.key] ?? 9) - (order[b.key] ?? 9));
  rows.ys2.sort((a, b) => (order[a.key] ?? 9) - (order[b.key] ?? 9));
  return {
    updatedAt: new Date().toISOString(),
    checkedAt: stamps.length ? stamps[stamps.length - 1] : '',
    programs: rows
  };
}

async function main() {
  const manual = await readCloudManual();
  const payload = buildRows(manual);
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  log('wrote', OUT, JSON.stringify(payload.programs).slice(0, 200));
}
main().catch((e) => {
  console.error('third-party failed:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
