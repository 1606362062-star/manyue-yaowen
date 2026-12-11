#!/usr/bin/env node
/**
 * 刘耀文 · 抖音更新检测（仅作品数）。
 *
 * 抖音公开作品列表接口需要 a_bogus / _signature 签名，未登录无法直接取作品；
 * 这里轮询主页公开 stat，用 aweme_count 是否增加判断「是否发了新抖音」。
 * 页面来信只显示“抖音 · 更新了（作品 N）”，点击跳转抖音主页。
 *
 * 输出 douyin-profile.json；接口失败时保留旧文件。
 * 用法：node scripts/douyin-profile.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(ROOT, 'douyin-profile.json');
const SEC_UID = 'MS4wLjABAAAAGNwaRwRZkTvt_1K9FVSHBJQTgnI0x9SmsEgHCNbalMHp76J8nukEFqUofOY1BYXH';
const PROFILE_URL = 'https://www.douyin.com/user/' + SEC_UID;
const API = 'https://www.iesdouyin.com/web/api/v2/user/info/?sec_uid=' + SEC_UID;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const args = new Set(process.argv.slice(2));
const VERBOSE = args.has('--verbose');
const log = (...p) => { if (VERBOSE) console.log('[douyin]', ...p); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
function bjStamp(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

async function fetchJson(url, timeout = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'accept': 'application/json, text/plain, */*',
        'user-agent': UA,
        'referer': 'https://www.iesdouyin.com/'
      }
    });
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    try { return JSON.parse(text); }
    catch (e) { throw new Error('JSON parse: ' + text.slice(0, 120)); }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchProfile() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const d = await fetchJson(API);
      const info = d && d.user_info;
      if (info && info.aweme_count != null) return info;
      throw new Error('malformed: ' + JSON.stringify(d).slice(0, 120));
    } catch (e) {
      log('attempt', attempt, e.message);
      if (attempt < 3) await sleep(1200 + attempt * 800);
    }
  }
  throw new Error('profile unavailable');
}

function readOld() {
  try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { return null; }
}

async function main() {
  const checkedAt = nowIso();
  let info;
  try {
    info = await fetchProfile();
  } catch (e) {
    console.error('douyin profile unavailable (' + ((e && e.message) || e) + '); keep existing douyin-profile.json');
    return;
  }

  const count = Math.round(Number(info.aweme_count));
  const old = readOld();
  const prevRaw = old && old.profile ? Number(old.profile.aweme_count) : NaN;
  const prev = Number.isFinite(prevRaw) ? prevRaw : null;
  const prevUpdate = (old && old.update) || {};

  const hasNew = prev !== null && count > prev;
  let detectedAt = null;
  if (hasNew) detectedAt = checkedAt;
  else if (prev !== null && count === prev) detectedAt = prevUpdate.detected_at || null;

  // 记录「最近一次作品更新」的时间：检测到新增时写入，之后每次同步都保留，
  // 避免 has_new 变回 false 后时间回落到同步时间。
  const manual = old && old.manual && typeof old.manual === 'object' ? old.manual : null;
  let latestPostAt = prevUpdate.latest_post_at || null;
  let latestPostAtBj = prevUpdate.latest_post_at_bj || null;
  if (hasNew) {
    latestPostAt = checkedAt;
    latestPostAtBj = bjStamp();
  }

  const payload = {
    meta: {
      source: '抖音',
      profile_url: PROFILE_URL,
      sec_uid: SEC_UID,
      checked_at: checkedAt,
      checked_at_bj: bjStamp(),
      updated_at: nowIso(),
      note: '公开作品列表需签名，无法自动读取；仅按主页作品数是否增加判断更新'
    },
    profile: {
      nickname: String(info.nickname || ''),
      unique_id: String(info.unique_id || ''),
      aweme_count: count,
      total_favorited: info.total_favorited != null ? Number(info.total_favorited) : null
    },
    manual,
    update: {
      has_new: hasNew,
      detected_at: detectedAt,
      detected_at_bj: detectedAt ? bjStamp(new Date(detectedAt)) : null,
      latest_post_at: latestPostAt,
      latest_post_at_bj: latestPostAtBj,
      prev_count: prev,
      delta: prev === null ? null : count - prev
    }
  };

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  log('count', prev, '->', count, 'has_new', hasNew, 'written', OUT);
}

main();
