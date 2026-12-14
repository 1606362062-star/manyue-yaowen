#!/usr/bin/env node
/**
 * 生成可部署到 Netlify / Cloudflare Pages 等静态托管的 dist 目录。
 * 只包含页面、数据快照和前端资源，不带 scripts、supabase、.github。
 *
 * 用法：
 *   node scripts/build-static.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'dist');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

function copy(name) {
  const src = path.resolve(ROOT, name);
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, path.resolve(OUT, name), { recursive: true });
}

copy('index.html');
copy('run-sql.html');
copy('admin.html');
copy('assets');

for (const name of fs.readdirSync(ROOT)) {
  if (!/\.(json|csv|js|png|jpg|jpeg|webp|svg|ico|txt|webmanifest)$/i.test(name)) continue;
  const src = path.resolve(ROOT, name);
  if (fs.statSync(src).isFile()) copy(name);
}

console.log('[static] built dist');
