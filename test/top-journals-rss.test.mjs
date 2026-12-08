// top-journals-rss.test.mjs —— 顶刊 RSS 订阅：发现、跨源去重、RSS 优先同步
//
// 用户反馈：有些期刊官网已经挂了新文章，应用里还是旧内容。
// 根因是英文刊只走 Crossref（元数据登记有滞后），且同一篇在 Crossref / RSS 里 id 不同。
// 这一组测试锁住三件事：能从主页发现 feed、能按 URL 订阅多个 feed、跨源不会重复投递。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseFeedCandidates, parseGenericRss, fetchRssArticles } from '../src/rssFeed.js';
import {
  ALL_JOURNALS,
  checkInAndCreateDelivery,
  createTopJournalState,
  catalogFor,
  mapCrossrefWork,
  mergeArticles,
  syncJournals,
  UTD_JOURNALS,
} from '../src/topJournals.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const JM = UTD_JOURNALS.find((journal) => journal.id === 'jm');

const WILEY_LINKS = `<html><head>
<link rel="alternate" type="application/rss+xml" title="RSS Feed - Latest Issue Only" href="/journal/18731317/rss.xml">
<link rel="alternate" type="application/rss+xml" title="RSS Feed - Advance Articles" href="https://onlinelibrary.wiley.com/action/showFeed?type=etoc&amp;feed=advance&amp;jc=18731317">
<link rel="alternate" type="application/rss+xml" title="RSS Feed - Open Access RSS 订阅源 - 开放获取" href="/action/showFeed?type=oa&amp;jc=18731317">
<link rel="alternate" type="application/rss+xml" title="RSS Feed - Editor's Choice" href="/journal/18731317/rss-editor.xml">
</head><body><a href="/feed">普通链接</a></body></html>`;

const feedItem = (title, date, abstract = 'Short abstract.', doi = '') => `<item>
<title>${title}</title><link>https://example.com/paper</link>
<pubDate>${date}</pubDate><description>${doi ? `doi:${doi} ` : ''}${abstract}</description>
</item>`;
const feedXml = (title, date, abstract = 'Short abstract.', doi = '') => `<?xml version="1.0"?>
<rss version="2.0"><channel>${feedItem(title, date, abstract, doi)}</channel></rss>`;

test('parseFeedCandidates：从期刊主页识别四种 RSS 源并解析相对地址', () => {
  const feeds = parseFeedCandidates(WILEY_LINKS, 'https://onlinelibrary.wiley.com/journal/18731317');
  assert.equal(feeds.length, 4);
  assert.deepEqual(feeds.map((feed) => feed.label), [
    'RSS Feed - Latest Issue Only',
    'RSS Feed - Advance Articles',
    'RSS Feed - Open Access RSS 订阅源 - 开放获取',
    "RSS Feed - Editor's Choice",
  ]);
  assert.equal(feeds[0].url, 'https://onlinelibrary.wiley.com/journal/18731317/rss.xml');
  assert.ok(feeds[1].url.includes('feed=advance'));
});

test('fetchRssArticles：多个 feed 合并且跨 feed 按标题去重，保留更全的 DOI / 摘要', async () => {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>${url.includes('latest')
      ? feedItem('Alpha Paper', 'Mon, 03 Feb 2025 00:00:00 GMT', 'Short abstract.')
      : feedItem('Alpha Paper', 'Mon, 03 Feb 2025 00:00:00 GMT', 'A much longer abstract with methods and findings.', '10.1234/alpha')
        + feedItem('Beta Paper', 'Mon, 03 Mar 2025 00:00:00 GMT', 'Newer paper.')}</channel></rss>`;
    return { ok: true, text: async () => xml };
  };
  const rows = await fetchRssArticles(
    { id: 'jm', title: 'Journal of Marketing' },
    {
      fetchImpl,
      urls: [
        { url: 'https://example.com/latest.xml', label: 'Latest Issue Only' },
        { url: 'https://example.com/advance.xml', label: 'Advance Articles' },
      ],
    },
  );
  assert.equal(fetched.length, 2);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, 'Beta Paper');
  const alpha = rows.find((row) => row.title === 'Alpha Paper');
  assert.equal(alpha.doi, '10.1234/alpha');
  assert.match(alpha.abstract, /much longer/);
  assert.deepEqual(rows.meta.errors, []);
});

test('catalogFor / syncJournals：订阅 RSS 后先走 RSS，文章带 feed 标签', async () => {
  const state = createTopJournalState({
    rssFeeds: { jm: [{ url: 'https://example.com/jm-advance.xml', label: 'Advance Articles' }] },
    sourcePrefs: { jm: 'rss' },
  });
  assert.equal(catalogFor(state).find((journal) => journal.id === 'jm').sourceId, 'rss');
  const fetchImpl = async (url) => {
    if (!url.includes('jm-advance.xml')) throw new Error(`不应访问 ${url}`);
    return { ok: true, text: async () => feedXml('Online First Article', 'Mon, 03 Feb 2025 00:00:00 GMT', 'Advance online abstract.') };
  };
  const result = await syncJournals(state, ['jm'], { fetchImpl, force: true });
  assert.deepEqual(result.synced, [{ journalId: 'jm', count: 1, provider: 'rss' }]);
  assert.equal(result.state.articles[0].source, '期刊官网 RSS · Advance Articles');
  assert.deepEqual(result.state.sync.jm.feedLabels, ['Advance Articles']);
});

test('createTopJournalState：非法 RSS 地址被丢弃，自动更新默认开启且可关闭', () => {
  const state = createTopJournalState({
    rssFeeds: {
      jm: [
        { url: 'javascript:alert(1)', label: 'bad' },
        { url: 'https://example.com/feed.xml', label: 'Latest Issue Only' },
      ],
    },
    preferences: { autoSync: false },
  });
  assert.equal(state.rssFeeds.jm.length, 1);
  assert.equal(state.rssFeeds.jm[0].url, 'https://example.com/feed.xml');
  assert.equal(state.preferences.autoSync, false);
  assert.equal(state.preferences.autoSyncHours, 6);
});

test('mergeArticles：Crossref 与 RSS 的同一篇只留一条，保留投递 id 并补齐来源', () => {
  const crossref = mapCrossrefWork({
    DOI: '10.1234/alpha', title: ['Alpha Paper'], 'published-online': { 'date-parts': [[2025, 2, 3]] },
  }, JM);
  const rss = parseGenericRss(feedXml('Alpha Paper', 'Mon, 03 Feb 2025 00:00:00 GMT', '摘要来自 RSS。'), {
    id: 'jm', title: JM.title, feedLabel: 'Advance Articles',
  })[0];
  const merged = mergeArticles([crossref], [rss]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'doi:10.1234/alpha');
  assert.ok(merged[0].sources.includes('期刊官网 RSS · Advance Articles'));
});

test('签到去重：已投递的 Crossref 文章以 RSS 的另一种 id 再出现时不会重复投递', () => {
  const crossref = mapCrossrefWork({
    DOI: '10.1234/alpha', title: ['Alpha Paper'], 'published-online': { 'date-parts': [[2025, 2, 3]] },
  }, JM);
  let state = createTopJournalState({ selectedJournalIds: ['jm'], articles: [crossref] });
  const first = checkInAndCreateDelivery(state, { date: '2025-02-10' });
  assert.equal(first.addedCount, 1);
  const rss = parseGenericRss(feedXml('Alpha Paper', 'Mon, 03 Feb 2025 00:00:00 GMT', 'New source, same paper.'), {
    id: 'jm', title: JM.title, feedLabel: 'Latest Issue Only',
  })[0];
  assert.notEqual(rss.id, crossref.id);
  state = { ...first.state, articles: mergeArticles(first.state.articles, [rss]) };
  assert.equal(state.articles.length, 1);
  const second = checkInAndCreateDelivery(state, { date: '2025-02-11' });
  assert.equal(second.addedCount, 0);
});

test('catalogFor：本来就靠 RSS 的刊（JMLR 这类）也认用户订阅的 feed，而不是只读内置地址', () => {
  const jmlr = ALL_JOURNALS.find((journal) => journal.id === 'ccf-jmlr');
  assert.equal(jmlr.provider, 'rss');
  const state = createTopJournalState({
    rssFeeds: { 'ccf-jmlr': [{ url: 'https://jmlr.org/jmlr.xml', label: 'Latest Issue Only' }] },
  });
  const journal = catalogFor(state).find((item) => item.id === 'ccf-jmlr');
  assert.equal(journal.sourceId, 'rss');
  assert.deepEqual(journal.rssFeeds, [{ url: 'https://jmlr.org/jmlr.xml', label: 'Latest Issue Only', enabled: true }]);
});

test('日期精度：源只给年份时不会把整批文章说成同一天', () => {
  const yearOnly = parseGenericRss(feedXml('Yearly Paper', '2026', 'Only a year is published.'), { id: 'ccf-jmlr', title: 'JMLR' })[0];
  assert.equal(yearOnly.publishedAt, '2026-01-01');
  assert.equal(yearOnly.datePrecision, 'year');
  const dayLevel = parseGenericRss(feedXml('Daily Paper', 'Mon, 03 Feb 2025 00:00:00 GMT', 'Full date.'), { id: 'jm', title: 'JM' })[0];
  assert.equal(dayLevel.publishedAt, '2025-02-03');
  assert.equal(dayLevel.datePrecision, 'day');
  // 合并时日期精度跟着胜出的 publishedAt 走
  const merged = mergeArticles([dayLevel], [yearOnly]);
  assert.equal(merged[0].publishedAt, '2026-01-01');
  assert.equal(merged[0].datePrecision, 'year');
});

test('前端接线：顶刊追踪包含 RSS 订阅页、发现订阅交互与自动更新设置', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(html, /data-top-journal-tab="rss"/);
  for (const token of [
    'renderTopJournalRss', 'tjRssDiscover', 'tjRssAddFeeds', 'tjRssSavePreferences',
    'data-tj-rss-discover', 'data-tj-rss-add-selected', 'data-tj-rss-autosync',
  ]) assert.match(app, new RegExp(token));
  assert.match(css, /\.tj-rss-layout\s*\{/);
  assert.match(css, /@media \(max-width:720px\)/);
});
