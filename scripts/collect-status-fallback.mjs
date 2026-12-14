#!/usr/bin/env node
/**
 * 采集作业在写出源级状态前就失败时的兜底状态。
 * 只为当前组写一条合成失败记录，不伪造任何数据文件。
 */
import fs from 'node:fs';
import path from 'node:path';

const group = String(process.argv[2] || 'unknown').trim() || 'unknown';
const dir = path.resolve(process.cwd(), '.collect-status');
const file = path.join(dir, group + '.json');

fs.mkdirSync(dir, { recursive: true });
if (fs.existsSync(file)) {
  console.log('[status] exists: ' + file);
  process.exit(0);
}

const at = new Date().toISOString();
const payload = {
  group,
  attempted_at: at,
  fatal: true,
  sources: [
    {
      source: 'group:' + group,
      ok: false,
      attempt_at: at,
      error: '采集作业在写出来源状态前失败'
    }
  ]
};

fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
console.log('[status] fallback written: ' + file);
