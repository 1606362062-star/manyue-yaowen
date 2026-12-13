#!/usr/bin/env node
/**
 * 刘耀文 · 音源数据快照（QQ音乐 / 网易云音乐 / 酷狗音乐）。
 *
 * 统计范围：刘耀文个人发行专辑/单曲 + 声生不息现场 / 合作曲。
 * 只写入公开页面/接口实际能取到的指标：
 *   - QQ音乐：歌曲评论数（需要无头 Chrome 渲染歌曲页）
 *   - 网易云音乐：歌曲评论数
 *   - 酷狗音乐：接口滚动热度值 ownercount（不是收藏数，会随时间上下浮动）
 * 取不到的字段保持 null，页面显示 “—”，不编造数据。
 *
 * 输出 music-platforms.json。单个平台失败时沿用旧文件里该平台的数值。
 * 用法：node scripts/music-platforms.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'music-platforms.json');
const args = new Set(process.argv.slice(2));
const VERBOSE = args.has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[music]', ...p); };

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

/* 26 首曲目：个人发行 + 声生不息现场 / 合作曲；netease 为网易云歌曲 id，
   qqMid / kugouHash 用于平台未收录同名版本时精确定位。 */
const CATALOG = [
  { key: 'kule', name: '哭了 (Live)', album: '声生不息·天涯共此时 第4期', netease: 3472060612, qqMid: '003QQD9I3pVeiP', kugouHash: '18aa2c2bf00e787a02dcc7d176c150bc', kind: 'live-collab', release: '2026-12-11', duration: 219 },
  { key: 'lovelovelove', name: 'Love Love Love (Live)', album: '声生不息·天涯共此时 第1期', netease: 3463596854, qqMid: '000Oj1uf1EMT9K', kugouHash: 'f24be7c68a9d571d9580310948614b55', kind: 'live', release: '2026-11-20', duration: 187 },
  { key: 'xianyu', name: '憨人+咸鱼 (Live)', album: '声生不息·天涯共此时 第1期', netease: 3463596829, qqMid: '000zo8Io1m7wkC', kugouHash: '74c148d896618d93feb78e79760362eb', kind: 'live-collab', release: '2026-11-20', duration: 245 },
  { key: 'dontstop', name: "DON'T STOP", album: "DON'T STOP", netease: null, qqMid: '001oOfjE2W6hhF', kugouHash: '4341629ebefd818961cbc53926c463b0', kind: 'single', release: '2026-08-05', duration: 189 },
  { key: 'upit', name: 'UP IT', album: 'UP IT', netease: null, qqMid: '003envMt4H3x7x', kugouHash: 'ddee03fc551150d2d969b0b9099d86d0', kind: 'single', release: '2026-07-06', duration: 151 },
  { key: '2many', name: '2 MANY', album: '2 MANY', netease: 3370451047, kind: 'single' },
  { key: 'universe', name: '宇宙爆闪天团', album: '宇宙爆闪天团', netease: 3337615956, kind: 'collab' },
  { key: 'universe-inst', name: '宇宙爆闪天团 (伴奏)', album: '宇宙爆闪天团', netease: 3337616880, kind: 'instrumental' },
  { key: 'sauce', name: 'SAUCE', album: 'SAUCE', netease: 3317928913, kind: 'single' },
  { key: 'killnight', name: 'Kill Night 耀', album: 'K·Night 耀', netease: 2686646977, kind: 'album' },
  { key: 'nightynight', name: 'Nighty Night 晚安', album: 'K·Night 耀', netease: 2686646894, kind: 'album' },
  { key: 'trauma', name: 'Trauma 伤', album: 'K·Night 耀', netease: 2686648426, kind: 'album' },
  { key: 'intwo', name: 'In Two 迷雾', album: 'K·Night 耀', netease: 2686648435, kind: 'album' },
  { key: 'flexxx', name: 'FlexXX 炫', album: 'K·Night 耀', netease: 2686648423, kind: 'album' },
  { key: 'sugar', name: 'SUGAR', album: 'SUGAR', netease: 2643064212, kind: 'single' },
  { key: 'onemore', name: 'One More Night', album: 'One More Night', netease: 2605274015, kind: 'single' },
  { key: 'lastnight', name: 'Last Night', album: 'Last Night', netease: 2150757592, kind: 'single' },
  { key: 'blue', name: 'Blue', album: 'Blue', netease: 2084314234, kind: 'single' },
  { key: 'feelme', name: 'FEEL ME', album: 'FEEL ME', netease: 2074785139, kind: 'single' },
  { key: 'shining', name: '耀眼的你', album: '耀眼的你', netease: 2035973291, kind: 'single' },
  { key: 'nodozing', name: '不冬眠', album: '不冬眠', netease: 2004938347, kind: 'single' },
  { key: 'yu', name: '瑜 (Yú)', album: '瑜 (Yú)', netease: 1983795299, kind: 'collab' },
  { key: 'fallingyou', name: 'Falling You', album: 'Falling You', netease: 1953864505, kind: 'single' },
  { key: 'gotyou', name: 'Got You', album: 'Got You', netease: 1903128399, kind: 'single' },
  { key: 'xiangzheni', name: '想着你', album: '想着你', netease: 1868388113, kind: 'single' },
  { key: 'rangyirang', name: '让一让', album: '想着你', netease: 1868388114, kind: 'single' }
];

const PLATFORMS = {
  qq: {
    name: 'QQ音乐',
    metric: '评论',
    artistUrl: 'https://y.qq.com/n/ryqq/singer/000mko8y2eLTEx'
  },
  netease: {
    name: '网易云音乐',
    metric: '评论',
    artistUrl: 'https://music.163.com/#/artist?id=31155501'
  },
  kugou: {
    name: '酷狗音乐',
    metric: '热度',
    artistUrl: 'https://www.kugou.com/singer/777554.html'
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nowIso() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('Z', '+08:00');
}
function safeInt(value) {
  if (value == null || value === '') return null;
  const n = Math.round(Number(String(value).replace(/,/g, '')));
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function norm(s) {
  return String(s || '')
    .replace(/[\s·・.。:：()（）\-—'"'’]/g, '')
    .replace(/ú/g, 'u')
    .toLowerCase();
}
function baseName(s) {
  return String(s || '').replace(/[（(][^）)]*[）)]/g, '').trim();
}
function variantTokens(s) {
  return (String(s || '').match(/live|现场|演唱会|伴奏|inst|remix|cover|翻唱/gi) || [])
    .map((x) => x.toLowerCase());
}
/* 避免把 Live / 伴奏 / Remix 版本的数据算到录音室版本上。 */
function variantCompatible(candidate, target) {
  const ct = new Set(variantTokens(candidate));
  const tt = new Set(variantTokens(target));
  for (const token of ct) if (!tt.has(token)) return false;
  for (const token of tt) if (!ct.has(token)) return false;
  return true;
}
function nameLike(candidate, target) {
  if (!variantCompatible(candidate, target)) return false;
  const c = norm(candidate);
  const t = norm(target);
  if (!c || !t) return false;
  return c === t || c === norm(baseName(target)) || norm(baseName(candidate)) === t;
}

async function fetchJson(url, opts = {}, timeout = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'accept': 'application/json, text/plain, */*', ...(opts.headers || {}) }
    });
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    try { return JSON.parse(text); }
    catch (e) { throw new Error('JSON parse: ' + text.slice(0, 120)); }
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 旧数据（平台失败时兜底） ---------- */
let previous = {};
try {
  const old = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  (old.songs || []).forEach((song) => { previous[song.key] = song.platforms || {}; });
} catch (e) {}
function prevValue(key, platform, field) {
  const p = (previous[key] || {})[platform] || {};
  return p[field] != null ? p[field] : null;
}

/* ---------- 网易云：元数据 + 评论 ---------- */
function releaseDate(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function durationSeconds(durationMs) {
  const n = Number(durationMs);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 1000) : null;
}

async function fetchNeteaseMeta() {
  const ids = CATALOG.map((s) => s.netease).filter((id) => id != null).join(',');
  const url = 'https://music.163.com/api/song/detail?ids=%5B' + ids + '%5D';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const d = await fetchJson(url, {
        headers: { 'Referer': 'https://music.163.com/', 'User-Agent': UA_MOBILE }
      });
      const songs = Array.isArray(d.songs) ? d.songs : [];
      if (!songs.length) throw new Error('empty songs');
      const map = {};
      songs.forEach((s) => {
        const album = s.album || {};
        map[s.id] = {
          album: album.name || '',
          release: releaseDate(s.publishTime || album.publishTime),
          duration: durationSeconds(s.duration),
          popularity: s.popularity != null ? Number(s.popularity) : null
        };
      });
      return map;
    } catch (e) {
      log('netease meta attempt', attempt + 1, e.message);
      await sleep(1200 + attempt * 800);
    }
  }
  return {};
}

async function fetchNeteaseComments(song) {
  if (song.netease == null) return null;
  const url = 'https://music.163.com/api/v1/resource/comments/R_SO_4_' + song.netease + '?limit=1&offset=0';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const d = await fetchJson(url, {
        headers: { 'Referer': 'https://music.163.com/', 'User-Agent': UA_MOBILE }
      });
      if (d.code !== 200) throw new Error('code ' + d.code);
      return safeInt(d.total);
    } catch (e) {
      log('netease comments', song.name, attempt + 1, e.message);
      await sleep(500 + attempt * 600);
    }
  }
  return null;
}

/* ---------- 酷狗：专辑曲目 + 搜索收藏数 ---------- */
async function kugouSearchAlbums() {
  const map = {};
  const albums = [];
  CATALOG.forEach((s) => { if (!albums.some((a) => a.name === s.album)) albums.push({ name: s.album, songs: [] }); });
  for (const album of albums) {
    if (album.name === '想着你') continue; /* 酷狗没有这张专辑的条目，走歌曲搜索 */
    try {
      const url = 'https://mobileservice.kugou.com/api/v3/search/album?keyword=' +
        encodeURIComponent('刘耀文 ' + album.name) + '&page=1&pagesize=5&showtype=1';
      const d = await fetchJson(url, { headers: { 'User-Agent': UA_MOBILE } }, 15000);
      const list = ((d.data || {}).info) || [];
      const hit = list.find((a) => norm(a.albumname) === norm(album.name) && /刘耀文/.test(a.singername || '')) ||
        list.find((a) => norm(a.albumname) === norm(album.name));
      if (!hit) { log('kugou album miss', album.name); continue; }
      const infoUrl = 'https://mobileservice.kugou.com/api/v3/album/song?albumid=' + hit.albumid +
        '&page=1&pagesize=100&showtype=1';
      const info = await fetchJson(infoUrl, { headers: { 'User-Agent': UA_MOBILE } }, 15000);
      const songs = ((info.data || {}).info) || [];
      songs.forEach((s) => {
        const filename = String(s.filename || '');
        const dash = filename.indexOf(' - ');
        const trackName = dash >= 0 ? filename.slice(dash + 3) : filename;
        map[norm(trackName)] = {
          hash: s.hash || '',
          album: album.name,
          duration: safeInt(s.duration),
          favorites: safeInt((s.trans_param || {}).ownercount)
        };
      });
      log('kugou album', album.name, hit.albumid, songs.length);
    } catch (e) {
      log('kugou album error', album.name, e.message);
    }
    await sleep(350);
  }
  return map;
}

async function kugouSearchSong(song) {
  const keywords = ['刘耀文 ' + song.name, '刘耀文 ' + baseName(song.name), '刘耀文 ' + song.name + ' 单曲'];
  if (baseName(song.name) !== song.name) keywords.push(song.name);
  for (const kw of keywords) {
    try {
      const url = 'https://mobileservice.kugou.com/api/v3/search/song?keyword=' +
        encodeURIComponent(kw) + '&page=1&pagesize=30&showtype=1';
      const d = await fetchJson(url, { headers: { 'User-Agent': UA_MOBILE } }, 15000);
      const list = ((d.data || {}).info) || [];
      if (song.kugouHash) {
        const exact = list.find((s) => s.hash === song.kugouHash);
        if (exact) {
          return {
            hash: exact.hash || '',
            album: exact.album_name || '',
            duration: safeInt(exact.duration),
            favorites: safeInt(exact.ownercount)
          };
        }
      }
      const candidates = list.filter((s) => nameLike(s.songname, song.name) && /刘耀文/.test(s.singername || ''));
      if (!candidates.length) continue;
      const albumHit = candidates.filter((s) => norm(s.album_name) === norm(song.album));
      const pool = albumHit.length ? albumHit : candidates;
      pool.sort((a, b) => (safeInt(b.ownercount) || 0) - (safeInt(a.ownercount) || 0));
      const hit = pool[0];
      return {
        hash: hit.hash || '',
        album: hit.album_name || '',
        duration: safeInt(hit.duration),
        favorites: safeInt(hit.ownercount)
      };
    } catch (e) {
      log('kugou song error', song.name, kw, e.message);
    }
    await sleep(300);
  }
  return null;
}

/* ---------- QQ音乐：smartbox 找 mid，再渲染歌曲页取评论数 ---------- */
async function qqSmartbox(keyword) {
  const url = 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' +
    encodeURIComponent(keyword) + '&format=json';
  const d = await fetchJson(url, {
    headers: { 'Referer': 'https://y.qq.com/', 'User-Agent': UA_DESKTOP }
  }, 15000);
  return (((d.data || {}).song || {}).itemlist) || [];
}

async function qqFindMid(song) {
  const tryKeywords = [song.name + ' 刘耀文', song.name, baseName(song.name) + ' 刘耀文'];
  for (const kw of tryKeywords) {
    try {
      const list = await qqSmartbox(kw);
      const hits = list.filter((x) => nameLike(x.name, song.name) && /刘耀文/.test(x.singer || ''));
      if (!hits.length) continue;
      if (hits.length === 1) return { mid: hits[0].mid, name: hits[0].name, singer: hits[0].singer };
      /* 多个同名版本时，用详情接口比对专辑名 */
      for (const hit of hits) {
        const album = await qqSongAlbum(hit.mid);
        if (album && norm(album) === norm(song.album)) return { mid: hit.mid, name: hit.name, singer: hit.singer };
      }
      return { mid: hits[0].mid, name: hits[0].name, singer: hits[0].singer };
    } catch (e) {
      log('qq smartbox error', song.name, e.message);
    }
    await sleep(300);
  }
  return null;
}

async function qqSongAlbum(mid) {
  try {
    const payload = {
      comm: { ct: 24, cv: 0 },
      detail: {
        module: 'music.pf_song_detail_svr',
        method: 'get_song_detail_yqq',
        param: { song_type: 0, song_mid: mid }
      }
    };
    const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=' + encodeURIComponent(JSON.stringify(payload));
    const d = await fetchJson(url, { headers: { 'Referer': 'https://y.qq.com/', 'User-Agent': UA_DESKTOP } }, 15000);
    return (((((d.detail || {}).data || {}).track_info || {}).album || {}).name) || '';
  } catch (e) {
    return '';
  }
}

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

async function withChrome(fn) {
  const bin = findChrome();
  if (!bin) throw new Error('chrome not found');
  const port = 9400 + Math.floor(Math.random() * 200);
  const userDir = path.join('/tmp', 'music-chrome-' + process.pid + '-' + port);
  fs.rmSync(userDir, { recursive: true, force: true });
  const proc = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--mute-audio', '--disable-background-networking',
    '--remote-debugging-port=' + port, '--user-data-dir=' + userDir, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore'] });
  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/json/list');
        const list = await res.json();
        const page = list.find((x) => x.type === 'page');
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch (e) {}
      await sleep(250);
    }
    if (!wsUrl) throw new Error('devtools not ready');
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, (msg) => msg.error ? reject(new Error(msg.error.message)) : resolve(msg));
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    return await fn({ send });
  } finally {
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) {}
  }
}

async function qqComments(env, mid) {
  const url = 'https://y.qq.com/n/ryqq_v2/songDetail/' + mid;
  await env.send('Page.navigate', { url });
  const deadline = Date.now() + 12000;
  let lastText = '';
  while (Date.now() < deadline) {
    await sleep(700);
    try {
      const res = await env.send('Runtime.evaluate', {
        expression: 'document.body ? document.body.innerText : ""',
        returnByValue: true
      });
      lastText = (res.result && res.result.result && res.result.result.value) || '';
      const m = lastText.match(/评论\s*[(（]?\s*([\d,]+)/) || lastText.match(/评论共\s*([\d,]+)\s*条/);
      if (m) return safeInt(m[1]);
    } catch (e) {}
  }
  log('qq comments timeout', mid, lastText.slice(0, 80));
  return null;
}

/* ---------- 主流程 ---------- */
async function main() {
  const metaMap = await fetchNeteaseMeta();
  log('netease meta', Object.keys(metaMap).length);

  const songs = CATALOG.map((item) => {
    const meta = metaMap[item.netease] || {};
    return {
      key: item.key,
      name: item.name,
      album: meta.album || item.album,
      release: meta.release || item.release || '',
      duration: meta.duration || item.duration || null,
      kind: item.kind,
      platforms: {
        qq: { comments: null, mid: null, url: null },
        netease: { comments: null, popularity: meta.popularity != null ? meta.popularity : null, id: item.netease != null ? String(item.netease) : null, url: item.netease != null ? 'https://music.163.com/#/song?id=' + item.netease : null },
        kugou: { favorites: null, hash: null, url: null }
      }
    };
  });

  /* 网易云评论 */
  let neteaseOk = 0;
  for (const song of songs) {
    const total = await fetchNeteaseComments(CATALOG.find((s) => s.key === song.key));
    if (total != null) { song.platforms.netease.comments = total; neteaseOk++; }
    else song.platforms.netease.comments = prevValue(song.key, 'netease', 'comments');
    await sleep(320);
  }
  log('netease comments ok', neteaseOk);

  /* 酷狗：先专辑曲目，再逐曲搜索。
     注意：写进 favorites 键的是接口的 ownercount，它是滚动热度（会随时间上下浮动），
     不是收藏数；页面因此把它显示为「热度」。字段名沿用 favorites 只为兼容旧页面缓存。 */
  let kugouOk = 0;
  try {
    const albumTracks = await kugouSearchAlbums();
    for (const song of songs) {
      const fromAlbum = albumTracks[norm(song.name)] || null;
      const searched = await kugouSearchSong(CATALOG.find((s) => s.key === song.key));
      const ownercount = searched && searched.favorites != null ? searched.favorites : (fromAlbum ? fromAlbum.favorites : null);
      if (ownercount != null) {
        song.platforms.kugou = {
          favorites: ownercount,
          hash: (searched && searched.hash) || (fromAlbum && fromAlbum.hash) || null,
          url: null
        };
        kugouOk++;
      } else {
        song.platforms.kugou.favorites = prevValue(song.key, 'kugou', 'favorites');
        song.platforms.kugou.hash = prevValue(song.key, 'kugou', 'hash');
        song.platforms.kugou.url = prevValue(song.key, 'kugou', 'url');
      }
    }
  } catch (e) {
    log('kugou fatal', e.message);
    songs.forEach((song) => {
      song.platforms.kugou = {
        favorites: prevValue(song.key, 'kugou', 'favorites'),
        hash: prevValue(song.key, 'kugou', 'hash'),
        url: prevValue(song.key, 'kugou', 'url')
      };
    });
  }
  log('kugou ok', kugouOk);

  /* QQ：找 mid，再渲染页面取评论数 */
  let qqOk = 0;
  const mids = [];
  for (const song of songs) {
    try {
      const item = CATALOG.find((s) => s.key === song.key);
      const hit = item.qqMid ? { mid: item.qqMid } : await qqFindMid(item);
      if (hit && hit.mid) {
        song.platforms.qq.mid = hit.mid;
        song.platforms.qq.url = 'https://y.qq.com/n/ryqq_v2/songDetail/' + hit.mid;
        mids.push({ song, mid: hit.mid });
      }
    } catch (e) {
      log('qq find error', song.name, e.message);
    }
    await sleep(280);
  }
  log('qq mids', mids.length);

  if (mids.length) {
    try {
      await withChrome(async (env) => {
        for (const { song, mid } of mids) {
          const comments = await qqComments(env, mid);
          if (comments != null) { song.platforms.qq.comments = comments; qqOk++; }
          else song.platforms.qq.comments = prevValue(song.key, 'qq', 'comments');
          await sleep(450);
        }
      });
    } catch (e) {
      log('qq chrome fatal', e.message);
    }
  }
  songs.forEach((song) => {
    if (song.platforms.qq.comments == null) {
      song.platforms.qq.comments = prevValue(song.key, 'qq', 'comments');
    }
    if (!song.platforms.qq.url) {
      song.platforms.qq.url = prevValue(song.key, 'qq', 'url');
      song.platforms.qq.mid = prevValue(song.key, 'qq', 'mid');
    }
  });
  log('qq comments ok', qqOk);

  const totals = {};
  Object.keys(PLATFORMS).forEach((key) => {
    const field = key === 'kugou' ? 'favorites' : 'comments';
    let sum = 0;
    let found = 0;
    songs.forEach((song) => {
      const v = song.platforms[key][field];
      if (v != null) { sum += v; found++; }
    });
    totals[key] = { songs: songs.length, found, total: found ? sum : null, metric: PLATFORMS[key].metric };
  });

  const albumCount = new Set(songs.map((s) => s.album).filter(Boolean)).size;
  const output = {
    meta: {
      updated_at: nowIso(),
      artist: '刘耀文',
      scope: '个人发行专辑 / 单曲 + 声生不息 Live / 合作曲：' + albumCount + ' 张专辑、' + songs.length + ' 首曲目（含伴奏）',
      note: '数据来自各平台公开页面与接口，仅展示实际可获取的数值（QQ音乐 / 网易云为评论数，酷狗为滚动热度 ownercount，非收藏数）；平台未上架或取不到的字段显示为“—”。QQ音乐「巅峰制作人」是巅峰潮流榜的粉丝认证等级，公开网页不展示各等级人数，未纳入统计。',
      counts: { albums: albumCount, songs: songs.length },
      platforms: PLATFORMS,
      totals
    },
    songs
  };

  if (!Object.keys(PLATFORMS).some((key) => totals[key].found > 0)) {
    throw new Error('no platform data collected');
  }
  fs.writeFileSync(OUT, JSON.stringify(output, null, 2) + '\n');
  console.log('[music] wrote', path.relative(ROOT, OUT), JSON.stringify(totals));
}

main().catch((err) => {
  console.error('[music] failed:', err.message);
  process.exit(1);
});
