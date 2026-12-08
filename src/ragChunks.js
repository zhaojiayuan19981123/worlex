// ragChunks.js —— 本地知识库分块（RAG 的底座）
//
// 为什么要分块：
//   旧实现把一篇文献的全文截成 20000 字当成「一个条目」塞进索引（见 knowledgeBase.buildEntry）。
//   一篇 40 页的论文有 6 万字，截断之后后半篇（实验、结论）根本没进索引；
//   而检索命中之后也是把整篇摘要丢给模型，模型看不到「命中在第几节」。
//   分成 ~900 字的块以后：召回精度按段落算、证据能定位到章节、上下文预算也不会被一篇文献吃掉。
//
// 设计约束：
//   1) 纯函数、不碰网络、不碰 fs —— 分块结果要能在单测里逐字对比；
//   2) 中文先按句切、英文按词边界切，尽量不把一句话劈成两半（劈开会导致向量语义漂移）；
//   3) 指纹只跟文本有关，用来做增量：文本没变就不重新算向量。
//
// 见 src/ragSearch.js（检索）、src/embeddings.js（向量）、src/ragAgent.js（多步检索）。

import { tokenize } from './knowledgeBase.js';

export const DEFAULT_CHUNK_OPTIONS = {
  maxChars: 900,        // 单块目标长度（中文按字，英文约 500 词）
  minChars: 220,        // 小于这个长度的尾块并入上一块，避免「一句话一块」
  overlapChars: 120,    // 硬切时的重叠，保证跨块句子两边都能查到
  maxChunksPerDoc: 80,  // 单篇上限：超长论文（书稿级别）不必把整本都索引
  metaChunk: true,      // 额外产出一个「题录 + 摘要 + 结论」块，摘要类问题优先命中它
};

function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join(' ');
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

function toInt(v, fallback, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeChunkOptions(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_CHUNK_OPTIONS;
  return {
    maxChars: toInt(o.maxChars, d.maxChars, 200, 4000),
    minChars: toInt(o.minChars, d.minChars, 0, 2000),
    overlapChars: toInt(o.overlapChars, d.overlapChars, 0, 800),
    maxChunksPerDoc: toInt(o.maxChunksPerDoc, d.maxChunksPerDoc, 1, 500),
    metaChunk: o.metaChunk === undefined ? d.metaChunk : !!o.metaChunk,
  };
}

/** FNV-1a 32 位：文本指纹，用于增量索引与向量缓存键 */
export function fingerprint(text) {
  const s = str(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 按 Markdown 标题切节。解析产出的全文本来就是 Markdown（见 pdfParser），
 * 标题就是天然的语义边界；没有标题的文件整篇算一节。
 */
export function splitSections(text) {
  const raw = str(text).replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  const lines = raw.split('\n');
  const sections = [];
  let heading = '';
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) sections.push({ heading, body });
    buf = [];
  };
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      flush();
      heading = m[2].replace(/[#*`]/g, '').trim().slice(0, 120);
      continue;
    }
    buf.push(line);
  }
  flush();
  return sections;
}

/** 段落切分：空行分段；单行超长（表格、参考文献）再按句号拆 */
function splitParagraphs(body, maxChars) {
  const out = [];
  for (const block of str(body).split(/\n{2,}/)) {
    const p = block.trim();
    if (!p) continue;
    if (p.length <= maxChars) { out.push(p); continue; }
    // 超长段落按句末标点切，标点跟着句子走
    const parts = p.split(/(?<=[。！？!?；;])\s*/).filter((s) => s.trim());
    if (parts.length <= 1) { out.push(p); continue; }
    let cur = '';
    for (const part of parts) {
      if (cur && cur.length + part.length > maxChars) { out.push(cur.trim()); cur = ''; }
      cur += part;
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out;
}

/** 把段落装进不超过 maxChars 的块；单段仍超长时硬切并保留 overlap */
function packParagraphs(paragraphs, opts) {
  const { maxChars, overlapChars } = opts;
  const out = [];
  let cur = '';
  const push = () => { const t = cur.trim(); if (t) out.push(t); cur = ''; };
  for (const p of paragraphs) {
    if (p.length > maxChars) {
      push();
      for (let i = 0; i < p.length; i += maxChars - overlapChars) {
        const piece = p.slice(i, i + maxChars).trim();
        if (piece) out.push(piece);
        if (i + maxChars >= p.length) break;
      }
      continue;
    }
    if (cur && cur.length + 1 + p.length > maxChars) push();
    cur = cur ? `${cur}\n${p}` : p;
  }
  push();
  return out;
}

/** 题录块：标题 / 作者 / 期刊 / 关键词 / 摘要 / 结论，摘要类问题命中它最省预算 */
function metaTextOf(entry) {
  const parts = [];
  const title = str(entry?.title).trim();
  const titleZh = str(entry?.titleZh).trim();
  if (title) parts.push(`题名：${title}`);
  if (titleZh) parts.push(`中文译名：${titleZh}`);
  const authors = Array.isArray(entry?.authors) ? entry.authors.map(str).filter(Boolean) : [];
  if (authors.length) parts.push(`作者：${authors.join(', ')}`);
  const meta = [str(entry?.journal), str(entry?.year)].filter(Boolean).join(' · ');
  if (meta) parts.push(`出处：${meta}`);
  const keywords = Array.isArray(entry?.keywords) ? entry.keywords.map(str).filter(Boolean) : [];
  if (keywords.length) parts.push(`关键词：${keywords.join('；')}`);
  const abstract = str(entry?.summary || entry?.abstract).trim();
  if (abstract) parts.push(`摘要：${abstract}`);
  for (const [label, value] of [['研究问题', entry?.researchQuestion], ['方法', entry?.method], ['核心发现', entry?.coreFindings], ['结论', entry?.conclusion]]) {
    const t = str(value).trim();
    if (t) parts.push(`${label}：${t}`);
  }
  return parts.join('\n');
}

function makeChunk(entry, seq, text, heading, kind) {
  return {
    id: `${str(entry?.id)}#${seq}`,
    docId: str(entry?.id),
    seq,
    kind,
    heading: str(heading).slice(0, 120),
    text,
    charCount: text.length,
    fingerprint: fingerprint(text),
    tokens: [...new Set(tokenize(text))].slice(0, 240),
    title: str(entry?.title),
    titleZh: str(entry?.titleZh),
    authors: Array.isArray(entry?.authors) ? entry.authors.map(str).filter(Boolean) : [],
    journal: str(entry?.journal),
    year: Number(entry?.year) || 0,
  };
}

/**
 * 单篇文献 → 块列表。
 * entry 允许来自 knowledgeBase.buildEntry（带 text）或原始文献记录（带 abstract / summary）。
 */
export function chunkEntry(entry, options = {}) {
  const opts = normalizeChunkOptions(options);
  const id = str(entry?.id).trim();
  if (!id) return [];
  const chunks = [];
  let seq = 0;

  if (opts.metaChunk) {
    const meta = metaTextOf(entry);
    if (meta.trim()) {
      chunks.push(makeChunk(entry, seq, meta.slice(0, opts.maxChars * 2), '题录与摘要', 'meta'));
      seq += 1;
    }
  }

  // 正文：优先用全文，没有全文就只用摘要块（已经由 meta 覆盖）
  const body = str(entry?.fullText || entry?.text).trim();
  const sections = body ? splitSections(body) : [];
  for (const section of sections) {
    const paragraphs = splitParagraphs(section.body, opts.maxChars);
    for (const piece of packParagraphs(paragraphs, opts)) {
      if (chunks.length >= opts.maxChunksPerDoc) break;
      const text = section.heading ? `${section.heading}\n${piece}` : piece;
      chunks.push(makeChunk(entry, seq, text, section.heading, 'body'));
      seq += 1;
    }
    if (chunks.length >= opts.maxChunksPerDoc) break;
  }

  // 收尾：太短的尾块并进上一块（同一节内），避免出现「参考文献」三个字单独成块
  const merged = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && c.kind === 'body' && prev.kind === 'body' && c.text.length < opts.minChars && prev.heading === c.heading
      && prev.text.length + c.text.length + 1 <= opts.maxChars * 1.4) {
      prev.text = `${prev.text}\n${c.text}`;
      prev.charCount = prev.text.length;
      prev.fingerprint = fingerprint(prev.text);
      prev.tokens = [...new Set(tokenize(prev.text))].slice(0, 240);
      continue;
    }
    merged.push(c);
  }
  return merged;
}

/**
 * 整个文库 → 块索引。
 * stats 里带上 chars / docsWithFullText，前端「知识库」卡片直接显示，不必再算一遍。
 */
export function buildChunkIndex(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const opts = normalizeChunkOptions(options);
  const chunks = [];
  let docs = 0;
  let chars = 0;
  let withFullText = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const body = str(entry?.fullText || entry?.text).trim();
    const own = chunkEntry(entry, opts);
    if (!own.length) continue;
    docs += 1;
    if (body) withFullText += 1;
    for (const c of own) { chunks.push(c); chars += c.charCount; }
  }
  const builtAt = options?.now instanceof Date ? options.now.toISOString()
    : (typeof options?.now === 'string' && options.now ? options.now : new Date().toISOString());
  return {
    version: 2,
    builtAt,
    options: opts,
    chunks,
    stats: { documents: docs, withFullText, chunks: chunks.length, chars },
  };
}

/** 增量：只保留指纹没变的块（用于避免重复算向量） */
export function changedChunks(prevChunks, nextChunks) {
  const prev = new Map();
  for (const c of Array.isArray(prevChunks) ? prevChunks : []) prev.set(c?.id, c?.fingerprint);
  const changed = [];
  for (const c of Array.isArray(nextChunks) ? nextChunks : []) {
    if (prev.get(c?.id) !== c?.fingerprint) changed.push(c);
  }
  return changed;
}
