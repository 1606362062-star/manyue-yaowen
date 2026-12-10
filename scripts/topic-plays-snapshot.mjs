#!/usr/bin/env node
/**
 * 抖音话题播放量快照（公开 challenge detail 接口，免登录、免 Cookie）。
 *
 * 接口：https://www.douyin.com/aweme/v1/web/challenge/detail/
 * 每小时低频采集一次，只取 #刘耀文 主话题的累计播放量，追加到
 * topic-plays.json 的 samples；失败不写入，保留旧值。
 *
 * 用法：
 *   node scripts/topic-plays-snapshot.mjs --dry-run --verbose
 *   node scripts/topic-plays-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const TOPIC_ID = '1583093219756045';
const API = `https://www.douyin.com/aweme/v1/web/challenge/detail/?ch_id=${TOPIC_ID}&aid=6383&device_platform=webapp`;
const TOPIC_URL = `https://www.douyin.com/hashtag/${TOPIC_ID}`;
const OUT = path.resolve(process.cwd(), 'topic-plays.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RETRY_DELAYS = [3500, 5000]; // 失败重试 2 次，间隔均 >= 3 秒
const MAX_SAMPLES = 1200;

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const VERBOSE = args.has('--verbose') || DRY;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...p) => { if (VERBOSE) console.log(...p); };

function bjNow(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  const time = `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
  return { date, hour: shifted.getUTCHours(), t: `${date}T${time}+08:00` };
}

function topicDisplay(v) {
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(v);
}

function readFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (e) {}
  return { meta: {}, topics: {} };
}

async function fetchPlayCount() {
  let lastError = '';
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    if (attempt > 0) {
      const wait = RETRY_DELAYS[attempt - 1];
      log(`retry ${attempt}/${RETRY_DELAYS.length} after ${wait}ms`);
      await sleep(wait);
    }
    let res;
    try {
      res = await fetch(API, {
        headers: {
          'user-agent': UA,
          accept: 'application/json, text/plain, */*',
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: TOPIC_URL
        },
        redirect: 'follow'
      });
    } catch (e) {
      lastError = 'network ' + e.message;
      continue;
    }
    if (res.status !== 200) {
      lastError = 'HTTP ' + res.status;
      log(lastError);
      continue;
    }
    let json;
    try {
      json = await res.json();
    } catch (e) {
      lastError = 'JSON parse failed';
      log(lastError);
      continue;
    }
    const info = json && (json.ch_info || json.challenge_info || json.data);
    const raw = info && info.view_count;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      lastError = 'invalid view_count: ' + String(raw);
      log(lastError);
      continue;
    }
    return { value, status: res.status };
  }
  throw new Error(lastError || 'fetch failed');
}

function main() {
  return fetchPlayCount().then(({ value, status }) => {
    const now = bjNow();
    const file = readFile();
    file.topics = file.topics || {};
    const topic = file.topics.douyin_liuyaowen || (file.topics.douyin_liuyaowen = {
      name: '#刘耀文',
      platform: '抖音',
      url: TOPIC_URL,
      unit: '次播放',
      samples: []
    });
    const samples = Array.isArray(topic.samples) ? topic.samples : [];
    const latest = samples.reduce((acc, s) => {
      const v = s && Number(s.value);
      if (!Number.isFinite(v) || v <= 0) return acc;
      if (!acc || String(s.t || '') > String(acc.t || '')) return s;
      return acc;
    }, null);

    if (latest && value < Number(latest.value)) {
      throw new Error(`view_count regressed (${value} < ${latest.value}); keep old data`);
    }

    const hasDate = samples.some((s) => s && s.date === now.date);
    const isBaseline = now.hour === 0 && !hasDate;
    const sample = {
      t: now.t,
      date: now.date,
      value,
      display: topicDisplay(value)
    };
    if (isBaseline) sample.baseline = true;

    if (DRY) {
      log('fetched', value, topicDisplay(value), 'baseline', isBaseline, 'date', now.date, 't', now.t);
      log('would append; existing samples', samples.length);
      return;
    }

    samples.push(sample);
    samples.sort((a, b) => String(a.t || a.date || '').localeCompare(String(b.t || b.date || '')));
    topic.samples = samples.slice(-MAX_SAMPLES);
    topic.name = topic.name || '#刘耀文';
    topic.platform = topic.platform || '抖音';
    topic.url = topic.url || TOPIC_URL;
    topic.unit = topic.unit || '次播放';
    file.meta = {
      ...(file.meta || {}),
      updated_at: new Date().toISOString(),
      last_ok_at: now.t,
      last_status: 'ok',
      note: '话题数据快照：每小时采集一次抖音公开话题累计播放量；今日涨幅以当日 00:00 首个采样为基准，无当日基准时页面显示「-」。失败保留旧值。'
    };
    const tmp = OUT + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n');
    fs.renameSync(tmp, OUT);
    console.log(`topic-plays: ${value} (${topicDisplay(value)}) at ${now.t}, baseline=${isBaseline}, http=${status}, samples=${topic.samples.length}`);
  });
}

main().catch((e) => {
  console.error('topic-plays snapshot failed:', e.message);
  process.exitCode = 1;
});
