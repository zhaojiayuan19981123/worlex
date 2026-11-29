// calendarIcs.js —— ICS 解析、与内置历法去重、订阅地址归一化。
//
// 背景（v3.2.3）：
//   1) 用户导入带「二十四节气 / 传统节日」的 ICS 后，日历上同一个「大雪」出现两遍
//      （一条来自导入、一条由 lunar-javascript 实时算出来）。这里统一按「同一天 + 同标题」
//      去重，并且**内置历法优先**——导入的那条只当作重复项丢掉，因为内置的永远最新、
//      也不占存储。
//   2) 手动导入 ICS 每次都要重新选文件。这里给订阅（URL）提供「拉取 → 解析 → 整源替换」，
//      由服务端定时刷新，事件条目不重复累积。
//
// 全是纯函数（不碰网络、不碰磁盘），便于单测。

import { Solar } from 'lunar-javascript';

/** 单个 ICS 文件最多解析多少个 VEVENT（防止某份巨型日历把主线程拖住） */
export const MAX_ICS_EVENTS = 3000;
/** ICS 文本最大字节数 */
export const MAX_ICS_BYTES = 12 * 1024 * 1024;

/** 订阅默认刷新间隔（小时） */
export const DEFAULT_INTERVAL_HOURS = 12;
/** 允许的刷新间隔选项（小时） */
export const INTERVAL_HOURS = [6, 12, 24, 72];

// ---------- 文本与日期 ----------

/** RFC 5545 的折行：CRLF + 一个空格/TAB 是续行 */
export function unfoldIcs(raw) {
  return String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

/** ICS 转义还原（\, \; \n \\） */
export function icsUnescape(value) {
  return String(value || '')
    .replace(/\\[nN]/g, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * ICS 的时间值 → 本地日期 `YYYY-MM-DD`。
 * 支持 `20261207`、`20261207T090000`、`20261207T010000Z`（UTC 会换成本地日期）。
 * 解析不了返回 ''。
 */
export function icsDateToKey(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/i.exec(String(value || '').trim());
  if (!m) return '';
  const [, y, mo, d, h, mi, se, utc] = m;
  if (h === undefined) return `${y}-${mo}-${d}`;
  if (utc) {
    const t = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se || 0)));
    if (!Number.isNaN(t.getTime())) return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
  }
  return `${y}-${mo}-${d}`;
}

// ---------- 解析 ----------

/**
 * 解析 ICS 文本里的 VEVENT。
 * 返回 `[{ date, endDate, label, uid, description }]`，date 为本地日期。
 */
export function parseIcsEvents(raw, { limit = MAX_ICS_EVENTS } = {}) {
  const text = unfoldIcs(raw);
  const blocks = text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/gi) || [];
  const out = [];
  for (const block of blocks.slice(0, limit)) {
    const lines = block.split('\n');
    let start = '';
    let end = '';
    let summary = '';
    let uid = '';
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).split(';')[0].trim().toUpperCase();
      const value = line.slice(idx + 1);
      if (key === 'DTSTART' && !start) start = value;
      else if (key === 'DTEND' && !end) end = value;
      else if (key === 'SUMMARY' && !summary) summary = value;
      else if (key === 'UID' && !uid) uid = value;
    }
    const date = icsDateToKey(start);
    if (!date) continue;
    const endDate = icsDateToKey(end);
    out.push({
      date,
      // 全天事件常用「次日 00:00」表示结束，跨度 >1 天才算真区间
      endDate: endDate && endDate > date ? endDate : '',
      label: icsUnescape(summary).slice(0, 200) || '日历事件',
      uid: icsUnescape(uid).slice(0, 200),
    });
  }
  return out;
}

// ---------- 与内置历法去重 ----------

/**
 * 标题归一化：用于「是不是同一条」的判断。
 * 只是比较用，不改变展示文案——全角/半角、标点、空白、"节" 后缀都抹掉。
 */
export function normalizeEventLabel(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[·・,，。.、:：;；!！?？'"“”‘’`()（）[\]【】<>《》\-—_/\\|]/g, '')
    .replace(/节$/, '');
}

const builtInCache = new Map();

/**
 * 某一天内置历法会显示的条目（节气 + 公历节日 + 农历节日）。
 * 传 false 的类别不计入 —— 用户关掉「显示二十四节气」后，导入的同名条目就该留着。
 */
export function builtInCalendarLabels(dateKey, { solarTerms = true, festivals = true } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return [];
  const cacheKey = `${dateKey}|${solarTerms ? 1 : 0}${festivals ? 1 : 0}`;
  if (builtInCache.has(cacheKey)) return builtInCache.get(cacheKey);
  let labels = [];
  try {
    const [y, m, d] = String(dateKey).split('-').map(Number);
    const solar = Solar.fromYmd(y, m, d);
    const lunar = solar.getLunar();
    labels = [...new Set([
      ...(solarTerms ? [lunar.getJieQi()] : []),
      ...(festivals ? [...solar.getFestivals(), ...lunar.getFestivals()] : []),
    ].filter(Boolean))];
  } catch (_) {
    labels = [];
  }
  builtInCache.set(cacheKey, labels);
  if (builtInCache.size > 2000) builtInCache.clear();
  return labels;
}

/** 这条事件是不是「内置历法已经会显示」的重复项 */
export function duplicatesBuiltIn(event, options = {}) {
  if (!event?.date || !event?.label) return false;
  const key = normalizeEventLabel(event.label);
  if (!key) return false;
  return builtInCalendarLabels(event.date, options).some((label) => normalizeEventLabel(label) === key);
}

/**
 * 去掉重复事件：同一天同标题只留第一条；`againstBuiltIn` 为真时，
 * 与内置节气/节日同名的事件也直接丢掉（它们本来就会显示，留着就是「重叠」）。
 *
 * 只处理导入 / 订阅来源的事件，别的东西原样保留。
 */
export function dedupeCalendarEventsWithStats(events, { againstBuiltIn = true, solarTerms = true, festivals = true } = {}) {
  const builtInOptions = { solarTerms, festivals };
  const seen = new Set();
  const kept = [];
  let dropped = 0;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event?.date || !event?.label) continue;
    const fromCalendar = event.type === 'imported' || event.type === 'subscribed';
    if (fromCalendar) {
      const key = `${event.date}\n${normalizeEventLabel(event.label)}`;
      if (seen.has(key)) { dropped += 1; continue; }
      seen.add(key);
      if (againstBuiltIn && duplicatesBuiltIn(event, builtInOptions)) { dropped += 1; continue; }
    }
    kept.push(event);
  }
  return { events: kept, dropped };
}

export function dedupeCalendarEvents(events, options = {}) {
  return dedupeCalendarEventsWithStats(events, options).events;
}

/** 这批事件里有多少条会被当成重复项丢掉（导入 / 订阅回执用） */
export function countCalendarDuplicates(events, options = {}) {
  return dedupeCalendarEventsWithStats(events, options).dropped;
}

// ---------- 订阅地址 ----------

/**
 * 归一化订阅地址：`webcal://` / `webcals://` 换成 https，`ical://` 之类直接拒绝。
 * 只允许 http(s)，其余（file:、data: 等）返回 ''。
 */
export function normalizeSubscriptionUrl(input) {
  let url = String(input || '').trim();
  if (!url) return '';
  // 各家日历给出的订阅地址常是 webcal://（Apple / Outlook）或 ical://，统一换成 https
  url = url.replace(/^webcals?:\/\//i, 'https://').replace(/^ical:\/\//i, 'https://');
  let parsed;
  try { parsed = new URL(url); } catch (_) { return ''; }
  if (!/^https?:$/.test(parsed.protocol)) return '';
  if (!parsed.hostname) return '';
  return parsed.href;
}

/** 从 URL 猜一个可读名字（用于订阅列表） */
export function guessSubscriptionName(url) {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    const base = last.replace(/\.ics$/i, '').replace(/[_-]+/g, ' ').trim();
    return (base || u.hostname).slice(0, 60);
  } catch (_) { return '订阅日历'; }
}

export function normalizeIntervalHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_HOURS;
  if (INTERVAL_HOURS.includes(Math.round(n))) return Math.round(n);
  return Math.min(24 * 30, Math.max(1, Math.round(n)));
}

/** 订阅是否到了该刷新的时候 */
export function isSubscriptionDue(sub, now = new Date()) {
  if (!sub || sub.enabled === false) return false;
  const attempted = Date.parse(sub.lastAttemptAt || '') || 0;
  const synced = Date.parse(sub.lastSyncAt || '') || 0;
  if (!attempted && !synced) return true;              // 从没同步过
  const interval = normalizeIntervalHours(sub.intervalHours) * 3600 * 1000;
  // 上次失败：最早 30 分钟后再试，别每轮定时器都去打一遍失败地址
  if (sub.lastError) {
    if (!attempted) return true;
    return now.getTime() - attempted >= Math.min(interval, 30 * 60 * 1000);
  }
  const last = Math.max(attempted, synced);
  return now.getTime() - last >= interval - 60 * 1000; // 留 1 分钟余量，避免「刚好差一点」反复重试
}
