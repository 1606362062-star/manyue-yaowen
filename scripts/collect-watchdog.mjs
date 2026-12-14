#!/usr/bin/env node
/**
 * 采集 watchdog：检查最近 1 小时采集 workflow 失败、sync-collect 断档和
 * collect-health.json 中的连续失败/超期来源。
 *
 * 有异常时创建或更新带 collect-alert 标签的 Issue；恢复后自动关闭并留说明。
 * 同一问题状态不重复评论，避免每 30 分钟刷屏。
 *
 * 用法：
 *   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/collect-watchdog.mjs
 *   ... --dry-run   # 只打印，不写 Issue
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY || '';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const DRY = process.argv.includes('--dry-run');
const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const LABEL = 'collect-alert';

if (!REPO) {
  console.error('GITHUB_REPOSITORY is required');
  process.exit(1);
}

const EXPECTED_MIN = {
  heat: 10,
  broadcast: 10,
  'iqiyi-metrics': 10,
  'task-progress': 10,
  hotsearch: 10,
  rising: 10,
  'selected-hot': 10,
  'douyin-profile': 30,
  weibo: 30,
  douyin: 30,
  'iqiyi-rank': 30,
  maoyan: 30,
  'third-party': 30,
  antiblack: 30,
  'maoyan-variety': 360,
  mango: 10,
  'topic-plays': 60,
  music: 1440,
  daily: 1440
};

function iso(ms) {
  return new Date(ms).toISOString();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function ageMin(isoText) {
  const t = Date.parse(isoText || '');
  return isFinite(t) ? (NOW - t) / 60000 : Infinity;
}

function baseName(file) {
  return String(file || '').split('/').pop();
}

function isWatchedWorkflow(file) {
  const name = baseName(file);
  if (name === 'collect-watchdog.yml') return false;
  return (
    name === 'sync-collect.yml' ||
    name === 'maoyan-events.yml' ||
    name === 'xhs-rank.yml' ||
    /^collect-.+\.ya?ml$/.test(name)
  );
}

async function api(path, options = {}) {
  const res = await fetch(API + path, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  if (!res.ok) {
    const err = new Error('GitHub API ' + res.status + ' ' + path + ': ' + String(text).slice(0, 300));
    err.status = res.status;
    throw err;
  }
  return body;
}

function problem(code, text) {
  return { code, text };
}

function buildProblems(runs, health, workflowRuns) {
  const problems = [];
  const watched = new Map();

  for (const run of runs) {
    if (!isWatchedWorkflow(run.path)) continue;
    if (run.status !== 'completed') continue;
    const created = Date.parse(run.created_at || '');
    if (!isFinite(created) || NOW - created > 2 * HOUR) continue;
    const previous = watched.get(run.path);
    if (!previous || created > previous.createdMs) {
      watched.set(run.path, { ...run, createdMs: created });
    }
  }

  for (const [path, run] of watched) {
    const created = Date.parse(run.created_at || '');
    if (run.conclusion === 'failure' && NOW - created <= HOUR) {
      problems.push(problem(
        'run:' + path + ':failure',
        'workflow 失败：' + baseName(path) + '（' + run.html_url + '，' + run.created_at + '）'
      ));
    }
  }

  // sync-collect 预期 5 分钟一轮，15 分钟没有任何成功即视为断档。
  const syncRuns = (workflowRuns.sync || [])
    .filter((r) => r.status === 'completed' && r.conclusion === 'success')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  if (syncRuns.length) {
    const last = syncRuns[0];
    if (ageMin(last.created_at) > 15) {
      problems.push(problem(
        'stale:sync-collect',
        'sync-collect 已 ' + Math.round(ageMin(last.created_at)) + ' 分钟没有成功（预期 5 分钟，阈值 15 分钟）'
      ));
    }
  } else {
    problems.push(problem('stale:sync-collect', '最近没有成功的 sync-collect 运行'));
  }

  // 独立日更采集：预期 24 小时，72 小时无成功即告警。
  for (const path of ['maoyan-events.yml', 'xhs-rank.yml']) {
    const okRuns = (workflowRuns[path.replace(/\.yml$/, '')] || [])
      .filter((r) => r.status === 'completed' && r.conclusion === 'success')
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (!okRuns.length || ageMin(okRuns[0].created_at) > 72 * 60) {
      problems.push(problem(
        'stale:' + path,
        path + ' 超过 72 小时没有成功运行'
      ));
    }
  }

  const sources = health && health.sources && typeof health.sources === 'object' ? health.sources : {};
  const utcHour = new Date().getUTCHours();
  for (const [source, row] of Object.entries(sources)) {
    if (!row || source.startsWith('group:')) {
      if (row && (Number(row.consecutive_failures) || 0) > 0) {
        problems.push(problem(
          'source:' + source + ':failing',
          source + ' 连续失败 ' + row.consecutive_failures + ' 次：' + (row.last_error || 'unknown')
        ));
      }
      continue;
    }

    if ((Number(row.consecutive_failures) || 0) > 0) {
      problems.push(problem(
        'source:' + source + ':failing',
        source + ' 连续失败 ' + row.consecutive_failures + ' 次：' + (row.last_error || 'unknown')
      ));
    }

    const period = EXPECTED_MIN[source];
    if (!period || !row.last_success_at) continue;
    if (source === 'broadcast' && (utcHour < 3 || utcHour >= 10)) continue;
    const age = ageMin(row.last_success_at);
    if (age > period * 3) {
      problems.push(problem(
        'source:' + source + ':stale',
        source + ' 已 ' + Math.round(age) + ' 分钟没有成功（预期 ' + period + ' 分钟，阈值 ' + period * 3 + ' 分钟）'
      ));
    }
  }

  const unique = new Map();
  for (const p of problems) unique.set(p.code, p);
  return [...unique.values()].sort((a, b) => a.code.localeCompare(b.code));
}

function signature(problems) {
  if (!problems.length) return 'ok';
  return crypto.createHash('sha256').update(problems.map((p) => p.code).join('|')).digest('hex').slice(0, 16);
}

function bodyFor(problems, health, failedRuns) {
  const lines = [
    '采集 watchdog 检测到异常。',
    '',
    '检查时间：' + iso(NOW),
    '健康文件更新时间：' + ((health && health.updated_at) || '未知'),
    '',
    '问题：',
    ...problems.map((p) => '- ' + p.text),
    ''
  ];
  if (failedRuns.length) {
    lines.push('最近失败运行：');
    for (const run of failedRuns) lines.push('- ' + baseName(run.path) + '：' + run.html_url);
    lines.push('');
  }
  lines.push('<!-- collect-alert-sig:' + signature(problems) + ' -->');
  return lines.join('\n');
}

function bodySignature(body) {
  const match = String(body || '').match(/<!-- collect-alert-sig:([a-f0-9]+) -->/);
  return match ? match[1] : '';
}

async function ensureLabel() {
  if (DRY) return;
  try {
    await api('/repos/' + REPO + '/labels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: LABEL,
        color: 'd73a4a',
        description: '采集调度 watchdog 自动维护'
      })
    });
  } catch (e) {
    if (e.status !== 422) throw e;
  }
}

async function openIssue() {
  const issues = await api('/repos/' + REPO + '/issues?state=open&labels=' + encodeURIComponent(LABEL) + '&per_page=20');
  return (Array.isArray(issues) ? issues : []).find((issue) => !issue.pull_request) || null;
}

async function workflowRuns(file) {
  const body = await api('/repos/' + REPO + '/actions/workflows/' + encodeURIComponent(file) + '/runs?per_page=20');
  return Array.isArray(body && body.workflow_runs) ? body.workflow_runs : [];
}

async function main() {
  const health = readJson('collect-health.json', { updated_at: null, sources: {} });
  const runsBody = await api('/repos/' + REPO + '/actions/runs?per_page=100');
  const runs = Array.isArray(runsBody && runsBody.workflow_runs) ? runsBody.workflow_runs : [];
  const [syncRuns, maoyanRuns, xhsRuns] = await Promise.all([
    workflowRuns('sync-collect.yml'),
    workflowRuns('maoyan-events.yml'),
    workflowRuns('xhs-rank.yml')
  ]);
  const problems = buildProblems(runs, health, {
    sync: syncRuns,
    'maoyan-events': maoyanRuns,
    'xhs-rank': xhsRuns
  });
  const sig = signature(problems);
  const failedRuns = runs
    .filter((r) => isWatchedWorkflow(r.path) && r.status === 'completed' && r.conclusion === 'failure')
    .filter((r) => NOW - Date.parse(r.created_at || '') <= HOUR)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

  console.log('[watchdog] problems=' + problems.length + ' sig=' + sig);
  for (const p of problems) console.log('  - ' + p.text);

  if (problems.length) {
    const body = bodyFor(problems, health, failedRuns);
    const issue = await openIssue();
    if (issue) {
      if (bodySignature(issue.body) === sig) {
        console.log('[watchdog] issue #' + issue.number + ' unchanged; no comment');
        return;
      }
      console.log('[watchdog] update issue #' + issue.number);
      if (!DRY) {
        await ensureLabel();
        await api('/repos/' + REPO + '/issues/' + issue.number, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body })
        });
        await api('/repos/' + REPO + '/issues/' + issue.number + '/comments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: '状态更新（' + iso(NOW) + '）：\n\n' + body })
        });
      }
      return;
    }
    console.log('[watchdog] create issue');
    if (!DRY) {
      await ensureLabel();
      const created = await api('/repos/' + REPO + '/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '[collect-alert] 采集异常',
          body,
          labels: [LABEL]
        })
      });
      console.log('[watchdog] created issue #' + created.number + ' ' + created.html_url);
    }
    return;
  }

  const issue = await openIssue();
  if (!issue) {
    console.log('[watchdog] healthy; no open issue');
    return;
  }
  console.log('[watchdog] recovered; close issue #' + issue.number);
  if (!DRY) {
    await api('/repos/' + REPO + '/issues/' + issue.number + '/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '已恢复（' + iso(NOW) + '）：最近 1 小时无采集失败，sync-collect 未断档，健康文件中的连续失败已清零。'
      })
    });
    await api('/repos/' + REPO + '/issues/' + issue.number, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed', state_reason: 'completed' })
    });
  }
}

main().catch((e) => {
  console.error('[watchdog] ' + e.message);
  process.exit(1);
});
