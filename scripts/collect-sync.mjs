#!/usr/bin/env node
/**
 * 分组数据采集：按 --group 只跑某一组来源，各组由工作流的并行任务分别执行，
 * 互不阻塞；单个来源失败不影响同组其他来源，也不影响其他组。
 *
 * 调度：cron-keeper 每 5 分钟派发一次 sync-collect，工作流里 5 组并行。
 * 分组与频率：
 *   iqiyi  爱奇艺热度/弹幕/评论 + 任务进度   每个十分钟窗口前半段采一次（约 10 分钟）
 *   hot    热搜/实时上升/精选热搜            10 分钟
 *   mango  芒果弹幕/评论 + 猫眼综艺热度      10 分钟 / 6 小时（脚本内部判定）
 *   weibo  微博套件/抖音/榜单/猫眼/第三方/反黑 30 分钟
 *   misc   抖音话题/音乐/每日记录            1 小时 / 每日
 *
 * 用法：
 *   node scripts/collect-sync.mjs --group=iqiyi
 *   node scripts/collect-sync.mjs --group=all --force   # 手动全跑一遍
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FORCE = process.argv.includes('--force');
const GROUP = (process.argv.find((a) => a.startsWith('--group=')) || '--group=all').slice('--group='.length);
const inGroup = (name) => GROUP === 'all' || GROUP === name;
const now = new Date();
const min = now.getUTCMinutes();
const hour = now.getUTCHours();
const failures = [];
const sourceResults = [];
const STATUS_DIR = path.resolve(process.cwd(), '.collect-status');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function stampOf(file, paths) {
  const data = readJson(file);
  if (!data) return 0;
  for (const p of paths) {
    const value = p.split('.').reduce((obj, key) => (obj && obj[key] !== undefined ? obj[key] : undefined), data);
    const t = value ? Date.parse(value) : NaN;
    if (isFinite(t)) return t;
  }
  return 0;
}

function ageMin(file, paths) {
  const t = stampOf(file, paths);
  return t ? (Date.now() - t) / 60000 : Infinity;
}

function bjDay(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function summarize(value) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.slice(0, 300);
}

function recordSource(name, ok, error, attemptAt) {
  sourceResults.push({
    source: name,
    ok,
    attempt_at: attemptAt,
    error: ok ? null : (summarize(error) || 'failed')
  });
}

function writeStatus() {
  try {
    fs.mkdirSync(STATUS_DIR, { recursive: true });
    const payload = {
      group: GROUP,
      attempted_at: new Date().toISOString(),
      fatal: false,
      sources: sourceResults
    };
    fs.writeFileSync(path.join(STATUS_DIR, GROUP + '.json'), JSON.stringify(payload, null, 2) + '\n');
    console.log('[status] wrote ' + GROUP + '.json sources=' + sourceResults.length);
  } catch (e) {
    console.log('[status] write failed: ' + e.message);
  }
}

function run(name, script, args = [], timeoutSec = 180) {
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const attemptAt = new Date().toISOString();
    const res = spawnSync('timeout', [String(timeoutSec), process.execPath, script, ...args], {
      stdio: ['ignore', 'inherit', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024
    });
    if (res.status === 0) {
      console.log('[ok] ' + name);
      recordSource(name, true, null, attemptAt);
      return true;
    }
    lastError = summarize(res.stderr) || ('exit ' + res.status);
    console.log('[fail] ' + name + ' attempt ' + attempt + ' status=' + res.status);
    if (lastError) console.log('[error] ' + name + ': ' + lastError);
    if (attempt < 2) spawnSync('sleep', ['12']);
  }
  failures.push(name);
  recordSource(name, false, lastError, new Date().toISOString());
  return false;
}

const suiteDue = FORCE || ageMin('weibo.json', ['meta.checked_at']) > 25;
const hotDue = FORCE || ageMin('hotsearch.json', ['meta.checked_at']) > 9;
const profileDue = FORCE || ageMin('douyin-profile.json', ['meta.checked_at']) > 29;
const topicDue = FORCE || ageMin('topic-plays.json', ['meta.last_ok_at', 'meta.updated_at']) > 50;
const musicDue = FORCE || (hour >= 20 && ageMin('music-platforms.json', ['meta.updated_at']) > 23 * 60);
const dailyRecord = readJson('daily-record.json');
const dailyDue = FORCE || (hour >= 16 && (!dailyRecord || dailyRecord.date !== bjDay(now)));
const maoyanVarietyDue = FORCE || ageMin('maoyan-variety.json', ['meta.checked_at']) > 6 * 60;
const taskProgressDue = FORCE || ((min % 10) < 5 && ageMin('task-progress.json', ['updatedAt']) > 4);
const mangoDue = FORCE || ageMin('mango-metrics.json', ['updatedAt']) > 4;

console.log('[start] ' + now.toISOString() + ' group=' + GROUP + ' suite=' + suiteDue + ' mango=' + mangoDue + ' profile=' + profileDue + ' topic=' + topicDue + ' music=' + musicDue + ' daily=' + dailyDue + ' maoyanVariety=' + maoyanVarietyDue + ' taskProgress=' + taskProgressDue);

if (inGroup('iqiyi')) {
  // 热度（每个十分钟窗口前半段采一次）、正片热度（脚本自身识别播出窗口）。
  run('heat', 'scripts/iqiyi-heat.mjs', [], 120);
  run('broadcast', 'scripts/broadcast-heat.mjs', [], 120);
  // 弹幕/评论紧随热度，保证同一条数据落在同一分钟。
  run('iqiyi-metrics', 'scripts/iqiyi-metrics.mjs', [], 600);
  // 任务进度（目标值）跟爱奇艺同一批提交。
  if (taskProgressDue) run('task-progress', 'scripts/task-metrics.mjs', [], 420);
}

if (inGroup('hot')) {
  // 热搜/实时上升独立于微博套件，10 分钟内没有更新就刷新。
  if (hotDue) {
    run('hotsearch', 'scripts/hotsearch-snapshot.mjs', [], 120);
    run('rising', 'scripts/rising-hot-snapshot.mjs', [], 120);
  }
  run('selected-hot', 'scripts/selected-hotsearch.mjs', [], 60);
}

if (inGroup('weibo')) {
  // 抖音主页作品数：微博来信页的「已同步」时间依赖它，30 分钟刷新一次。
  if (profileDue) run('douyin-profile', 'scripts/douyin-profile.mjs', [], 120);
  // 微博套件同时刷新热搜/抖音/榜单/猫眼/第三方/反黑，必须一起跑，保证同一时刻快照。
  if (suiteDue) {
    run('weibo', 'scripts/weibo-snapshot.mjs', [], 240);
    run('douyin', 'scripts/douyin-hot-snapshot.mjs', [], 180);
    run('iqiyi-rank', 'scripts/iqiyi-rank.mjs', [], 180);
    run('maoyan', 'scripts/maoyan-heat.mjs', [], 240);
    run('third-party', 'scripts/third-party.mjs', [], 120);
    run('antiblack', 'scripts/antiblack-snapshot.mjs', [], 120);
  }
}

if (inGroup('mango')) {
  if (maoyanVarietyDue) run('maoyan-variety', 'scripts/maoyan-variety-snapshot.mjs', [], 180);
  // 芒果弹幕/评论：脚本内部按 10 分钟窗口各自节流。
  if (mangoDue) run('mango', 'scripts/mango-metrics.mjs', [], 300);
}

if (inGroup('misc')) {
  if (topicDue) run('topic-plays', 'scripts/topic-plays-snapshot.mjs', [], 240);
  if (musicDue) run('music', 'scripts/music-platforms.mjs', ['--verbose'], 600);
  if (dailyDue) run('daily', 'scripts/daily-record.mjs', [], 240);
}

writeStatus();
if (failures.length) {
  console.log('[done] failures: ' + failures.join(', '));
  process.exit(1);
}
console.log('[done] ' + GROUP + ' ok');
