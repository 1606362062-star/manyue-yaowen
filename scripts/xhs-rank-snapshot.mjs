#!/usr/bin/env node
/**
 * 小红书综艺话题榜快照。
 *
 * 数据来源：豆包里的一份公开只读表格（小红书综艺榜单追踪）。
 * 小红书站内接口需要登录 + 签名，境外 IP 还会触发滑块验证；这里不硬碰，
 * 改为用无头 Chrome 打开公开表格，点「Download」导出 xlsx，再在本地解析。
 *
 * 只读公开表格，不登录、不绕风控；抓不到就保留旧文件，绝不补数。
 *
 * 用法：
 *   node scripts/xhs-rank-snapshot.mjs --dry-run --verbose
 *   node scripts/xhs-rank-snapshot.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'xhs-rank.json');
const SHEET_URL = 'https://feishu.doubao.com/sheets/NXSksoRGehCLeItCiHRcjnaT6Tr';
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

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

/* ---------------- CDP ---------------- */

async function launchChrome(profileDir, downloadDir) {
  const bin = findChrome();
  if (!bin) throw new Error('Chrome/Chromium not found; set CHROME_PATH');
  const port = 9400 + Math.floor(Math.random() * 400);
  const child = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: 'ignore', detached: false });

  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error('Chrome exited with code ' + child.exitCode);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return { child, port, downloadDir };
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

async function exportSheet() {
  const stamp = `${process.pid}-${Date.now()}`;
  const profileDir = path.join(os.tmpdir(), `xhs-sheet-profile-${stamp}`);
  const downloadDir = path.join(os.tmpdir(), `xhs-sheet-dl-${stamp}`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  let chrome = null;
  let ws = null;
  try {
    chrome = await launchChrome(profileDir, downloadDir);
    log('chrome ready on port', chrome.port);

    const target = await (await fetch(`http://127.0.0.1:${chrome.port}/json/new?url=about:blank`, { method: 'PUT' })).json();
    const conn = cdpConnect(target.webSocketDebuggerUrl);
    ws = conn.ws;
    await conn.ready;
    const { cmd } = conn;

    await cmd('Page.enable');
    await cmd('Runtime.enable');
    await cmd('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true
    });
    await cmd('Page.navigate', { url: SHEET_URL });

    // 等工具栏 Download 按钮可用（文档加载完前它是 disabled，点了也不会导出）。
    let ready = false;
    for (let i = 0; i < 120; i += 1) {
      const state = await evaluate(cmd, `(function(){
        if (!document.body) return 'loading';
        var dl = Array.prototype.slice.call(document.querySelectorAll('button')).find(function(el){
          var t = (el.innerText || '').trim();
          var a = (el.getAttribute('aria-label') || '').trim();
          var ti = (el.getAttribute('title') || '').trim();
          return /^(download|下载)$/i.test(t) || /^(download|下载)$/i.test(a) || /^(download|下载)$/i.test(ti);
        });
        if (!dl) return 'no-button';
        if (dl.disabled || dl.getAttribute('aria-disabled') === 'true') return 'disabled';
        var r = dl.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return 'hidden';
        return 'ready';
      })()`);
      if (state === 'ready') { ready = true; break; }
      await sleep(1000);
    }
    if (!ready) throw new Error('download button not ready (page may require login)');

    const clickDownload = () => evaluate(cmd, `(function(){
      if (!document.body) return 'loading';
      var all = Array.prototype.slice.call(document.querySelectorAll('button,a,[role="button"]'));
      var hit = all.find(function(el){
        var t = (el.innerText || el.textContent || '').trim();
        var a = (el.getAttribute('aria-label') || '').trim();
        var ti = (el.getAttribute('title') || '').trim();
        return /^(download|下载)$/i.test(t) || /^(download|下载)$/i.test(a) || /^(download|下载)$/i.test(ti);
      });
      if (!hit) return 'not-found';
      var r = hit.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return 'hidden';
      hit.click();
      return 'clicked';
    })()`);

    // 点 Download；若 12s 内没文件，可能是按钮还没就绪或弹出了格式菜单，再点一次/点菜单项。
    let file = '';
    for (let attempt = 0; attempt < 8 && !file; attempt += 1) {
      const state = await clickDownload();
      log('download attempt', attempt + 1, state);
      for (let i = 0; i < 12; i += 1) {
        const done = listDownloads(downloadDir).find((f) => /\.xlsx$/i.test(f));
        if (done) { file = done; break; }
        if (i % 4 === 3) {
          await evaluate(cmd, `(function(){
            var all = Array.prototype.slice.call(document.querySelectorAll('button,a,[role="menuitem"],li,div'));
            var hit = all.find(function(el){
              var t = (el.innerText || el.textContent || '').trim();
              if (!t || t.length > 18) return false;
              return /(xlsx|excel|下载为|download as)/i.test(t);
            });
            if (hit) { hit.click(); return 'menu-clicked'; }
            return 'no-menu';
          })()`);
        }
        await sleep(1000);
      }
    }
    if (!file) throw new Error('xlsx download timed out');
    const full = path.join(downloadDir, file);
    // 等文件大小稳定。
    let size = -1;
    for (let i = 0; i < 30; i += 1) {
      const now = fs.statSync(full).size;
      if (now === size && now > 1000) break;
      size = now;
      await sleep(500);
    }
    log('downloaded', file, size, 'bytes');
    return fs.readFileSync(full);
  } finally {
    try { if (ws) ws.close(); } catch {}
    try { if (chrome && chrome.child) chrome.child.kill('SIGKILL'); } catch {}
    await sleep(200);
    for (const dir of [profileDir, downloadDir]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}

function listDownloads(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => !f.endsWith('.crdownload'));
  } catch {
    return [];
  }
}

/* ---------------- XLSX 解析（零依赖） ---------------- */

function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('xlsx zip eocd not found');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad xlsx central header');
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    entries.set(name, { method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  return {
    has: (name) => entries.has(name),
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const nl = buf.readUInt16LE(e.lho + 26);
      const el = buf.readUInt16LE(e.lho + 28);
      const start = e.lho + 30 + nl + el;
      const data = buf.subarray(start, start + e.csize);
      if (e.method === 0) return data;
      if (e.method === 8) return zlib.inflateRawSync(data);
      throw new Error('unsupported xlsx zip method ' + e.method);
    }
  };
}

function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function textOf(xml) {
  return [...String(xml).matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
    .map((m) => decodeXml(m[1]))
    .join('');
}

function parseRows(xml, shared) {
  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const cells = {};
    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1];
      const body = cm[2];
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
      if (!ref) continue;
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      let val = '';
      if (type === 's') {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        val = v === undefined ? '' : shared[Number(v)] ?? '';
      } else if (type === 'inlineStr') {
        val = textOf(body);
      } else {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        val = v === undefined ? textOf(body) : decodeXml(v);
      }
      cells[ref] = String(val).trim();
    }
    if (Object.keys(cells).length) rows.push(cells);
  }
  return rows;
}

function workbookSheets(zip) {
  const wb = zip.read('xl/workbook.xml');
  const rels = zip.read('xl/_rels/workbook.xml.rels');
  if (!wb || !rels) return [];
  const relMap = new Map();
  const relRe = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
  let m;
  while ((m = relRe.exec(rels.toString('utf8')))) {
    relMap.set(m[1], m[2]);
  }
  const out = [];
  const sheetRe = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g;
  while ((m = sheetRe.exec(wb.toString('utf8')))) {
    const name = decodeXml(m[1]);
    const target = relMap.get(m[2]) || '';
    const file = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.?\//, '');
    out.push({ name, file });
  }
  return out;
}

const HEADER_KEYS = {
  captured: ['抓取时间', '更新时间', '采集时间'],
  date: ['榜单日期', '日期'],
  rank: ['排名', '名次'],
  discussions: ['讨论量', '讨论数', '讨论'],
  views: ['浏览量/阅读量', '浏览量', '阅读量', '曝光量'],
  note: ['备注']
};

function pickColumn(header, keys) {
  for (const [col, text] of Object.entries(header)) {
    const t = String(text || '').replace(/\s+/g, '');
    if (keys.some((k) => t === k || t.indexOf(k) >= 0)) return col;
  }
  return '';
}

function parseSheetRows(rows, show) {
  if (!rows.length) return [];
  let header = null;
  for (const row of rows) {
    const values = Object.values(row).join('|');
    if (/排名|名次/.test(values) && /讨论|浏览|阅读|日期/.test(values)) { header = row; break; }
  }
  if (!header) return [];
  const col = {
    captured: pickColumn(header, HEADER_KEYS.captured),
    date: pickColumn(header, HEADER_KEYS.date),
    rank: pickColumn(header, HEADER_KEYS.rank),
    discussions: pickColumn(header, HEADER_KEYS.discussions),
    views: pickColumn(header, HEADER_KEYS.views),
    note: pickColumn(header, HEADER_KEYS.note)
  };
  const headerIndex = rows.indexOf(header);
  const items = [];
  for (let i = headerIndex + 1; i < rows.length; i += 1) {
    const row = rows[i];
    const rankText = col.rank ? String(row[col.rank] || '').trim() : '';
    if (!rankText) continue;
    const rank = Number(rankText.replace(/[^\d]/g, ''));
    if (!rank) continue;
    const discussions = col.discussions
      ? Number(String(row[col.discussions] || '').replace(/[^\d]/g, '')) || 0
      : 0;
    const views = col.views ? String(row[col.views] || '').trim() : '';
    items.push({
      show,
      date: col.date ? String(row[col.date] || '').trim() : '',
      rank,
      discussions,
      views,
      note: col.note ? String(row[col.note] || '').trim() : '',
      captured: col.captured ? String(row[col.captured] || '').trim() : ''
    });
  }
  return items;
}

function parseXlsx(buf) {
  const zip = readZip(buf);
  const sharedXml = zip.has('xl/sharedStrings.xml') ? zip.read('xl/sharedStrings.xml').toString('utf8') : '';
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]));
  const sheets = workbookSheets(zip);
  log('sheets', sheets.map((s) => s.name));
  const items = [];
  for (const sheet of sheets) {
    const xml = zip.read(sheet.file);
    if (!xml) continue;
    const rows = parseRows(xml.toString('utf8'), shared);
    const parsed = parseSheetRows(rows, sheet.name);
    if (parsed.length) {
      log('sheet', sheet.name, 'rows', parsed.length);
      items.push(...parsed);
    }
  }
  return items;
}

/* ---------------- main ---------------- */

async function main() {
  log('exporting sheet', SHEET_URL);
  const buf = await exportSheet();
  const raw = parseXlsx(buf);
  if (!raw.length) throw new Error('no rows parsed from exported xlsx');

  const items = raw
    .map((it) => ({
      show: it.show,
      date: it.date,
      rank: it.rank,
      discussions: it.discussions,
      views: it.views,
      note: it.note
    }))
    .sort((a, b) => (a.rank || 999) - (b.rank || 999));

  const captured = raw
    .map((it) => it.captured)
    .filter(Boolean)
    .sort()
    .pop() || '';

  const payload = {
    meta: {
      checked_at: new Date().toISOString(),
      source: '小红书综艺话题榜',
      source_url: SHEET_URL,
      method: 'public_sheet_export',
      sheet_updated_at: captured,
      status: 'ok',
      total: items.length,
      note: '数据来自豆包公开只读表格（小红书综艺榜单追踪），经无头浏览器导出 xlsx 后解析；小红书站内接口需登录与签名，未直连。'
    },
    items
  };

  if (VERBOSE) {
    console.log('meta', payload.meta);
    for (const it of items) {
      console.log(`  #${it.rank} ${it.show} 讨论=${it.discussions} 浏览=${it.views}`);
    }
  }
  if (DRY) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('xhs rank snapshot written:', OUT, 'total=' + items.length);
}

main().catch((e) => {
  console.error('xhs rank export failed (' + ((e && e.message) || e) + '); keep existing xhs-rank.json');
  process.exitCode = 0;
});
