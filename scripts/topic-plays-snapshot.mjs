#!/usr/bin/env node
/**
 * 抖音话题播放量快照（公开 challenge detail 接口，免登录、免 Cookie）。
 *
 * 接口：https://www.douyin.com/aweme/v1/web/challenge/detail/
 * 每小时低频采集一次，取 #刘耀文 / #宇宙闪烁请注意 / #宇宙闪烁请注意2
 * 三个话题的累计播放量，分别追加到 topic-plays.json 的 samples；
 * 某个话题失败时只记该话题的 last_error 并保留旧值，不影响其它话题。
 *
 * 用法：
 *   node scripts/topic-plays-snapshot.mjs --dry-run --verbose
 *   node scripts/topic-plays-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const TOPIC_DEFAULTS = {
  douyin_liuyaowen: { name: '#刘耀文', hashtagId: '1583093219756045' },
  douyin_yushan: { name: '#宇宙闪烁请注意', hashtagId: '7547536918313961491' },
  douyin_yushan2: { name: '#宇宙闪烁请注意2', hashtagId: '7616966803507382324' }
};
const apiUrl = (id) => `https://www.douyin.com/aweme/v1/web/challenge/detail/?ch_id=${id}&aid=6383&device_platform=webapp`;
const topicUrl = (id) => `https://www.douyin.com/hashtag/${id}`;
const OUT = path.resolve(process.cwd(), 'topic-plays.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RETRY_DELAYS = [3500, 5000]; // 失败重试 2 次，间隔均 >= 3 秒
const MAX_SAMPLES = 1200;
const TOPIC_GAP_MS = 1200; // 话题之间稍作间隔，避免连续请求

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

async function fetchPlayCount(hashtagId) {
  let lastError = '';
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    if (attempt > 0) {
      const wait = RETRY_DELAYS[attempt - 1];
      log(`retry ${attempt}/${RETRY_DELAYS.length} after ${wait}ms`);
      await sleep(wait);
    }
    let res;
    try {
      res = await fetch(apiUrl(hashtagId), {
        headers: {
          'user-agent': UA,
          accept: 'application/json, text/plain, */*',
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: topicUrl(hashtagId)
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

function hashtagIdOf(key, saved) {
  const fromUrl = String((saved && saved.url) || '').match(/hashtag\/(\d+)/);
  if (fromUrl) return fromUrl[1];
  const fromField = String((saved && saved.hashtagId) || '').match(/^\d+$/);
  if (fromField) return fromField[0];
  const def = TOPIC_DEFAULTS[key];
  return def ? def.hashtagId : '';
}

function ensureTopic(file, key) {
  const def = TOPIC_DEFAULTS[key] || {};
  const topic = file.topics[key] || (file.topics[key] = {});
  const id = hashtagIdOf(key, topic) || def.hashtagId || '';
  topic.name = topic.name || def.name || ('#' + key);
  topic.platform = topic.platform || '抖音';
  topic.url = topic.url || (id ? topicUrl(id) : '');
  topic.unit = topic.unit || '次播放';
  topic.hashtagId = id;
  if (!Array.isArray(topic.samples)) topic.samples = [];
  return { topic, id };
}

function recordSample(topic, entry) {
  const samples = Array.isArray(topic.samples) ? topic.samples : [];
  const latest = samples.reduce((acc, s) => {
    const v = s && Number(s.value);
    if (!Number.isFinite(v) || v <= 0) return acc;
    if (!acc || String(s.t || '') > String(acc.t || '')) return s;
    return acc;
  }, null);
  if (latest && entry.value < Number(latest.value)) {
    throw new Error(`view_count regressed (${entry.value} < ${latest.value}); keep old data`);
  }
  samples.push(entry.sample);
  samples.sort((a, b) => String(a.t || a.date || '').localeCompare(String(b.t || b.date || '')));
  topic.samples = samples.slice(-MAX_SAMPLES);
  topic.updated_at = entry.sample.t;
}

async function main() {
  const now = bjNow();
  const file = readFile();
  file.topics = file.topics && typeof file.topics === 'object' ? file.topics : {};
  const keys = Array.from(new Set(Object.keys(TOPIC_DEFAULTS).concat(Object.keys(file.topics))));
  let okCount = 0;
  const errors = [];

  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const { topic, id } = ensureTopic(file, key);
    topic.last_attempt_at = now.t;
    try {
      if (!id) throw new Error('hashtagId missing');
      const { value, status } = await fetchPlayCount(id);
      const hasDate = topic.samples.some((s) => s && s.date === now.date);
      const isBaseline = now.hour === 0 && !hasDate && !DRY;
      const sample = {
        t: now.t,
        date: now.date,
        value,
        display: topicDisplay(value)
      };
      if (isBaseline) sample.baseline = true;
      if (DRY) {
        log('fetched', key, value, topicDisplay(value), 'baseline', isBaseline, 'date', now.date, 't', now.t);
        log('would append; existing samples', topic.samples.length);
      } else {
        recordSample(topic, { topic, sample, value });
      }
      topic.last_ok_at = now.t;
      topic.last_status = 'ok';
      topic.last_error = null;
      okCount += 1;
      if (!DRY) console.log(`topic-plays: ${key} ${value} (${topicDisplay(value)}) at ${now.t}, baseline=${isBaseline}, http=${status}, samples=${topic.samples.length}`);
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      topic.last_status = 'error';
      topic.last_error = message.slice(0, 300);
      errors.push(key + ': ' + message);
      console.error(`topic-plays: ${key} failed: ${message}`);
    }
    if (index < keys.length - 1) await sleep(TOPIC_GAP_MS);
  }

  if (!DRY) {
    file.meta = {
      ...(file.meta || {}),
      updated_at: new Date().toISOString(),
      last_attempt_at: now.t,
      last_ok_at: okCount ? now.t : ((file.meta && file.meta.last_ok_at) || null),
      last_status: errors.length ? (okCount ? 'partial' : 'error') : 'ok',
      last_error: errors.length ? errors.join(' | ').slice(0, 300) : null,
      note: '话题数据快照：每小时采集一次抖音公开话题累计播放量（#刘耀文 / #宇宙闪烁请注意 / #宇宙闪烁请注意2）；某个话题失败时保留旧值并记录 last_error。'
    };
    const tmp = OUT + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n');
    fs.renameSync(tmp, OUT);
    console.log(`topic-plays: ${okCount}/${keys.length} topics updated at ${now.t}${errors.length ? ', errors: ' + errors.join(' | ') : ''}`);
  }
  if (errors.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error('topic-plays snapshot failed:', e.message);
  process.exitCode = 1;
});
