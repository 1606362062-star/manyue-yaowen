#!/usr/bin/env node
/**
 * 猫眼专业版「营销事件」快照。
 *
 * 来源：两档综艺的公开营销事件页
 *   声生不息·天涯共此时  https://piaofang.maoyan.com/i/tv/1607387/event?barTheme=401D1D
 *   宇宙闪烁请注意2      https://piaofang.maoyan.com/i/tv/1800553/event?barTheme=1D2840
 *
 * 页面按日期倒序列出营销话题，标题含「刘耀文」的话题最多。这里用无头 Chrome
 * 打开公开页面，随页面滚动捕获同源接口 /i/api/movie/getEventList 的返回
 * （页面自身已完成签名/风控），只取标题含「刘耀文」的事件，按页面顺序全部保留。
 *
 * 不登录、不绕风控；某档抓不到就保留该档旧数据，绝不补数。
 *
 * 用法：
 *   node scripts/maoyan-events.mjs --dry-run --verbose
 *   node scripts/maoyan-events.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'maoyan-events.json');
const KEYWORD = '刘耀文';
const HIDE_NAMES = ['宋亚轩', '丁程鑫', '马嘉祺', '张真源', '贺峻霖', '严浩翔'];
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const SHOWS = [
  {
    id: 'shengsheng',
    name: '声生不息 · 天涯共此时',
    movieId: '1607387',
    url: 'https://piaofang.maoyan.com/i/tv/1607387/event?barTheme=401D1D'
  },
  {
    id: 'yushan2',
    name: '宇宙闪烁请注意2',
    movieId: '1800553',
    url: 'https://piaofang.maoyan.com/i/tv/1800553/event?barTheme=1D2840'
  }
];

const log = (...p) => { if (VERBOSE) console.log(...p); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return '';
}

function readJson(name) {
  try { return JSON.parse(fs.readFileSync(path.resolve(ROOT, name), 'utf8')); } catch { return null; }
}

/* ---------------- CDP ---------------- */

async function launchChrome(profileDir) {
  const bin = findChrome();
  if (!bin) throw new Error('Chrome/Chromium not found; set CHROME_PATH');
  const port = 9500 + Math.floor(Math.random() * 400);
  const child = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--lang=zh-CN',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: 'ignore', detached: false });

  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error('Chrome exited with code ' + child.exitCode);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return { child, port };
    } catch {}
    await sleep(300);
  }
  try { child.kill('SIGKILL'); } catch {}
  throw new Error('Chrome DevTools endpoint not ready');
}

function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP websocket error')), { once: true });
  });
  function cmd(method, params = {}) {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res) => pending.set(id, res));
  }
  return { ws, ready, cmd };
}

async function evaluate(cmd, expression) {
  const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r && r.result && r.result.result ? r.result.result.value : undefined;
}

/* ---------------- 采集 ---------------- */

function parseEventPages(pages) {
  const items = [];
  for (const page of pages) {
    const eventModel = page && page.data && Array.isArray(page.data.eventModel) ? page.data.eventModel : [];
    for (const day of eventModel) {
      const date = String(day.showDate || '').replace(/\./g, '-');
      const groups = Array.isArray(day.eventDataList) ? day.eventDataList : [];
      for (const group of groups) {
        const models = Array.isArray(group.eventDataModelList) ? group.eventDataModelList : [];
        for (const it of models) {
          const title = String(it.title || '').trim();
          if (!title) continue;
          items.push({
            date,
            releaseDay: Number(day.releaseDay),
            title,
            platform: String(it.secondTagName || '').trim(),
            note: Array.isArray(it.topicList) ? it.topicList.map((s) => String(s).trim()).filter(Boolean).join('；') : '',
            url: String(it.landingUrl || '').trim(),
            start: Number(it.startTime) || 0
          });
        }
      }
    }
  }
  return items;
}

async function fetchEvents(show) {
  const stamp = `${process.pid}-${Date.now()}`;
  const profileDir = path.join(os.tmpdir(), `maoyan-events-profile-${show.id}-${stamp}`);
  fs.mkdirSync(profileDir, { recursive: true });

  let chrome = null;
  let ws = null;
  try {
    chrome = await launchChrome(profileDir);
    log('chrome ready on port', chrome.port);

    const target = await (await fetch(`http://127.0.0.1:${chrome.port}/json/new?url=about:blank`, { method: 'PUT' })).json();
    const conn = cdpConnect(target.webSocketDebuggerUrl);
    ws = conn.ws;
    await conn.ready;
    const { cmd } = conn;

    const pages = [];
    const seenIds = new Set();
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.method !== 'Network.responseReceived') return;
      const res = m.params.response;
      if (!/\/i\/api\/movie\/getEventList/.test(res.url || '')) return;
      if (seenIds.has(m.params.requestId)) return;
      seenIds.add(m.params.requestId);
      pages.push({ requestId: m.params.requestId, url: res.url, status: res.status });
    });

    await cmd('Page.enable');
    await cmd('Runtime.enable');
    await cmd('Network.enable');
    await cmd('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 1200, deviceScaleFactor: 2, mobile: true
    });
    await cmd('Page.navigate', { url: show.url });

    // 等首屏事件接口返回。
    for (let i = 0; i < 100 && !pages.length; i += 1) await sleep(300);
    if (!pages.length) throw new Error('event list API not observed (page may have hit risk control)');
    log('first event page', pages[0].status, pages[0].url);

    // 向下滚动触发分页；页面滚到底后会自然停止。
    let idle = 0;
    let lastCount = pages.length;
    for (let i = 0; i < 14; i += 1) {
      await evaluate(cmd, `(function(){
        var nodes = document.querySelectorAll('*');
        for (var i = 0; i < nodes.length; i += 1) {
          var el = nodes[i];
          if (!el.children.length && /展示更多/.test(el.textContent || '')) { try { el.click(); } catch (e) {} }
        }
        window.scrollTo(0, document.body.scrollHeight);
      })()`);
      await sleep(2200);
      const count = pages.length;
      log('scroll', i + 1, 'pages', count);
      if (count === lastCount) {
        idle += 1;
        if (idle >= 3) break;
      } else {
        idle = 0;
        lastCount = count;
      }
    }

    const ordered = pages.slice().sort((a, b) => {
      const pa = Number((new URL(a.url).searchParams.get('pageName') || '0'));
      const pb = Number((new URL(b.url).searchParams.get('pageName') || '0'));
      return pa - pb;
    });

    const bodies = [];
    for (const page of ordered) {
      if (page.status !== 200) { log('skip page status', page.status, page.url); continue; }
      const r = await cmd('Network.getResponseBody', { requestId: page.requestId });
      const body = r && r.result ? r.result.body : '';
      if (!body) { log('empty body', page.url); continue; }
      try {
        const json = JSON.parse(body);
        if (json && json.yodaCode) { log('risk response', json.yodaCode, json.msg); continue; }
        bodies.push(json);
      } catch {
        log('json parse failed', page.url);
      }
    }
    if (!bodies.length) throw new Error('no event list JSON captured');

    const all = parseEventPages(bodies);
    log('events', all.length);
    return all;
  } finally {
    try { if (ws) ws.close(); } catch {}
    try { if (chrome && chrome.child) chrome.child.kill('SIGKILL'); } catch {}
    await sleep(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

/* ---------------- main ---------------- */

function buildShow(show, all) {
  const matched = all.filter((it) => it.title.indexOf(KEYWORD) >= 0 &&
    !HIDE_NAMES.some((name) => it.title.indexOf(name) >= 0));
  log(show.id, 'matched', matched.length, matched.map((it) => it.title).join(' | '));

  const picked = [];
  const seen = new Set();
  for (const it of matched) {
    const key = it.url || (it.title + '@' + it.start);
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(it);
  }

  return {
    meta: {
      checked_at: new Date().toISOString(),
      show: show.name,
      movie_id: show.movieId,
      source: '猫眼专业版',
      source_url: show.url,
      method: 'public_event_page',
      status: 'ok',
      total_events: all.length,
      matched: matched.length,
      note: '来自猫眼专业版公开页面；仅保留标题含「刘耀文」且不含其他成员姓名的话题，按页面时间倒序排列，不补数。'
    },
    items: picked.map((it) => ({
      date: it.date,
      releaseDay: it.releaseDay,
      title: it.title,
      platform: it.platform,
      note: it.note,
      url: it.url
    }))
  };
}

async function main() {
  const old = readJson(OUT) || {};
  const oldShows = old && old.shows && typeof old.shows === 'object' ? old.shows : {};
  const legacyShengsheng = Array.isArray(old.items) ? { meta: old.meta || {}, items: old.items } : null;

  const showsOut = {};
  const failed = [];
  for (const show of SHOWS) {
    log('loading', show.id, show.url);
    try {
      const all = await fetchEvents(show);
      if (!all.length) throw new Error('no events parsed');
      showsOut[show.id] = buildShow(show, all);
    } catch (e) {
      failed.push(show.id);
      const prev = oldShows[show.id] || (show.id === 'shengsheng' ? legacyShengsheng : null);
      if (prev) {
        showsOut[show.id] = prev;
        log(show.id, 'failed (' + ((e && e.message) || e) + '); keep previous items=' + ((prev.items || []).length));
      } else {
        log(show.id, 'failed (' + ((e && e.message) || e) + '); no previous data');
      }
    }
  }
  if (!Object.keys(showsOut).length) throw new Error('no show data collected');

  const payload = {
    meta: {
      checked_at: new Date().toISOString(),
      source: '猫眼专业版',
      method: 'public_event_page',
      status: failed.length === 0 ? 'ok' : (failed.length < SHOWS.length ? 'partial' : 'error'),
      failed,
      shows: Object.keys(showsOut).reduce((acc, id) => {
        const m = showsOut[id].meta || {};
        acc[id] = {
          source_url: m.source_url || null,
          status: m.status || null,
          total_events: m.total_events || 0,
          matched: m.matched || 0
        };
        return acc;
      }, {}),
      note: '来自猫眼专业版公开页面；每档综艺仅保留标题含「刘耀文」且不含其他成员姓名的话题，按页面时间倒序排列，不补数。'
    },
    shows: showsOut
  };

  if (VERBOSE) {
    console.log('meta', payload.meta);
    for (const id of Object.keys(showsOut)) {
      console.log(id + ' items=' + showsOut[id].items.length);
      showsOut[id].items.forEach((it, i) => console.log(`  ${i + 1}. ${it.date} ${it.title} ${it.note}`));
    }
  }
  if (DRY) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('maoyan events snapshot written:', OUT, Object.keys(showsOut).map((id) => id + '=' + showsOut[id].items.length).join(' '));
}

main().catch((e) => {
  console.error('maoyan events snapshot failed (' + ((e && e.message) || e) + '); keep existing maoyan-events.json');
  process.exitCode = 0;
});
