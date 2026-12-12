#!/usr/bin/env node
/**
 * 统一数据采集：一次运行按“到期时间”决定跑哪些来源，
 * 单个来源失败不影响其他来源，最后交给工作流一次性提交。
 *
 * 调度：cron-keeper 每 5 分钟派发本工作流一次。
 * 频率：爱奇艺热度/弹幕/评论约 10 分钟一次（记实际时间）、热搜/实时上升 10 分钟、芒果弹幕/评论 10 分钟、
 *       微博套件/反黑/抖音主页 30 分钟、
 *       抖音话题 1 小时、正片热度跟随播出窗口、歌曲每日、每日记录每日 00:00（北京时间）。
 *
 * 用法：
 *   node scripts/collect-sync.mjs            # 只跑到期的来源
 *   node scripts/collect-sync.mjs --force    # 所有来源各跑一次（手动排查用）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const FORCE = process.argv.includes('--force');
const ONLY_IQIYI = process.argv.includes('--only-iqiyi');
const SKIP_IQIYI = process.argv.includes('--skip-iqiyi');
const now = new Date();
const min = now.getUTCMinutes();
const hour = now.getUTCHours();
const failures = [];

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

function run(name, script, args = [], timeoutSec = 180) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = spawnSync('timeout', [String(timeoutSec), process.execPath, script, ...args], { stdio: 'inherit' });
    if (res.status === 0) {
      console.log('[ok] ' + name);
      return true;
    }
    console.log('[fail] ' + name + ' attempt ' + attempt + ' status=' + res.status);
    if (attempt < 2) spawnSync('sleep', ['12']);
  }
  failures.push(name);
  return false;
}

// 微博套件同时刷新 hotsearch/rising/douyin/爱奇艺/芒果/榜单/猫眼/第三方，必须一起跑，保证同一时刻快照。
const suiteDue = FORCE || ageMin('weibo.json', ['meta.checked_at']) > 25;
const hotDue = FORCE || ageMin('hotsearch.json', ['meta.checked_at']) > 9;
const profileDue = FORCE || ageMin('douyin-profile.json', ['meta.checked_at']) > 29;
const topicDue = FORCE || ageMin('topic-plays.json', ['meta.last_ok_at', 'meta.updated_at']) > 50;
const musicDue = FORCE || (hour >= 20 && ageMin('music-platforms.json', ['meta.updated_at']) > 23 * 60);
const dailyDue = FORCE || (hour >= 16 && ageMin('daily-record.json', ['updatedAt']) > 23 * 60);
const maoyanVarietyDue = FORCE || ageMin('maoyan-variety.json', ['meta.checked_at']) > 6 * 60;
const taskProgressDue = FORCE || ((min % 10) < 5 && ageMin('task-progress.json', ['updatedAt']) > 4);
const mangoDue = FORCE || ageMin('mango-metrics.json', ['updatedAt']) > 4;

console.log('[start] ' + now.toISOString() + ' suite=' + suiteDue + ' mango=' + mangoDue + ' profile=' + profileDue + ' topic=' + topicDue + ' music=' + musicDue + ' daily=' + dailyDue + ' maoyanVariety=' + maoyanVarietyDue + ' taskProgress=' + taskProgressDue);

// 每次都跑：热度（每个十分钟窗口前半段采一次）、正片热度（脚本自身识别播出窗口）。
if (!SKIP_IQIYI) {
  run('heat', 'scripts/iqiyi-heat.mjs', [], 120);
  run('broadcast', 'scripts/broadcast-heat.mjs', [], 120);

  // 爱奇艺弹幕/评论：紧随热度先跑，保证同一轮的弹幕/评论和热度落在同一分钟。
  // 脚本在每个十分钟窗口的前半段采一次（单次只取 1 个分片 + 1 个批量评论）。
  run('iqiyi-metrics', 'scripts/iqiyi-metrics.mjs', [], 600);

  // 任务进度（目标值）：和爱奇艺同一批提交，时间戳落在整十分开头的几分钟内。
  if (taskProgressDue) run('task-progress', 'scripts/task-metrics.mjs', [], 420);

  // 前置任务跑完就退出，让工作流先把这批数据提交、部署出去，不等后面的重来源。
  if (ONLY_IQIYI) {
    if (failures.length) {
      console.log('[done] iqiyi failures: ' + failures.join(', '));
      process.exit(1);
    }
    console.log('[done] iqiyi only');
    process.exit(0);
  }
}

// 热搜/实时上升独立于微博套件，10 分钟内没有更新就刷新，保证榜单时效。
if (hotDue) {
  run('hotsearch', 'scripts/hotsearch-snapshot.mjs', [], 120);
  run('rising', 'scripts/rising-hot-snapshot.mjs', [], 120);
}

// 抖音主页作品数：微博来信页的「已同步」时间依赖它，30 分钟刷新一次。
if (profileDue) run('douyin-profile', 'scripts/douyin-profile.mjs', [], 120);

if (suiteDue) {
  run('weibo', 'scripts/weibo-snapshot.mjs', [], 240);
  run('douyin', 'scripts/douyin-hot-snapshot.mjs', [], 180);
  run('iqiyi-rank', 'scripts/iqiyi-rank.mjs', [], 180);
  run('maoyan', 'scripts/maoyan-heat.mjs', [], 240);
  run('third-party', 'scripts/third-party.mjs', [], 120);
  run('antiblack', 'scripts/antiblack-snapshot.mjs', [], 120);
}

if (maoyanVarietyDue) run('maoyan-variety', 'scripts/maoyan-variety-snapshot.mjs', [], 180);
// 芒果弹幕/评论：每轮调度都检查（脚本内部按 10 分钟窗口各自节流）。
// 新上线 36 小时内弹幕与评论同窗口刷新，其余弹幕仍按 6 小时抽样。
if (mangoDue) run('mango', 'scripts/mango-metrics.mjs', [], 300);
run('selected-hot', 'scripts/selected-hotsearch.mjs', [], 60);
if (topicDue) run('topic-plays', 'scripts/topic-plays-snapshot.mjs', [], 240);
if (musicDue) run('music', 'scripts/music-platforms.mjs', ['--verbose'], 600);
if (dailyDue) run('daily-record', 'scripts/daily-record.mjs', [], 240);

if (failures.length) {
  console.log('[done] failures: ' + failures.join(', '));
  process.exit(1);
}
console.log('[done] all selected sources ok');
