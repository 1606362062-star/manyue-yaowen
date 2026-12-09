#!/usr/bin/env node
/**
 * 爱奇艺风云榜 · 综艺热播榜名次。
 *
 * 只读公开榜单页面，不登录、不带账号信息。
 * 页面上的名次就是官方排序，直接照抄，不做任何推算。
 * 频率：20 分钟内不重复抓取；抓取失败保留上一次结果。
 *
 * 用法：
 *   node scripts/iqiyi-rank.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OUT = path.resolve(process.cwd(), 'iqiyi-rank.json');
const BOARD_URL = 'https://www.iqiyi.com/ranks1PCA/6/0';
const WATCH = ['宇宙闪烁请注意'];
const TTL = 20 * 60 * 1000;
const MAX = 20;

async function get(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'zh-CN,zh;q=0.9'
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

function parse(html) {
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

function readExisting() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch (e) {
    return null;
  }
}

async function main() {
  const prev = readExisting();
  if (prev && prev.updatedAt && Date.now() - Date.parse(prev.updatedAt) < TTL) {
    console.log('榜单在 20 分钟窗口内，跳过');
    return;
  }
  try {
    const res = await get(BOARD_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const items = parse(await res.text());
    if (items.length < 5) throw new Error('解析到的条目过少');
    const payload = {
      updatedAt: new Date().toISOString(),
      board: '综艺 · 热播榜',
      sourceUrl: BOARD_URL,
      items,
      watched: {}
    };
    for (const name of WATCH) {
      const hit = items.find((item) => item.title.indexOf(name) >= 0);
      if (hit) payload.watched[name] = hit.rank;
    }
    fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
    console.log('wrote ' + OUT + ' items=' + items.length);
  } catch (e) {
    if (prev) {
      console.error('榜单抓取失败，保留上一次结果：' + e.message);
    } else {
      console.error('榜单抓取失败：' + e.message);
      process.exitCode = 1;
    }
  }
}

main();
