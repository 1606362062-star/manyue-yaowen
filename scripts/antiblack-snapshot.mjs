// 把 Supabase 反黑表的公开内容同步到 antiblack.json。
// 作用：访客网络访问不到 Supabase 时，页面回退读到的是最新条目，而不是空列表。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'antiblack.json');

function readConfig() {
  const text = fs.readFileSync(path.join(ROOT, 'supabase-config.js'), 'utf8');
  const url = (text.match(/SUPABASE_URL\s*=\s*'([^']+)'/) || [])[1] || '';
  const key = (text.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/) || [])[1] || '';
  return { url: url.replace(/\/+$/, ''), key };
}

async function main() {
  const { url, key } = readConfig();
  if (!url || !key) {
    console.log('supabase not configured; skip');
    return;
  }
  const base = url + '/rest/v1/antiblack_tasks?select=id,title,platform,url,note,created_at'
    + '&order=created_at.desc&limit=200';
  const withImage = url + '/rest/v1/antiblack_tasks?select=id,title,platform,url,note,image_url,created_at'
    + '&order=created_at.desc&limit=200';
  let response = await fetch(withImage, { headers: { apikey: key } });
  if (response.status === 400) {
    // 还没执行配图迁移时，image_url 字段不存在，退回基础字段
    response = await fetch(base, { headers: { apikey: key } });
  }
  if (!response.ok) {
    console.log('read failed HTTP ' + response.status + '; keep existing fallback');
    return;
  }
  const rows = await response.json();
  if (!Array.isArray(rows)) {
    console.log('unexpected payload; keep existing fallback');
    return;
  }
  const items = rows.map((row) => ({
    id: row.id || '',
    title: row.title != null ? String(row.title) : '',
    platform: row.platform != null ? String(row.platform) : '',
    url: row.url != null ? String(row.url) : '',
    note: row.note != null ? String(row.note) : '',
    image_url: row.image_url != null ? String(row.image_url) : '',
    created_at: row.created_at != null ? String(row.created_at) : ''
  })).filter((item) => item.title);

  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
  const prevItems = previous && Array.isArray(previous.items) ? previous.items : null;

  if (prevItems && items.length === 0) {
    console.log('remote returned 0 items; keep existing fallback');
    return;
  }
  if (prevItems && JSON.stringify(prevItems) === JSON.stringify(items)) {
    console.log('no change');
    return;
  }

  const file = {
    meta: {
      updated_at: new Date().toISOString(),
      note: '由 Supabase 公开表自动同步的兜底副本；页面优先读 Supabase，读取失败时回退到本文件。'
    },
    items
  };
  fs.writeFileSync(OUT, JSON.stringify(file, null, 2) + '\n');
  console.log('antiblack fallback updated:', items.length, 'items');
}

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exitCode = 1;
});
