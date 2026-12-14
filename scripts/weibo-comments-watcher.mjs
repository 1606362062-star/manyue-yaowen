#!/usr/bin/env node
/**
 * 微博评论提取的专用长驻任务。
 *
 * 独立于 sync-collect 的 5 分钟数据队列：这里每 3 秒轮询 Supabase
 * site_config.weibo_comments_task，发现新请求后立刻在当前 runner 内运行
 * scripts/weibo-comments.mjs，并把结果提交到 weibo-comments.json。
 * 页面直接轮询结果文件，通常几十秒内可见。
 *
 * 不读写 data_trigger / data-trigger-state.json，也不碰其他采集数据。
 * 请求队列是公开可读的，写入由管理页/主页用管理员登录态完成。
 *
 * 用法（workflow 内自动执行）：
 *   WATCH_MINUTES=330 node scripts/weibo-comments-watcher.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const CFG_PATH = path.join(ROOT, 'supabase-config.js');
const RESULT_PATH = path.join(ROOT, 'weibo-comments.json');
const QUEUE_KEY = 'weibo_comments_task';
const POLL_MS = 3000;
const WATCH_MINUTES = Math.max(1, Number(process.env.WATCH_MINUTES) || 330);
const END_AT = Date.now() + WATCH_MINUTES * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...parts) => console.log('[wb-watcher]', ...parts);

function readConfig() {
  try {
    const text = fs.readFileSync(CFG_PATH, 'utf8');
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
    return value.requests.filter((item) => item && item.id && item.inputs);
  }
  if (value.id && value.inputs) return [value];
  return [];
}

function readHandled() {
  try {
    const file = JSON.parse(fs.readFileSync(RESULT_PATH, 'utf8'));
    const ids = new Set(Object.keys(file.results || {}).map(String));
    (Array.isArray(file.handled) ? file.handled : []).forEach((id) => ids.add(String(id)));
    return ids;
  } catch (e) {
    return new Set();
  }
}

async function fetchQueue(cfg) {
  const res = await fetch(cfg.url + '/rest/v1/site_config?select=key,value&key=eq.' + QUEUE_KEY, {
    headers: { apikey: cfg.key, accept: 'application/json' },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error('queue HTTP ' + res.status);
  const rows = await res.json();
  return normalizeQueue(rows && rows[0] && rows[0].value);
}

function processRequest(request, cfg) {
  const inputs = request.inputs || {};
  const id = String(request.id);
  log('process', id, inputs.url, 'keywords=' + String(inputs.keywords || ''));
  const env = Object.assign({}, process.env, {
    WB_REQUEST_ID: id,
    WB_URL: String(inputs.url || ''),
    WB_KEYWORDS: String(inputs.keywords || ''),
    WB_MAX: String(inputs.max || '20'),
    WB_OUT: RESULT_PATH
  });
  const extracted = spawnSync(process.execPath, ['scripts/weibo-comments.mjs'], {
    cwd: ROOT,
    env,
    stdio: 'inherit'
  });
  if (extracted.error) throw extracted.error;
  if (extracted.status !== 0) log('extract exit', extracted.status);
  const committed = spawnSync('bash', ['scripts/commit-data.sh', 'weibo-comments.json'], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit'
  });
  if (committed.error) throw committed.error;
  if (committed.status !== 0) throw new Error('commit failed with exit ' + committed.status);
  log('done', id);
}

async function main() {
  const cfg = readConfig();
  if (!cfg.url || !cfg.key) throw new Error('supabase-config.js 缺少 URL 或 anon key');
  log('started; poll', POLL_MS, 'ms; window', WATCH_MINUTES, 'min');
  let lastError = '';
  while (Date.now() < END_AT) {
    let queue = [];
    try {
      queue = await fetchQueue(cfg);
      lastError = '';
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      if (message !== lastError) log('queue read failed:', message);
      lastError = message;
    }
    if (queue.length) {
      const handled = readHandled();
      const pending = queue
        .filter((request) => request.inputs && request.inputs.url && !handled.has(String(request.id)))
        .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
      for (const request of pending) {
        if (Date.now() >= END_AT) break;
        if (readHandled().has(String(request.id))) continue;
        try {
          processRequest(request, cfg);
        } catch (e) {
          log('process failed', request.id, e && e.message ? e.message : e);
          throw e;
        }
      }
    }
    await sleep(POLL_MS);
  }
  log('watch window ended');
}

main().catch((e) => {
  console.error('[wb-watcher] fatal:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
