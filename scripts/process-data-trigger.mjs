#!/usr/bin/env node
/**
 * 处理管理页「立即执行」写入 Supabase site_config.data_trigger 的请求。
 *
 * 由 sync-collect 的 commit 作业每 5 分钟调用一次：
 *   读 Supabase 里的触发请求 → 与 data-trigger-state.json 的 last_id 比较
 *   → 未处理则用 GITHUB_TOKEN 派发对应 workflow → 写状态文件并随本轮提交。
 *
 * 用法（workflow 内自动执行）：
 *   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/process-data-trigger.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const STATE = path.resolve(ROOT, 'data-trigger-state.json');
const CFG = path.resolve(ROOT, 'supabase-config.js');
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.GITHUB_REPOSITORY || '1606362062-star/manyue-yaowen';
const log = (...parts) => console.log('[data-trigger]', ...parts);

function readSupabase() {
  try {
    const text = fs.readFileSync(CFG, 'utf8');
    return {
      url: ((text.match(/SUPABASE_URL\s*=\s*'([^']+)'/) || [])[1] || '').replace(/\/+$/, ''),
      key: (text.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/) || [])[1] || ''
    };
  } catch (e) {
    return { url: '', key: '' };
  }
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : { last_id: '' };
  } catch (e) {
    return { last_id: '' };
  }
}

async function main() {
  if (!TOKEN) throw new Error('缺少 GH_TOKEN');
  const { url, key } = readSupabase();
  if (!url || !key) throw new Error('supabase-config.js 缺少 URL 或 anon key');
  const res = await fetch(url + '/rest/v1/site_config?select=key,value,updated_at&key=eq.data_trigger', {
    headers: { apikey: key, Authorization: 'Bearer ' + key, accept: 'application/json' }
  });
  if (!res.ok) throw new Error('读取触发队列失败 HTTP ' + res.status);
  const rows = await res.json();
  const trigger = rows && rows[0] && rows[0].value;
  if (!trigger || !trigger.id || !trigger.workflow) {
    log('没有待处理的触发请求');
    return;
  }
  const state = readState();
  if (String(state.last_id || '') === String(trigger.id)) {
    log('该请求已处理过', trigger.id);
    return;
  }
  const workflow = String(trigger.workflow);
  if (!/^[a-zA-Z0-9._-]+\.ya?ml$/.test(workflow)) throw new Error('非法 workflow: ' + workflow);
  const inputs = {};
  Object.keys(trigger.inputs && typeof trigger.inputs === 'object' ? trigger.inputs : {}).forEach((k) => {
    if (/^[a-zA-Z0-9_]+$/.test(k)) inputs[k] = String(trigger.inputs[k]);
  });
  const dispatch = await fetch('https://api.github.com/repos/' + REPO + '/actions/workflows/' + workflow + '/dispatches', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'manyue-data-trigger'
    },
    body: JSON.stringify({ ref: 'main', inputs })
  });
  if (dispatch.status !== 204) {
    const text = await dispatch.text().catch(() => '');
    throw new Error('派发 ' + workflow + ' 失败 HTTP ' + dispatch.status + ' ' + String(text).slice(0, 200));
  }
  const next = {
    last_id: String(trigger.id),
    workflow,
    inputs,
    label: String(trigger.label || ''),
    requested_at: trigger.at || null,
    handled_at: new Date().toISOString()
  };
  // 压进一行更好读？保留缩进方便排查。
  fs.writeFileSync(STATE, JSON.stringify(next, null, 2) + '\n');
  log('已派发', workflow, JSON.stringify(inputs), 'request', trigger.id);
}

main().catch((e) => {
  console.error('[data-trigger] failed:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
