#!/usr/bin/env node
/**
 * 爱奇艺风云榜 · 综艺体系全部子榜 + 热搜风云榜，核对《宇宙闪烁请注意2》名次。
 *
 * 只读公开榜单页面，不登录、不带账号信息。
 * 页面上的名次就是官方排序，直接照抄，不做任何推算。
 * 只保留「榜上有名」的榜单；没上的一律不写入，前端自然不显示。
 * 频率：20 分钟内不重复抓取；抓取失败保留上一次结果。
 *
 * 用法：
 *   node scripts/iqiyi-rank.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const OUT = path.resolve(process.cwd(), 'iqiyi-rank.json');
const WATCH = /宇宙闪烁请注意/;
const TTL = 20 * 60 * 1000;
const MAX = 40;

const BOARDS = [
  { key: 'hot', name: '综艺热播榜', path: '/ranks1PCA/6/0' },
  { key: 'rising', name: '综艺飙升榜', path: '/ranks1PCA/6/-1' },
  { key: 'mustsee', name: '综艺必看榜', path: '/ranks1PCA/6/-6' },
  { key: 'score', name: '综艺高分榜', path: '/ranks1PCA/6/-4' },
  { key: 'reality', name: '真人秀榜', path: '/ranks1PCA/6/7220796148913633' },
  { key: 'music', name: '音乐榜', path: '/ranks1PCA/6/1733179584798033' },
  { key: 'emotion', name: '情感榜', path: '/ranks1PCA/6/5844279554260833' },
  { key: 'travel', name: '旅行榜', path: '/ranks1PCA/6/4529529729880233' },
  { key: 'puzzle', name: '益智榜', path: '/ranks1PCA/6/8540358968380133' },
  { key: 'funny', name: '搞笑榜', path: '/ranks1PCA/6/4749323172149933' },
  { key: 'culture', name: '文化榜', path: '/ranks1PCA/6/1026471472974333' },
  { key: 'interview', name: '访谈榜', path: '/ranks1PCA/6/7119723252103433' },
  { key: 'food', name: '美食榜', path: '/ranks1PCA/6/1295197031954033' },
  { key: 'game', name: '游戏榜', path: '/ranks1PCA/6/2709415421448933' },
  { key: 'search', name: '热搜风云榜', path: '/ranks1PCA/-10/-10', hot: true }
];

async function get(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: 'https://www.iqiyi.com/'
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseList(html) {
  const re = /<div title="([^"]+)" class="rvi__tit1"[^>]*><span class="rvi__num No\d+"[^>]*>(\d+)<\/span>/g;
  const items = [];
  let m;
  while ((m = re.exec(html)) && items.length < MAX) {
    const title = m[1].replace(/\s+/g, ' ').trim();
    const rank = Number(m[2]);
    if (title && rank > 0) items.push({ rank, title });
  }
  return items;
}

function parseHotSearch(html) {
  const re = /title="([^"]+)"[^>]*class="qy-top-title-item"[^>]*><i class="title-nub No(\d+)"/g;
  const items = [];
  let m;
  while ((m = re.exec(html)) && items.length < MAX) {
    const title = m[1].replace(/\s+/g, ' ').trim();
    const rank = Number(m[2]);
    if (title && rank > 0) items.push({ rank, title });
  }
  return items;
}

function readExisting() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch (e) {
    return null;
  }
}

async function scanBoard(board) {
  const url = 'https://www.iqiyi.com' + board.path;
  const res = await get(url);
  if (!res.ok) throw new Error(board.name + ' HTTP ' + res.status);
  const html = await res.text();
  const items = board.hot ? parseHotSearch(html) : parseList(html);
  if (items.length < 5) throw new Error(board.name + ' 解析到的条目过少');
  const hit = items.find((item) => WATCH.test(item.title));
  return hit
    ? { key: board.key, name: board.name, rank: hit.rank, title: hit.title, total: items.length, url }
    : null;
}

async function main() {
  const prev = readExisting();
  if (prev && prev.updatedAt && Date.now() - Date.parse(prev.updatedAt) < TTL) {
    console.log('榜单在 20 分钟窗口内，跳过');
    return;
  }
  const boards = [];
  const failed = [];
  for (const board of BOARDS) {
    let hit = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        hit = await scanBoard(board);
        break;
      } catch (e) {
        if (attempt === 1) failed.push(e.message);
        else await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (hit) boards.push(hit);
  }
  if (!boards.length && failed.length === BOARDS.length) {
    if (prev) {
      console.error('全部榜单抓取失败，保留上一次结果：' + failed.join(' / '));
    } else {
      console.error('全部榜单抓取失败：' + failed.join(' / '));
      process.exitCode = 1;
    }
    return;
  }
  boards.sort((a, b) => a.rank - b.rank);
  const payload = {
    updatedAt: new Date().toISOString(),
    program: '宇宙闪烁请注意2',
    checked: BOARDS.length,
    failed: failed.length,
    boards
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log('wrote ' + OUT + ' 上榜 ' + boards.length + '/' + BOARDS.length + '：' +
    boards.map((b) => b.name + ' ' + b.rank).join('，') +
    (failed.length ? '；失败 ' + failed.length + '：' + failed.join(' / ') : ''));
}

main();
