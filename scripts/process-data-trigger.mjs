#!/usr/bin/env node
/**
 * 处理管理页「立即执行」写入 Supabase site_config.data_trigger 的请求队列。
 *
 * 队列格式：{ requests: [{ id, workflow, inputs, label, source, at, by }] }
 * 兼容旧格式：{ id, workflow, inputs, label, at, by }（视为单条请求）。
 *
 * 由 sync-collect 的 commit 作业每 5 分钟调用一次：
 *   → 读队列 → 跳过 data-trigger-state.json 里 handled_ids 已处理的请求
 *   → 其余用 GITHUB_TOKEN 逐个派发 workflow
 *   → 把已派发的 id 写回状态文件，随本轮提交。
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
const MAX_PER_RUN = 10;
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

function normalizeQueue(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value.requests)) {
    return value.requests.filter((item) => item && item.id && item.workflow);
  }
  if (value.id && value.workflow) return [value];
  return [];
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { last_id: '', handled_ids: [] };
    const handled = Array.isArray(parsed.handled_ids) ? parsed.handled_ids.map(String) : [];
    if (parsed.last_id) handled.push(String(parsed.last_id));
    return {
      last_id: String(parsed.last_id || ''),
      handled_ids: Array.from(new Set(handled)),
      workflow: parsed.workflow || '',
      inputs: parsed.inputs || {},
      label: parsed.label || '',
      requested_at: parsed.requested_at || null,
      handled_at: parsed.handled_at || null
    };
  } catch (e) {
    return { last_id: '', handled_ids: [] };
  }
}

async function dispatch(workflow, inputs) {
  if (!/^[a-zA-Z0-9._-]+\.ya?ml$/.test(workflow)) throw new Error('非法 workflow: ' + workflow);
  const payload = {};
  Object.keys(inputs && typeof inputs === 'object' ? inputs : {}).forEach((k) => {
    if (/^[a-zA-Z0-9_]+$/.test(k)) payload[k] = String(inputs[k]);
  });
  const res = await fetch('https://api.github.com/repos/' + REPO + '/actions/workflows/' + workflow + '/dispatches', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'manyue-data-trigger'
    },
    body: JSON.stringify({ ref: 'main', inputs: payload })
  });
  if (res.status !== 204) {
    const text = await res.text().catch(() => '');
    throw new Error('派发 ' + workflow + ' 失败 HTTP ' + res.status + ' ' + String(text).slice(0, 200));
  }
  return payload;
}

async function main() {
  if (!TOKEN) throw new Error('缺少 GH_TOKEN');
  const { url, key } = readSupabase();
  if (!url || !key) throw new Error('supabase-config.js 缺少 URL 或 anon key');
  const res = await fetch(url + '/rest/v1/site_config?select=key,value,updated_at&key=eq.data_trigger', {
    headers: { apikey: key, accept: 'application/json' }
  });
  if (!res.ok) throw new Error('读取触发队列失败 HTTP ' + res.status);
  const rows = await res.json();
  const requests = normalizeQueue(rows && rows[0] && rows[0].value);
  if (!requests.length) {
    log('队列为空');
    return;
  }
  const state = readState();
  const handled = new Set(state.handled_ids.concat(state.last_id ? [state.last_id] : []));
  const pending = requests.filter((item) => !handled.has(String(item.id)));
  if (!pending.length) {
    log('队列里的请求都已处理过');
    return;
  }
  log('待派发', pending.length, '条');
  let lastHandled = null;
  const failures = [];
  for (const request of pending.slice(0, MAX_PER_RUN)) {
    const id = String(request.id);
    const workflow = String(request.workflow);
    try {
      const payload = await dispatch(workflow, request.inputs);
      handled.add(id);
      lastHandled = {
        id: id,
        workflow: workflow,
        inputs: payload,
        label: String(request.label || ''),
        requested_at: request.at || null,
        handled_at: new Date().toISOString()
      };
      log('已派发', workflow, JSON.stringify(payload), 'request', id);
    } catch (e) {
      failures.push(id + ': ' + (e && e.message ? e.message : e));
      console.error('[data-trigger] 派发失败', id, e && e.message ? e.message : e);
    }
  }
  if (lastHandled) {
    const next = {
      last_id: lastHandled.id,
      handled_ids: Array.from(handled).slice(-100),
      workflow: lastHandled.workflow,
      inputs: lastHandled.inputs,
      label: lastHandled.label,
      requested_at: lastHandled.requested_at,
      handled_at: lastHandled.handled_at
    };
    fs.writeFileSync(STATE, JSON.stringify(next, null, 2) + '\n');
  }
  if (failures.length) throw new Error('部分请求派发失败：' + failures.join(' | '));
}

main().catch((e) => {
  console.error('[data-trigger] failed:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
