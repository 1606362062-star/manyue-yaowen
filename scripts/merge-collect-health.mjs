#!/usr/bin/env node
/**
 * 合并各采集组的运行状态，生成 collect-health.json。
 *
 * 输入：.collect-status/<group>.json（由 collect-sync.mjs 或 fallback 写入）
 * 输出：collect-health.json
 *
 * 字段：
 *   source                 来源 ID
 *   last_success_at        最近一次成功时间（ISO）
 *   last_attempt_at        最近一次尝试时间（ISO）
 *   consecutive_failures   连续失败次数
 *   last_error             最近一次失败摘要；成功后清空
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const HEALTH = path.resolve(ROOT, 'collect-health.json');
const STATUS_DIR = path.resolve(ROOT, '.collect-status');
const args = process.argv.slice(2);
const groupsArg = (args.find((a) => a.startsWith('--groups=')) || '').slice('--groups='.length);
const EXPECTED_GROUPS = groupsArg ? groupsArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
const skippedArg = (args.find((a) => a.startsWith('--skipped=')) || '').slice('--skipped='.length);
const SKIPPED_GROUPS = new Set(skippedArg ? skippedArg.split(',').map((s) => s.trim()).filter(Boolean) : []);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function summarize(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 300);
}

const health = readJson(HEALTH, {});
health.updated_at = nowIso();
if (!health.sources || typeof health.sources !== 'object' || Array.isArray(health.sources)) {
  health.sources = {};
}

function mergeSource(entry) {
  const source = summarize(entry && entry.source);
  if (!source) return;
  const previous = health.sources[source] || {};
  const ok = !!(entry && entry.ok);
  const attemptAt = (entry && entry.attempt_at) || nowIso();
  health.sources[source] = {
    source,
    last_success_at: ok ? attemptAt : (previous.last_success_at || null),
    last_attempt_at: attemptAt,
    consecutive_failures: ok ? 0 : (Number(previous.consecutive_failures) || 0) + 1,
    last_error: ok ? null : (summarize(entry && entry.error) || 'unknown error')
  };
}

const seenGroups = new Set();
if (fs.existsSync(STATUS_DIR)) {
  for (const file of fs.readdirSync(STATUS_DIR).filter((name) => name.endsWith('.json')).sort()) {
    const status = readJson(path.join(STATUS_DIR, file), null);
    if (!status || !Array.isArray(status.sources)) continue;
    const group = summarize(status.group || file.replace(/\.json$/, ''));
    if (!group) continue;
    seenGroups.add(group);
    // 正常状态文件到达后，清掉上一轮“整组失败”的合成条目。
    if (!status.fatal) delete health.sources['group:' + group];
    for (const source of status.sources) mergeSource(source);
  }
}

for (const group of EXPECTED_GROUPS) {
  if (seenGroups.has(group)) continue;
  // 超过等待上限未就绪的组：本轮不写数据、保留上一版文件，下一轮自然补齐。
  // 这不计入连续失败，真实失败由 workflow 运行结果和 watchdog 负责。
  if (SKIPPED_GROUPS.has(group)) continue;
  mergeSource({
    source: 'group:' + group,
    ok: false,
    attempt_at: nowIso(),
    error: '未收到该组状态文件（作业可能在上传前失败）'
  });
}

health.skipped_groups = [...SKIPPED_GROUPS].filter((group) => EXPECTED_GROUPS.includes(group)).sort();

health.sources = Object.fromEntries(
  Object.entries(health.sources).sort(([a], [b]) => a.localeCompare(b))
);

fs.writeFileSync(HEALTH, JSON.stringify(health, null, 2) + '\n');

const total = Object.keys(health.sources).length;
const failed = Object.values(health.sources).filter((s) => (Number(s.consecutive_failures) || 0) > 0).length;
console.log('[health] updated_at=' + health.updated_at + ' sources=' + total + ' failing=' + failed +
  ' skipped=' + (health.skipped_groups.join(',') || 'none'));
