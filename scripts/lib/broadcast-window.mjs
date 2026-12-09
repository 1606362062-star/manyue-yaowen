/**
 * 正片播出窗口：从 data.json 的排播事件里推导宇闪正片的直播时段。
 * 只在窗口内采集开播热度，避免非播出时段的无效请求。
 */
import fs from 'node:fs';
import path from 'node:path';

const WINDOW_MINUTES = 300;

export function readBroadcastWindows(root = process.cwd()) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(root, 'data.json'), 'utf8'));
  } catch (e) {
    return [];
  }
  const events = Array.isArray(data && data.events) ? data.events : [];
  return events
    .filter((ev) => ev && ev.type === 'variety' && /宇宙闪烁请注意2/.test(ev.title || '') && /正片/.test(ev.title || ''))
    .map((ev) => {
      const time = /^\d{2}:\d{2}$/.test(ev.time || '') ? ev.time : '12:00';
      const start = Date.parse(`${ev.date}T${time}:00+08:00`);
      if (!Number.isFinite(start)) return null;
      return {
        id: ev.id || `${ev.date}-ys2`,
        label: ev.short || '正片',
        date: ev.date,
        start,
        end: start + WINDOW_MINUTES * 60 * 1000
      };
    })
    .filter(Boolean);
}

export function activeBroadcast(now = Date.now(), root = process.cwd()) {
  return readBroadcastWindows(root).find((win) => now >= win.start && now < win.end) || null;
}
