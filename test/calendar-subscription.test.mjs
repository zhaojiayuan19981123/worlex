// calendar-subscription.test.mjs —— 科研日历：ICS 解析、与内置历法去重、订阅（自动更新）
//
// 对应反馈：
//   1) 「导入新的 ics 文件怎么重叠了呢」——导入的「大雪」与内置节气同名，日历格子里出现两个点；
//   2) 「能不能设置，不用 ics 导入，自动更新」——订阅一个 ICS 地址后按频率自动刷新。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../server.js';
import * as store from '../src/store.js';
import {
  parseIcsEvents, icsDateToKey, dedupeCalendarEvents, normalizeSubscriptionUrl,
  isSubscriptionDue, normalizeEventLabel, guessSubscriptionName,
} from '../src/calendarIcs.js';

const CRLF = (lines) => lines.join('\r\n');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

// ---------------- 纯函数部分 ----------------

test('ICS 解析：全天 / 带时区 / UTC / 折行都能读对', () => {
  const ics = CRLF([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:a@example.com',
    'DTSTART;VALUE=DATE:20261207',
    'SUMMARY:大雪',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:b@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261225T090000',
    'SUMMARY:课题组例会（年度总结）',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:c@example.com',
    'DTSTART:20261231T170000Z',
    'SUMMARY:长标题第一段 ',
    ' 第二段',
    'END:VEVENT',
    'END:VCALENDAR',
  ]);
  const events = parseIcsEvents(ics);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { date: '2026-12-07', endDate: '', label: '大雪', uid: 'a@example.com' });
  assert.equal(events[1].date, '2026-12-25');
  assert.equal(events[2].label, '长标题第一段 第二段', '折行（CRLF + 空格）要拼回一行');

  const utc = new Date(Date.UTC(2026, 11, 31, 17, 0, 0));
  const utcKey = `${utc.getFullYear()}-${String(utc.getMonth() + 1).padStart(2, '0')}-${String(utc.getDate()).padStart(2, '0')}`;
  assert.equal(events[2].date, utcKey, 'UTC 时间要换算成本地日期');
});

test('ICS 日期解析：支持全天、带时间、带 Z，解析不了给空串', () => {
  assert.equal(icsDateToKey('20261207'), '2026-12-07');
  assert.equal(icsDateToKey('20261207T090000'), '2026-12-07');
  assert.equal(icsDateToKey('不是日期'), '');
});

test('标题归一化：空白 / 标点 / 「节」后缀不影响判重', () => {
  assert.equal(normalizeEventLabel(' 元旦节 '), normalizeEventLabel('元旦'));
  assert.equal(normalizeEventLabel('课题组 例会'), normalizeEventLabel('课题组例会'));
  assert.notEqual(normalizeEventLabel('大雪'), normalizeEventLabel('小雪'));
});

test('去重：导入的「大雪」不再与内置节气重合，同一天同标题只留一条', () => {
  const events = [
    { id: '1', date: '2026-12-07', label: '大雪', type: 'imported' },
    { id: '2', date: '2026-12-07', label: '大雪', type: 'imported' },
    { id: '3', date: '2026-12-07', label: '实验室年会', type: 'imported' },
    { id: '4', date: '2027-01-01', label: '元旦', type: 'imported' },
    { id: '5', date: '2026-12-07', label: '交初稿', type: 'task' },
  ];
  const kept = dedupeCalendarEvents(events);
  assert.deepEqual(kept.map((e) => e.id), ['3', '5']);
});

test('订阅地址：webcal 换成 https，非 http(s) 一律拒绝', () => {
  assert.equal(normalizeSubscriptionUrl('webcal://example.com/holiday.ics'), 'https://example.com/holiday.ics');
  assert.equal(normalizeSubscriptionUrl('https://example.com/holiday.ics'), 'https://example.com/holiday.ics');
  assert.equal(normalizeSubscriptionUrl('http://example.com/holiday.ics'), 'http://example.com/holiday.ics');
  assert.equal(normalizeSubscriptionUrl('file:///C:/secret.ics'), '');
  assert.equal(normalizeSubscriptionUrl('javascript:alert(1)'), '');
  assert.equal(normalizeSubscriptionUrl(''), '');
  assert.equal(guessSubscriptionName('https://example.com/feeds/cn-holidays.ics'), 'cn holidays');
});

test('订阅到期判断：按间隔算，失败后 30 分钟再重试，暂停则不刷', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  assert.equal(isSubscriptionDue({ enabled: true, intervalHours: 12 }, now), true, '从没同步过就该刷');
  assert.equal(isSubscriptionDue({ enabled: true, intervalHours: 12, lastSyncAt: '2026-12-01T05:00:00Z' }, now), false);
  assert.equal(isSubscriptionDue({ enabled: true, intervalHours: 12, lastSyncAt: '2026-11-30T05:00:00Z' }, now), true);
  assert.equal(isSubscriptionDue({ enabled: false, intervalHours: 12 }, now), false);
  assert.equal(
    isSubscriptionDue({ enabled: true, intervalHours: 72, lastAttemptAt: '2026-12-01T11:50:00Z', lastError: '超时' }, now),
    false,
    '刚失败过别立刻重试',
  );
  assert.equal(
    isSubscriptionDue({ enabled: true, intervalHours: 72, lastAttemptAt: '2026-12-01T11:00:00Z', lastError: '超时' }, now),
    true,
  );
});

// ---------------- HTTP 部分 ----------------

const HOLIDAY_ICS = (extra = '') => CRLF([
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:a@example.com',
  'DTSTART;VALUE=DATE:20261207',
  'SUMMARY:大雪',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:b@example.com',
  'DTSTART;VALUE=DATE:20261224',
  'SUMMARY:平安夜聚餐',
  'END:VEVENT',
  extra,
  'END:VCALENDAR',
].filter(Boolean));

test('HTTP：同一份 ICS 导入两次不叠加，与内置节气同名的条目被跳过', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'worlex-cal-'));
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'worlex-cal-up-'));
  let server = null;
  try {
    store.configure({ dataDir });
    const { app } = createApp({ uploadDir });
    server = createServer(app);
    const base = await listen(server);
    const post = (p, body) => fetch(base + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const first = await post('/api/calendar/import', { ics: HOLIDAY_ICS(), sourceName: 'holiday.ics' });
    assert.equal(first.status, 200);
    assert.equal(first.body.added, 1, '只有「平安夜聚餐」是新事件，大雪与内置节气重复');
    assert.equal(first.body.skipped, 1);
    assert.equal(first.body.calendar.events.filter((e) => e.label === '大雪').length, 0);

    const second = await post('/api/calendar/import', { ics: HOLIDAY_ICS(), sourceName: 'holiday.ics' });
    assert.equal(second.body.added, 1, '重新导入同一份文件要替换上一轮，而不是再叠一层');
    assert.equal(second.body.replaced, 1);
    assert.equal(second.body.calendar.events.length, 1);

    const again = await post('/api/calendar/import', { ics: HOLIDAY_ICS(), sourceName: 'holiday-2.ics' });
    assert.equal(again.body.added, 0, '换个文件名但内容相同，也要按「同日期同标题」判重');
    assert.equal(again.body.calendar.events.length, 1);
  } finally {
    if (server) await close(server);
    await rm(dataDir, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('HTTP：订阅链接能自动同步，内容变了整源替换（不累积）', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'worlex-sub-'));
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'worlex-sub-up-'));
  let icsServer = null;
  let server = null;
  let payload = HOLIDAY_ICS();
  try {
    icsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end(payload);
    });
    const icsBase = await listen(icsServer);

    store.configure({ dataDir });
    const { app } = createApp({ uploadDir });
    server = createServer(app);
    const base = await listen(server);
    const json = async (r) => ({ status: r.status, body: await r.json() });
    const post = (p, body) => fetch(base + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    }).then(json);

    const created = await post('/api/calendar/subscriptions', { url: `${icsBase}/cal.ics`, name: '节假日', intervalHours: 12 });
    assert.equal(created.status, 200);
    assert.equal(created.body.added, 1);
    assert.ok(created.body.calendar.subscriptions.length === 1);
    const sub = created.body.calendar.subscriptions[0];
    assert.equal(sub.name, '节假日');
    assert.ok(sub.lastSyncAt, '同步成功要记下时间');

    // 远端内容变了：老事件要被替换掉，而不是越堆越多
    payload = CRLF([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:c@example.com',
      'DTSTART;VALUE=DATE:20270101',
      'SUMMARY:元旦假期',
      'END:VEVENT',
      'END:VCALENDAR',
    ]);
    const synced = await post(`/api/calendar/subscriptions/${sub.id}/sync`);
    assert.equal(synced.status, 200);
    assert.equal(synced.body.removed, 1, '上一轮的事件要被清掉');
    assert.equal(synced.body.added, 1);
    assert.deepEqual(synced.body.calendar.events.map((e) => e.label), ['元旦假期']);
    assert.equal(synced.body.calendar.events[0].type, 'subscribed');
    assert.equal(synced.body.calendar.events[0].subscriptionId, sub.id);

    // 取消订阅：它带进来的事件一起清掉（这两条路由直接返回日历本身）
    const removed = await fetch(`${base}/api/calendar/subscriptions/${sub.id}`, { method: 'DELETE' }).then(json);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.subscriptions.length, 0);
    assert.equal(removed.body.events.length, 0);
  } finally {
    if (server) await close(server);
    if (icsServer) await close(icsServer);
    await rm(dataDir, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('HTTP：关掉「显示二十四节气」后，导入的同名条目就不再算重复', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'worlex-cal-pref-'));
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'worlex-cal-pref-up-'));
  let server = null;
  try {
    store.configure({ dataDir });
    const { app } = createApp({ uploadDir });
    server = createServer(app);
    const base = await listen(server);
    const json = async (r) => ({ status: r.status, body: await r.json() });

    const off = await fetch(base + '/api/calendar/preferences', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ solarTerms: false }),
    }).then(json);
    assert.equal(off.status, 200);
    assert.equal(off.body.preferences.solarTerms, false);

    const imported = await fetch(base + '/api/calendar/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ics: HOLIDAY_ICS(), sourceName: 'lunar.ics' }),
    }).then(json);
    assert.equal(imported.body.added, 2, '内置节气不再显示，导入的「大雪」要留下');
    assert.equal(imported.body.skipped, 0);
    assert.equal(imported.body.calendar.events.filter((e) => e.label === '大雪').length, 1);
  } finally {
    if (server) await close(server);
    await rm(dataDir, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('HTTP：拉不到内容时订阅仍保留，并把错误记在订阅上', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'worlex-sub-err-'));
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'worlex-sub-err-up-'));
  let icsServer = null;
  let server = null;
  try {
    icsServer = createServer((req, res) => { res.writeHead(404); res.end('not found'); });
    const icsBase = await listen(icsServer);

    store.configure({ dataDir });
    const { app } = createApp({ uploadDir });
    server = createServer(app);
    const base = await listen(server);

    const res = await fetch(base + '/api/calendar/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${icsBase}/missing.ics` }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.match(body.error, /404/);
    assert.equal(body.calendar.subscriptions.length, 1, '失败的订阅要留着，方便改地址 / 删掉');
    assert.ok(body.calendar.subscriptions[0].lastError);
  } finally {
    if (server) await close(server);
    if (icsServer) await close(icsServer);
    await rm(dataDir, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  }
});
