// rssFeed.js —— 期刊官网 RSS / Atom 订阅：发现、解析、抓取、去重
//
// 为什么单独一层：
//   JMLR（CCF-A 人工智能期刊）不给 DOI 注册，Crossref 里 total-results = 0，按 ISSN 查是一条都拿不到；
//   但官网 https://jmlr.org/jmlr.xml 有标准 RSS：标题、作者、摘要、文章页链接都在里面。
//   英文刊里还有更多「Crossref 还没登记、官网已经挂出来」的 Pre-Print / Advance Articles，
//   例如 Wiley 页面上的 Latest Issue Only / Advance Articles / Open Access RSS / Editor's Choice。
//   与其为每家出版社写解析器，不如做一层通用 RSS / Atom 适配：
//     · 从期刊主页自动发现 <link rel="alternate"> 与 RSS 链接；
//     · 同时订阅多个 feed，按 URL / 标题跨 feed 去重；
//     · 与 Crossref 的同一篇文章再由 topJournals.js 按 DOI / 标题合并。
//
// 与知网 RSS 的差别：
//   · 这里的 <pubDate> 可能只有年份（如 2026），也可能有完整 RFC 日期或 ISO 日期；
//   · 链接通常是稳定地址（没有一次性签名），但仍按「期刊 + 规范化标题」做主键，和别处保持同一口径。

import { htmlText, decodeHtml } from './cnJournalFeed.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_XML = 8 * 1024 * 1024;
const MAX_HTML = 4 * 1024 * 1024;
export const MAX_FEEDS_PER_JOURNAL = 6;
const MAX_CANDIDATES = 12;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16) || 32));
}

/** 和知网 RSS 一样可能双重转义：解实体 → 去标签，反复几轮 */
function rssText(raw) {
  let text = htmlText(decodeEntities(raw));
  for (let i = 0; i < 3 && /<[^>]+>/.test(text); i += 1) text = htmlText(text);
  return text.replace(/\s+/g, ' ').trim();
}

function attr(tagText, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tagText);
  return m ? decodeEntities(m[2]).trim() : '';
}

function tag(xml, name) {
  const re = new RegExp(`<${name}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${name}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1].trim() : '';
}

function tagAttr(xml, name, attribute) {
  const m = new RegExp(`<${name}\\b[^>]*>`, 'i').exec(xml);
  return m ? attr(m[0], attribute) : '';
}

export function normalizeFeedUrl(value, base = '') {
  const raw = decodeEntities(String(value || '').trim());
  if (!raw) return '';
  try {
    const url = new URL(raw, base || undefined);
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch (_) {
    return '';
  }
}

function inferFeedLabel(text = '', type = '') {
  const label = String(text || '').replace(/\s+/g, ' ').trim();
  const lower = `${label} ${type}`.toLowerCase();
  if (/latest[\s_-]*issue|current[\s_-]*issue|最新/.test(lower)) return label || '最新一期';
  if (/advance|online[\s_-]*first|pre[\s_-]*publication|预发|优先出版/.test(lower)) return label || '预发文章 / Advance Articles';
  if (/open[\s_-]*access|开放获取/.test(lower)) return label || '开放获取';
  if (/editor|精选/.test(lower)) return label || '编辑精选';
  if (/atom/.test(lower)) return label || 'Atom 订阅';
  if (/rss/.test(lower)) return label || 'RSS 订阅';
  return label || '期刊订阅';
}

/**
 * 从期刊主页 HTML 里发现 RSS / Atom 源。
 * 覆盖两种常见写法：
 *   1) <link rel="alternate" type="application/rss+xml" title="RSS Feed - Latest Issue Only" href="…">
 *   2) <a href="…/rss.xml">RSS Feed</a>
 */
export function parseFeedCandidates(html, baseUrl = '') {
  const text = String(html || '');
  const base = normalizeFeedUrl(baseUrl) || '';
  const out = [];
  const seen = new Set();
  const push = (url, label, type) => {
    const normalized = normalizeFeedUrl(url, base);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    out.push({ url: normalized, label: inferFeedLabel(label, type), type: /atom/.test(`${label} ${type}`.toLowerCase()) ? 'atom' : 'rss' });
  };

  for (const match of text.matchAll(/<link\b[^>]*>/gi)) {
    const row = match[0];
    const rel = attr(row, 'rel').toLowerCase();
    const type = attr(row, 'type').toLowerCase();
    if (!/alternate/.test(rel) && !/rss|atom/.test(type)) continue;
    if (!/rss|atom|xml/.test(type) && !/rss|atom/.test(rel)) continue;
    push(attr(row, 'href'), attr(row, 'title') || attr(row, 'aria-label'), type);
  }

  for (const match of text.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const row = match[0];
    const label = rssText(match[1]);
    const href = attr(row, 'href');
    if (!/rss|atom|feed|\.xml(?:$|[?#])/i.test(href)) continue;
    if (!/rss|atom|订阅|feed|issue|article|access|editor/i.test(label)) continue;
    push(href, label, /atom/.test(`${href} ${label}`.toLowerCase()) ? 'application/atom+xml' : 'application/rss+xml');
  }

  return out.slice(0, MAX_CANDIDATES);
}

function shortHash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    h1 = ((h1 ^ text.charCodeAt(i)) * 16777619) >>> 0;
    h2 = ((h2 + text.charCodeAt(i)) * 2654435761) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36).slice(0, 6)}`;
}

export function rssArticleId(journalId, title) {
  const key = String(title || '').replace(/[\s\u3000]+/g, '').toLowerCase();
  return `rss:${shortHash(`${journalId}|${key}`)}`;
}

/**
 * <pubDate>2026</pubDate> / RFC 日期 / ISO 日期都要能认。
 * 只有年份时（JMLR 全站如此）返回 precision='year'：日期仍写成 YYYY-01-01 以便排序，
 * 但界面只显示年份 —— 否则满列表都是「2026-01-01」，看着像同一天上线的 244 篇。
 */
export function rssDateInfo(value) {
  const raw = rssText(value);
  const yearOnly = /^(20\d{2})$/.exec(raw);
  if (yearOnly) return { day: `${yearOnly[1]}-01-01`, precision: 'year' };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return { day: '', precision: '' };
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return { day: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, precision: 'day' };
}

export function rssDateToDay(value) {
  return rssDateInfo(value).day;
}

function authorsOf(raw) {
  const names = [];
  const singles = rssText(tag(raw, 'author') || tag(raw, 'dc:creator'))
    .split(/[;,，；]|\band\b/)
    .map((name) => name.trim())
    .filter(Boolean);
  names.push(...singles);
  // Atom：<author><name>Ada</name></author>
  for (const match of raw.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi)) {
    const name = rssText(tag(match[1], 'name'));
    if (name) names.push(name);
  }
  return [...new Set(names)].slice(0, 30);
}

function doiOf(...parts) {
  const text = decodeEntities(parts.join(' '));
  const m = /(?:doi\s*[:=]\s*)?(10\.\d{4,9}\/[^\s<>"'&]+)/i.exec(text);
  return m ? m[1].replace(/[.,;:)]+$/, '').toLowerCase() : '';
}

function parseEntry(raw, journal = {}, feedLabel = '') {
  const title = rssText(tag(raw, 'title')).slice(0, 300);
  if (!title) return null;
  const linkText = rssText(tag(raw, 'link'));
  const url = normalizeFeedUrl(linkText || tagAttr(raw, 'link', 'href'));
  const abstract = rssText(tag(raw, 'description') || tag(raw, 'summary') || tag(raw, 'content')).slice(0, 4000);
  const doi = doiOf(tag(raw, 'prism:doi'), tag(raw, 'dc:identifier'), url, abstract);
  const stamp = new Date().toISOString();
  const dateInfo = rssDateInfo(tag(raw, 'pubDate') || tag(raw, 'published') || tag(raw, 'updated') || tag(raw, 'dc:date'));
  return {
    id: rssArticleId(journal.id, title),
    journalId: journal.id || '',
    journal: String(journal.title || '').trim(),
    title,
    authors: authorsOf(raw),
    affiliations: [],
    abstract,
    doi,
    originalUrl: url,
    publishedAt: dateInfo.day,
    datePrecision: dateInfo.precision,
    volume: rssText(tag(raw, 'prism:volume')),
    issue: rssText(tag(raw, 'prism:issue')),
    pages: rssText(tag(raw, 'prism:pageRange')),
    articleType: 'journal-article',
    source: feedLabel ? `期刊官网 RSS · ${feedLabel}` : '期刊官网 RSS',
    feedLabel,
    discoveredAt: stamp,
    updatedAt: stamp,
  };
}

export function parseGenericRss(xml, journal = {}) {
  const text = String(xml || '');
  const atom = /<entry\b/i.test(text) && !/<item\b/i.test(text);
  const parts = text.split(new RegExp(`<${atom ? 'entry' : 'item'}\\b[^>]*>`, 'i')).slice(1);
  const partsWithLabel = parts.map((raw) => ({ raw, label: journal.feedLabel || '' }));
  const seen = new Set();
  const out = [];
  for (const { raw, label } of partsWithLabel) {
    const article = parseEntry(raw, journal, label);
    if (!article) continue;
    const key = article.title.replace(/[\s\u3000]+/g, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(article);
  }
  return out;
}

async function fetchOneFeed(url, journal, feedLabel, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  let res;
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' },
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError' || /abort/i.test(String(error?.message || ''));
    throw new Error(aborted ? '期刊官网 RSS 请求超时（可能限流，稍后重试）' : `期刊官网 RSS 请求失败：${error?.message || '网络错误'}`);
  } finally {
    clearTimeout(timer);
  }
  if (res?.ok === false) throw new Error(`期刊官网 RSS 返回 HTTP ${res.status}`);
  let buffer;
  if (typeof res.arrayBuffer === 'function') buffer = new Uint8Array(await res.arrayBuffer());
  else if (typeof res.text === 'function') buffer = new TextEncoder().encode(await res.text());
  else buffer = new TextEncoder().encode(String(res.body || ''));
  if (!buffer.length) throw new Error('期刊官网 RSS 返回了空内容');
  if (buffer.length > MAX_XML) throw new Error('期刊官网 RSS 返回内容异常大，已中止');
  const xml = decodeHtml(buffer, 'application/xml;charset=utf-8');
  const articles = parseGenericRss(xml, { ...journal, feedLabel });
  if (!articles.length) throw new Error('期刊官网 RSS 里没有条目');
  return articles;
}

/**
 * 订阅一个或多个 RSS / Atom 地址。单个源失败不影响其它源；全部失败才报错。
 */
export async function fetchRssArticles(journal, { fetchImpl = globalThis.fetch, timeoutMs = 25000, urls } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持网络请求');
  const feeds = (Array.isArray(urls) ? urls : Array.isArray(journal?.rssFeeds)
    ? journal.rssFeeds.filter((feed) => feed?.enabled !== false).map((feed) => ({ url: feed.url, label: feed.label || '' }))
    : journal?.rssUrl ? [{ url: journal.rssUrl, label: journal.feedLabel || '' }] : [])
    .map((feed) => ({ url: normalizeFeedUrl(feed?.url), label: String(feed?.label || '').slice(0, 80) }))
    .filter((feed) => feed.url);
  if (!feeds.length) throw new Error('该刊还没有配置官网 RSS 地址');

  const results = await Promise.all(feeds.map(async (feed) => {
    try {
      const articles = await fetchOneFeed(feed.url, journal, feed.label, { fetchImpl, timeoutMs });
      return { articles, error: '' };
    } catch (error) {
      return { articles: [], error: `${feed.label || feed.url}：${error?.message || '未知错误'}` };
    }
  }));

  const errors = results.map((result) => result.error).filter(Boolean);
  if (errors.length === feeds.length) throw new Error(errors.join('；'));
  const byTitle = new Map();
  for (const result of results) {
    for (const article of result.articles) {
      const key = article.title.replace(/[\s\u3000]+/g, '').toLowerCase();
      const old = byTitle.get(key);
      if (!old) { byTitle.set(key, article); continue; }
      // 同一篇在多个 feed 里出现：保留信息更全的那条，DOI 不能丢
      if (article.doi && !old.doi) old.doi = article.doi;
      if (article.abstract.length > old.abstract.length) old.abstract = article.abstract;
      if (!old.originalUrl && article.originalUrl) old.originalUrl = article.originalUrl;
      if (!old.publishedAt && article.publishedAt) { old.publishedAt = article.publishedAt; old.datePrecision = article.datePrecision; }
    }
  }
  const articles = [...byTitle.values()].sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  articles.meta = { urls: feeds.map((feed) => feed.url), labels: feeds.map((feed) => feed.label), errors };
  return articles;
}

/** 从期刊主页抓取并识别 RSS 链接，交给「RSS 订阅」面板展示 */
export async function discoverRssFeeds(url, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const normalized = normalizeFeedUrl(url);
  if (!normalized) throw new Error('请输入以 http:// 或 https:// 开头的期刊主页地址');
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持网络请求');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  let res;
  try {
    res = await fetchImpl(normalized, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError' || /abort/i.test(String(error?.message || ''));
    throw new Error(aborted ? '期刊主页请求超时，稍后重试' : `期刊主页请求失败：${error?.message || '网络错误'}`);
  } finally {
    clearTimeout(timer);
  }
  if (res?.ok === false) throw new Error(`期刊主页返回 HTTP ${res.status}`);
  let buffer;
  if (typeof res.arrayBuffer === 'function') buffer = new Uint8Array(await res.arrayBuffer());
  else if (typeof res.text === 'function') buffer = new TextEncoder().encode(await res.text());
  else buffer = new TextEncoder().encode(String(res.body || ''));
  if (!buffer.length) throw new Error('期刊主页返回了空内容');
  if (buffer.length > MAX_HTML) throw new Error('期刊主页内容异常大，已中止');
  const html = decodeHtml(buffer, 'text/html;charset=utf-8');
  const candidates = parseFeedCandidates(html, res.url || normalized);
  if (!candidates.length) throw new Error('没有在这张主页里发现 RSS / Atom 链接，可手动粘贴 feed 地址');
  return candidates;
}
