#!/usr/bin/env node
/**
 * 猫眼专业版 · 网播热度（综艺）快照。
 *
 * 猫眼把接口放在 /i/api/encrypt/dashboard/webHeatData，必须由页面里的
 * H5guard 生成 mtgsig，直接请求会被 403。因此这里用无头 Chrome 打开
 * https://piaofang.maoyan.com/dashboard/web-heat ，切到「综艺」页签，
 * 监听接口响应并读取 JSON，不破解签名、不模拟账号。
 *
 * 输出 maoyan-heat.json：
 *   meta  + list（前 10）+ programs（两个节目的命中情况）
 *
 * 找不到 Chrome 或抓取失败时重试一次；仍失败则保留旧文件，退出码 0
 * （工作流 continue-on-error），页面以旧采样时间标注延迟。
 *
 * 用法：
 *   node scripts/maoyan-heat.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'maoyan-heat.json');
const args = new Set(process.argv.slice(2));
const VERBOSE = args.has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[maoyan]', ...p); };

const PAGE_URL = 'https://piaofang.maoyan.com/dashboard/web-heat';
const SOURCE = '猫眼专业版';
const SOURCE_URL = 'https://piaofang.maoyan.com/dashboard/web-heat';
const BOARD = '综艺网播热度';
const PROGRAMS = [
  { key: 'ys2', name: '宇宙闪烁请注意2', platform: '爱奇艺' },
  { key: 'ssbx', name: '声生不息·天涯共此时', platform: '芒果TV' }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome'
  ].filter(Boolean);
  for (const bin of candidates) {
    try { fs.accessSync(bin, fs.constants.X_OK); return bin; } catch (e) {}
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    const res = spawnSync('which', [cmd], { encoding: 'utf8' });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return '';
}

/* 榜单里写「宇宙闪烁请注意 第2季」，配置里写「宇宙闪烁请注意2」；
   先把「第N季 / 第N期」归一成 N 再比较。 */
const norm = (s) => String(s || '')
  .replace(/[\s·・.。:：()（）\-—]/g, '')
  .replace(/第([0-9]+)(季|期)/g, '$1')
  .toLowerCase();
function matchProgram(list, name) {
  const target = norm(name);
  for (const item of list) {
    const title = norm(item.name);
    if (!title) continue;
    if (title === target || title.includes(target) || target.includes(title)) return item;
  }
  return null;
}

async function fetchJson(url, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function capture() {
  const bin = findChrome();
  if (!bin) throw new Error('Chrome not found');
  const port = 9400 + Math.floor(Math.random() * 300);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'maoyan-'));
  const chrome = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--disable-dev-shm-usage', '--mute-audio',
    '--remote-debugging-port=' + port,
    '--window-size=1280,1000',
    '--user-data-dir=' + profile,
    'about:blank'
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { chrome.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  };

  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i++) {
      const json = await fetchJson('http://127.0.0.1:' + port + '/json/list', 1000);
      const page = json && json.find((t) => t.type === 'page');
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      await sleep(250);
    }
    if (!wsUrl) throw new Error('devtools not ready');

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let id = 0;
    const pending = new Map();
    let hit = null;
    let detailHit = null;
    let sawAny = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
        return;
      }
      if (msg.method === 'Network.responseReceived') {
        const r = msg.params.response;
        if (/getWebDetail/.test(r.url)) {
          detailHit = { requestId: msg.params.requestId, url: r.url };
          return;
        }
        if (!/webHeatData/.test(r.url)) return;
        sawAny = true;
        if (!hit && /seriesType=2/.test(r.url)) {
          hit = { requestId: msg.params.requestId, url: r.url };
        }
      }
    });
    const send = (method, params = {}) => {
      const mid = ++id;
      ws.send(JSON.stringify({ id: mid, method, params }));
      return new Promise((resolve, reject) => pending.set(mid, { resolve, reject }));
    };
    const evalx = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      return r && r.result ? r.result.value : undefined;
    };

    // 猫眼「热度」在节目详情接口里（getWebDetail 的 heatTrends），
    // 榜单里的 barValue 是另一个排序值，不能当热度用。
    // 节目不一定每天在总榜/平台榜前十，所以先试今天，找不到就退回昨天；
    // 详情接口的趋势固定返回截止所选日期的最近 5 天。
    const captureDetails = async () => {
      const out = {};
      const bj = new Date(Date.now() + 8 * 3600 * 1000);
      const yday = new Date(bj.getTime() - 86400000);
      const ydayDay = yday.getUTCDate();
      const ydayMonth = yday.getUTCMonth();
      const monthNames = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
      let onToday = true;

      const findDayCell = (day) => `(() => {
        const target = String(${day});
        const cell = Array.from(document.querySelectorAll('div.date')).find((d) => {
          const n = d.querySelector('.num');
          return n && n.textContent.trim() === target;
        });
        if (!cell) return false;
        cell.click();
        return true;
      })()`;

      const gotoToday = async () => {
        const opened = await evalx(`(() => {
          const el = document.querySelector('.cal-current');
          if (!el) return false;
          el.click();
          return true;
        })()`);
        if (!opened) return false;
        await sleep(1200);
        const hit = await evalx(`(() => {
          const els = Array.from(document.querySelectorAll('*')).filter((e) =>
            e.children.length === 0 && e.textContent.trim() === '今天');
          if (!els.length) return false;
          els[els.length - 1].click();
          return true;
        })()`);
        if (hit) await sleep(5500);
        return Boolean(hit);
      };

      const gotoDay = async (day, month) => {
        const opened = await evalx(`(() => {
          const el = document.querySelector('.cal-current');
          if (!el) return false;
          el.click();
          return true;
        })()`);
        if (!opened) return false;
        await sleep(1200);
        let hit = await evalx(findDayCell(day));
        if (!hit && month !== null) {
          const monthName = monthNames[month];
          await evalx(`(() => {
            const els = Array.from(document.querySelectorAll('*')).filter((e) =>
              e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(monthName)});
            if (!els.length) return false;
            els[els.length - 1].click();
            return true;
          })()`);
          await sleep(1200);
          hit = await evalx(findDayCell(day));
        }
        if (hit) await sleep(5500);
        return Boolean(hit);
      };

      const pickPlatform = async (platform) => {
        await evalx(`(() => {
          const els = Array.from(document.querySelectorAll('*')).filter((e) =>
            e.children.length === 0 &&
            /^(全网|腾讯视频|爱奇艺|优酷|芒果TV)$/.test(e.textContent.trim()) &&
            e.getBoundingClientRect().y < 140);
          if (!els.length) return false;
          els[els.length - 1].click();
          return true;
        })()`);
        await sleep(1200);
        const picked = await evalx(`(() => {
          const els = Array.from(document.querySelectorAll('*')).filter((e) =>
            e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(platform)});
          if (!els.length) return false;
          els[els.length - 1].click();
          return true;
        })()`);
        if (picked) await sleep(4500);
        return Boolean(picked);
      };

      for (const p of PROGRAMS) {
        try {
          let captured = null;
          const attempts = [{ today: true }, { today: false }];
          for (const attempt of attempts) {
            if (attempt.today && !onToday) {
              if (!(await gotoToday())) { log('today not found'); continue; }
              onToday = true;
            }
            if (!attempt.today && onToday) {
              if (!(await gotoDay(ydayDay, ydayMonth))) { log('yesterday not found', ydayDay); continue; }
              onToday = false;
            }
            if (!(await pickPlatform(p.platform))) {
              log('platform option not found', p.platform);
              continue;
            }
            detailHit = null;
            const clicked = await evalx(`(() => {
              const name = ${JSON.stringify(p.name)};
              const norm = (s) => String(s || '')
                .replace(/[\\s·・.。:：()（）\\-—]/g, '')
                .replace(/第([0-9]+)(季|期)/g, '$1')
                .toLowerCase();
              const target = norm(name);
              const els = Array.from(document.querySelectorAll('*')).filter((e) =>
                e.children.length === 0 && norm(e.textContent.trim()).indexOf(target) >= 0);
              if (!els.length) return false;
              els[0].click();
              return true;
            })()`);
            if (!clicked) { log('program row not found', p.name); continue; }
            for (let i = 0; i < 25 && !detailHit; i++) await sleep(400);
            if (!detailHit) { log('detail request not seen', p.key); continue; }
            let dbody = '';
            for (let i = 0; i < 20; i++) {
              try {
                const res = await send('Network.getResponseBody', { requestId: detailHit.requestId });
                dbody = res && res.body ? res.body : '';
                if (dbody) break;
              } catch (e) {}
              await sleep(300);
            }
            if (!dbody) { log('detail body empty', p.key); continue; }
            const j = JSON.parse(dbody);
            const data = j && j.data;
            const trends = data && Array.isArray(data.heatTrends) ? data.heatTrends : [];
            const history = trends.map((t) => {
              const raw = String(t && t.date || '');
              const iso = /^\d{8}$/.test(raw) ? raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8) : raw;
              const hv = Number(t && t.heat);
              return /^\d{4}-\d{2}-\d{2}$/.test(iso) && isFinite(hv)
                ? { date: iso, heat: Math.round(hv * 100) / 100 }
                : null;
            }).filter(Boolean);
            captured = {
              name: (data && data.seriesInfo && data.seriesInfo.name) || p.name,
              history
            };
            log('detail', p.key, history.map((h) => h.date + ':' + h.heat).join(' '));
            break;
          }
          if (captured) out[p.key] = captured;
        } catch (e) {
          log('detail failed', p.key, e && e.message ? e.message : e);
        }
      }
      return out;
    };

    await send('Network.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: PAGE_URL });

    for (let i = 0; i < 40 && !sawAny; i++) await sleep(500);
    if (!sawAny) throw new Error('default API not seen');

    const clicked = await send('Runtime.evaluate', {
      expression: `(() => {
        const nodes = Array.from(document.querySelectorAll('a,div,span,li'));
        const el = nodes.find((n) => n.children.length === 0 && n.textContent.trim() === '综艺');
        if (!el) return false;
        el.click();
        return true;
      })()`,
      returnByValue: true
    });
    log('clicked variety tab:', clicked.result && clicked.result.value);

    hit = null;
    for (let i = 0; i < 40 && !hit; i++) await sleep(500);
    if (!hit) throw new Error('variety API not seen');

    let body = '';
    for (let i = 0; i < 20; i++) {
      try {
        const res = await send('Network.getResponseBody', { requestId: hit.requestId });
        body = res && res.body ? res.body : '';
        if (body) break;
      } catch (e) {}
      await sleep(300);
    }
    if (!body) throw new Error('empty response body');
    const json = JSON.parse(body);
    const details = await captureDetails();
    ws.close();
    return { json, details };
  } finally {
    cleanup();
  }
}

function pickDate(json) {
  const cal = json && json.calendar;
  const today = cal && (cal.today || cal.selectDate || cal.defaultSelect);
  if (today) {
    const s = String(today);
    if (/^\d{8}$/.test(s)) return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  }
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function slimList(json) {
  const data = json && json.dataList;
  const list = data && Array.isArray(data.list) ? data.list : [];
  return list.map((item, index) => {
    const info = item.seriesInfo || {};
    return {
      rank: index + 1,
      name: info.name || '',
      platform: info.platformDesc || '',
      release: info.releaseInfo || '',
      heat: typeof item.barValue === 'number' ? Math.round(item.barValue * 100) / 100 : null
    };
  }).filter((item) => item.name);
}

function hm(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return (h < 10 ? '0' + h : h) + ':' + (m < 10 ? '0' + m : m);
}

async function captureWithRetry() {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await capture();
    } catch (err) {
      lastErr = err;
      log('capture attempt', attempt, 'failed:', err && err.message ? err.message : err);
      if (attempt < 2) await sleep(5000);
    }
  }
  throw lastErr;
}

async function main() {
  const { json, details } = await captureWithRetry();
  const list = slimList(json);
  if (list.length < 5) throw new Error('parsed too few rows: ' + list.length);

  const date = pickDate(json);
  const programs = {};
  for (const p of PROGRAMS) {
    const found = matchProgram(list, p.name);
    const detail = (details && details[p.key]) || null;
    const history = detail && Array.isArray(detail.history) ? detail.history : [];
    const todayHeat = history.find((h) => h.date === date) || null;
    programs[p.key] = {
      name: (detail && detail.name) || (found && found.name) || p.name,
      rank: found ? found.rank : null,
      // 热度取详情接口 heatTrends；榜单 barValue 不是同一指标，不能混用。
      heat: todayHeat ? todayHeat.heat : null,
      listed: Boolean(todayHeat),
      history
    };
  }

  const updateInfo = (json.dataList && json.dataList.updateInfo) || {};
  const payload = {
    meta: {
      checked_at: new Date().toISOString(),
      source: SOURCE,
      source_url: SOURCE_URL,
      board: BOARD,
      date,
      update_time: hm(updateInfo.updateTimestamp),
      status: 'ok',
      total: list.length
    },
    list,
    programs
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  log('wrote', OUT, 'rows', list.length);
}

main().catch((err) => {
  console.error('[maoyan]', err && err.message ? err.message : err);
  if (VERBOSE) console.error(err);
  try {
    if (!fs.existsSync(OUT)) {
      const fallback = {
        meta: { checked_at: new Date().toISOString(), source: SOURCE, source_url: SOURCE_URL, board: BOARD, status: 'unavailable', total: 0 },
        list: [],
        programs: {}
      };
      fs.writeFileSync(OUT, JSON.stringify(fallback, null, 2) + '\n');
    }
  } catch (e) {}
  process.exit(0);
});
