// ragSearch.js —— 块级混合检索（BM25 + 向量 + RRF 融合）与证据块构造
//
// 为什么不直接沿用 knowledgeBase.searchEntries：那是「整篇文献一个条目」的打分，
// 命中之后只能给一句摘要；一篇长论文里真正相关的往往是某一节，整篇打分会被
// 无关章节的重复词稀释。这里按块算分，召回的是「第 4.2 节实验设计」这样的粒度。
//
// 为什么要混合：
//   · 纯词法（BM25）：术语、变量名、方法名命中极准，但同义改写（"数字鸿沟" vs "digital divide"）
//     一个都召不回；
//   · 纯向量：语义 paraphrasing 能召回，但把 "GPT-4" 和 "GPT-3.5" 当成一回事；
//   · RRF（Reciprocal Rank Fusion）按「排名」融合两路结果，不需要把 BM25 分数和余弦相似度
//     强行对齐到同一量纲 —— 这也是业界最稳的做法（Cormack et al. 2009）。
//
// 全部纯函数：不碰网络、不碰磁盘，召回质量可以在单测里用固定语料验证。

import { tokenize } from './knowledgeBase.js';

export const DEFAULT_SEARCH_OPTIONS = {
  bm25K1: 1.2,        // 词频饱和系数
  bm25B: 0.72,        // 长度归一化强度
  titleBoost: 3,      // 标题命中加权
  headingBoost: 2,    // 章节标题命中加权
  rrfK: 60,           // RRF 常数，越大越「平」
  vectorWeight: 1,    // 向量一路在融合中的权重
  bm25Weight: 1,
};

function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join(' ');
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeSearchOptions(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_SEARCH_OPTIONS;
  const f = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);
  return {
    bm25K1: f(o.bm25K1, d.bm25K1),
    bm25B: Math.min(1, f(o.bm25B, d.bm25B)),
    titleBoost: f(o.titleBoost, d.titleBoost),
    headingBoost: f(o.headingBoost, d.headingBoost),
    rrfK: Math.max(1, f(o.rrfK, d.rrfK)),
    vectorWeight: f(o.vectorWeight, d.vectorWeight),
    bm25Weight: f(o.bm25Weight, d.bm25Weight),
  };
}

function termsOf(text) {
  return tokenize(text);
}

/**
 * 块级 BM25。返回 [{ chunk, score, rank }]，score 已按 BM25 公式算好。
 * 标题 / 章节标题命中另外加权 —— 大模型看摘要时也正是先看这两处。
 */
export function bm25Search(chunks, query, options = {}) {
  const opts = normalizeSearchOptions(options);
  const limit = Math.max(1, Math.min(200, Math.floor(num(options.limit, 8))));
  const list = Array.isArray(chunks) ? chunks.filter((c) => c && typeof c === 'object') : [];
  const qTerms = [...new Set(termsOf(query))];
  if (!list.length || !qTerms.length) return [];

  // 统计：df / 平均长度 / 每个块的词频
  const N = list.length;
  const df = new Map();
  const tf = new Map(); // chunk -> Map(term -> count)
  let totalLen = 0;
  for (const c of list) {
    const tokens = Array.isArray(c.tokens) && c.tokens.length ? c.tokens : termsOf(c.text).slice(0, 400);
    const m = new Map();
    for (const t of tokens) m.set(t, (m.get(t) || 0) + 1);
    tf.set(c, m);
    totalLen += tokens.length;
    for (const t of qTerms) if (m.has(t)) df.set(t, (df.get(t) || 0) + 1);
  }
  const avgLen = totalLen / N || 1;

  const scored = [];
  for (const c of list) {
    const m = tf.get(c) || new Map();
    const tokens = Array.isArray(c.tokens) && c.tokens.length ? c.tokens : termsOf(c.text).slice(0, 400);
    const len = tokens.length || 1;
    const titleSet = new Set(termsOf(`${str(c.title)} ${str(c.titleZh)}`));
    const headingSet = new Set(termsOf(str(c.heading)));
    let score = 0;
    for (const t of qTerms) {
      const f = m.get(t) || 0;
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      const norm = 1 - opts.bm25B + opts.bm25B * (len / avgLen);
      let s = idf * ((f * (opts.bm25K1 + 1)) / (f + opts.bm25K1 * norm));
      if (titleSet.has(t)) s *= opts.titleBoost;
      else if (headingSet.has(t)) s *= opts.headingBoost;
      score += s;
    }
    if (score > 0) scored.push({ chunk: c, score: Math.round(score * 10000) / 10000 });
  }
  scored.sort((a, b) => (b.score - a.score) || (num(b.chunk.year) - num(a.chunk.year)) || str(a.chunk.id).localeCompare(str(b.chunk.id)));
  return scored.slice(0, limit).map((row, index) => ({ ...row, rank: index + 1 }));
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 向量召回：块上带 vec 才参与，没算过向量的块自动跳过（降级时就是空数组） */
export function vectorSearch(chunks, queryVec, options = {}) {
  const limit = Math.max(1, Math.min(200, Math.floor(num(options.limit, 8))));
  const q = Array.isArray(queryVec) ? queryVec : [];
  if (!q.length) return [];
  const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : 0;
  const scored = [];
  for (const c of Array.isArray(chunks) ? chunks : []) {
    if (!c || !Array.isArray(c.vec) || !c.vec.length) continue;
    const score = cosineSimilarity(q, c.vec);
    if (score <= minScore) continue;
    scored.push({ chunk: c, score: Math.round(score * 10000) / 10000 });
  }
  scored.sort((a, b) => (b.score - a.score) || str(a.chunk.id).localeCompare(str(b.chunk.id)));
  return scored.slice(0, limit).map((row, index) => ({ ...row, rank: index + 1 }));
}

/**
 * Reciprocal Rank Fusion：score = Σ weight / (k + rank)。
 * 只看排名不看原始分数，因此 BM25 的「0.8」和余弦的「0.62」可以直接相加。
 * 两路都命中的块会得到两份贡献，自然排在只被一路命中的前面。
 */
export function rrfFuse(listA, listB, options = {}) {
  const opts = normalizeSearchOptions(options);
  const k = opts.rrfK;
  const merged = new Map();
  const add = (rows, weight, label) => {
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = str(row?.chunk?.id);
      if (!id) continue;
      const gain = weight / (k + Math.max(1, num(row.rank, 1)));
      const hit = merged.get(id) || { chunk: row.chunk, score: 0, matchedBy: [], bm25: 0, vector: 0 };
      hit.score += gain;
      if (label === 'bm25') hit.bm25 = Math.max(hit.bm25, num(row.score));
      if (label === 'vector') hit.vector = Math.max(hit.vector, num(row.score));
      if (!hit.matchedBy.includes(label)) hit.matchedBy.push(label);
      merged.set(id, hit);
    }
  };
  add(listA, opts.bm25Weight, 'bm25');
  add(listB, opts.vectorWeight, 'vector');
  return [...merged.values()]
    .map((row) => ({ ...row, score: Math.round(row.score * 1000000) / 1000000 }))
    .sort((a, b) => (b.score - a.score) || (num(b.chunk.year) - num(a.chunk.year)) || str(a.chunk.id).localeCompare(str(b.chunk.id)));
}

/**
 * 同一篇文献只留最相关的若干块：模型需要的是「来自哪几篇」，不是某篇的 5 个相邻块。
 * 相邻块（seq 相差 1）会被合并成一段上下文，避免把一句话切成两半交给模型。
 */
export function groupByDocument(hits, options = {}) {
  const maxDocs = Math.max(1, Math.floor(num(options.maxDocs, 6)));
  const maxPerDoc = Math.max(1, Math.floor(num(options.maxPerDoc, 2)));
  const byDoc = new Map();
  for (const row of Array.isArray(hits) ? hits : []) {
    if (!row?.chunk) continue;
    const docId = str(row.chunk.docId);
    if (!byDoc.has(docId)) byDoc.set(docId, []);
    byDoc.get(docId).push(row);
  }
  const docs = [];
  for (const [docId, rows] of byDoc) {
    rows.sort((a, b) => (b.score - a.score) || (num(a.chunk.seq) - num(b.chunk.seq)));
    const picked = [];
    for (const row of rows) {
      if (picked.length >= maxPerDoc) break;
      const adjacent = picked.find((p) => Math.abs(num(p.chunk.seq) - num(row.chunk.seq)) === 1
        && str(p.chunk.heading) === str(row.chunk.heading));
      if (adjacent) {
        // 相邻块合并：谁的 seq 小谁在前，文本拼起来
        const first = num(adjacent.chunk.seq) < num(row.chunk.seq) ? adjacent.chunk : row.chunk;
        const second = first === adjacent.chunk ? row.chunk : adjacent.chunk;
        adjacent.chunk = { ...first, text: `${first.text}\n${second.text}` };
        adjacent.score = Math.max(adjacent.score, row.score);
        continue;
      }
      picked.push({ ...row, chunk: { ...row.chunk } });
    }
    docs.push({ docId, rows: picked, best: picked[0]?.score || 0 });
  }
  docs.sort((a, b) => (b.best - a.best) || str(a.docId).localeCompare(str(b.docId)));
  return docs.slice(0, maxDocs);
}

/** 证据块：编号 + 来源 + 定位（章节）+ 摘录。来源可以是本地库，也可以是连接器。 */
export function buildEvidenceBlock(hits, options = {}) {
  const list = Array.isArray(hits) ? hits : [];
  const charLimit = Math.max(200, Math.floor(num(options.charLimit, 900)));
  const lines = [];
  let n = 0;
  for (const h of list) {
    if (!h || typeof h !== 'object') continue;
    const text = str(h.text || h.snippet || h.chunk?.text).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    n += 1;
    const title = str(h.title || h.chunk?.title) || '未命名';
    const titleZh = str(h.titleZh || h.chunk?.titleZh);
    const heading = str(h.heading || h.chunk?.heading);
    const source = str(h.sourceLabel) || '本地知识库';
    const meta = [titleZh && titleZh !== title ? titleZh : '', str(h.journal || h.chunk?.journal), str(h.year || h.chunk?.year)].filter(Boolean).join(' · ');
    let block = `[${n}] ${title}`;
    if (meta) block += `（${meta}）`;
    block += `\n来源：${source}${heading ? ` · 位置：${heading}` : ''}`;
    if (h.url) block += `\n链接：${str(h.url)}`;
    block += `\n摘录：${text.slice(0, charLimit)}`;
    lines.push(block);
  }
  const instruction = '请基于以上证据作答：引用时写 [编号]（如 [1]）；证据不足时明确说明缺什么，不要编造；'
    + '如果同一结论有多条证据，引用最直接的那条。';
  const body = lines.join('\n\n');
  return body ? `${body}\n\n${instruction}` : instruction;
}

/**
 * 前端引用卡片用的精简结构（不把全文块回传给浏览器）。
 *
 * ★ 编号等于命中顺序，**不做去重**：证据块里的 [1][2][3] 与这里的一一对齐。
 *   早先在引用这边按「文献 + 章节」去重，结果同一篇文献的两个无标题块会被合并，
 *   于是证据块里出现 [3]、参考文献却只到 [2]，用户按编号点过去就对不上。
 *   同一篇的不同章节本来就该各占一条（chip 上标了位置）。
 */
export function citationsFromHits(hits, options = {}) {
  const max = Math.max(1, Math.floor(num(options.max, 24)));
  const out = [];
  for (const h of Array.isArray(hits) ? hits : []) {
    const docId = str(h?.docId || h?.chunk?.docId) || `ext:${str(h?.id)}`;
    out.push({
      index: out.length + 1,
      id: docId,
      title: str(h?.title || h?.chunk?.title),
      titleZh: str(h?.titleZh || h?.chunk?.titleZh),
      authors: h?.authors || h?.chunk?.authors || [],
      journal: str(h?.journal || h?.chunk?.journal),
      year: num(h?.year || h?.chunk?.year),
      heading: str(h?.heading || h?.chunk?.heading),
      sourceType: str(h?.sourceType) || 'local',
      sourceLabel: str(h?.sourceLabel) || '本地知识库',
      url: str(h?.url),
      snippet: str(h?.text || h?.chunk?.text).replace(/\s+/g, ' ').trim().slice(0, 180),
    });
    if (out.length >= max) break;
  }
  return out;
}

/** 把检索命中拍平成给证据块/引用用的统一结构 */
export function hitsFromRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const c = row?.chunk || {};
    return {
      id: c.id,
      docId: c.docId,
      title: c.title,
      titleZh: c.titleZh,
      authors: c.authors,
      journal: c.journal,
      year: c.year,
      heading: c.heading,
      text: c.text,
      score: row?.score || 0,
      matchedBy: row?.matchedBy || [],
      sourceType: 'local',
      sourceLabel: '本地知识库',
    };
  });
}
