// ragAgent.js —— 多步 agent 检索编排（本应用里「agent RAG」的落点）
//
// 与旧实现的差别：
//   旧：问题原文 → 一次 BM25 → 前 8 篇 → 拼进提示词。
//   新：问题 →（改写/拆解成多个检索式）→ 本地知识库 + 业务系统**并行**检索
//       → RRF 融合 →（模型重排）→ 判断证据够不够 → 不够就换角度再检索一轮 → 带编号证据作答。
//
// 为什么值得多花这一轮：
//   用户问「数字鸿沟对农户收入的影响」，词面检索召回的是含「数字鸿沟」的任意段落；
//   改写后的检索式会同时问「digital divide rural household income」「互联网使用 农户收入」，
//   而业务系统里可能叫「信息化水平」。单次检索不可能同时命中这三种表述。
//
// 本模块**不碰网络**：LLM 改写、本地检索、连接器检索、重排都以函数注入，
// 这样单测可以用固定语料与假 LLM 精确验证「检索了几轮、每轮发了什么」。
//
// 依赖注入约定：
//   deps.rewrite({ query, reason, missing }) -> Promise<string[]>        // 返回若干检索式
//   deps.searchLocal(query)                -> Promise<rows[]>            // [{chunk, score, rank}]
//   deps.searchRemote(query)               -> Promise<items[]>           // 连接器结果（已带 score）
//   deps.rerank({ query, hits })           -> Promise<{hits?, ranking?, note?}>
//   deps.onStep(step)                       -> void                       // 可选的实时进度回调

import { rrfFuse, groupByDocument, hitsFromRows, normalizeSearchOptions } from './ragSearch.js';

export const DEFAULT_AGENT_OPTIONS = {
  maxRounds: 2,        // 最多检索几轮（含首轮）；每多一轮多一次模型改写 + 一次检索
  queriesPerRound: 3,  // 每轮最多用几个检索式
  localTopK: 40,       // 本地 BM25/向量召回条数（融合前的候选池）
  remoteLimit: 5,      // 每个连接器每轮取几条
  maxDocs: 6,          // 最终交给模型的文献数
  maxPerDoc: 2,        // 单篇最多几块
  minEvidence: 3,      // 少于这个条数就认为证据不足，进入下一轮
  minTopScore: 0,      // 融合分数低于此值也算证据不足（0 = 不看分数，只看条数）
  rerank: true,        // 是否让模型重排
  expand: true,        // 首轮证据不足时是否再检索一轮
  budgetMs: 12000,     // 检索总预算（不含模型改写/重排）—— 业务系统慢时先保本地结果
};

// 业务系统结果在融合时的固定权重（见 fuseWithRemote）
const REMOTE_WEIGHT = 1.15;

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

function clampInt(v, fallback, min, max) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeAgentOptions(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_AGENT_OPTIONS;
  return {
    maxRounds: clampInt(r.maxRounds, d.maxRounds, 1, 4),
    queriesPerRound: clampInt(r.queriesPerRound, d.queriesPerRound, 1, 6),
    localTopK: clampInt(r.localTopK, d.localTopK, 5, 200),
    remoteLimit: clampInt(r.remoteLimit, d.remoteLimit, 1, 20),
    maxDocs: clampInt(r.maxDocs, d.maxDocs, 1, 12),
    maxPerDoc: clampInt(r.maxPerDoc, d.maxPerDoc, 1, 5),
    minEvidence: clampInt(r.minEvidence, d.minEvidence, 0, 20),
    minTopScore: Math.max(0, num(r.minTopScore, d.minTopScore)),
    rerank: r.rerank === undefined ? d.rerank : !!r.rerank,
    expand: r.expand === undefined ? d.expand : !!r.expand,
    budgetMs: clampInt(r.budgetMs, d.budgetMs, 1000, 60000),
  };
}

/** 检索式清洗：去重、去空、截断，最多保留 n 个 */
export function normalizeQueries(list, max) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const q = str(item).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!q) continue;
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
    if (out.length >= Math.max(1, max)) break;
  }
  return out;
}

/**
 * 多检索式的 RRF 融合：每个检索式贡献一趟排名。
 * 用「排名」而不是分数，是因为不同检索式下的 BM25 分数量纲不可比。
 */
export function fuseRankedLists(lists, options = {}) {
  const k = Math.max(1, num(normalizeSearchOptions(options).rrfK, 60));
  const merged = new Map();
  for (const rows of Array.isArray(lists) ? lists : []) {
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = str(row?.chunk?.id);
      if (!id) continue;
      const rank = Math.max(1, num(row.rank, 1));
      const hit = merged.get(id) || { chunk: row.chunk, score: 0, matchedBy: [], rounds: 0, external: row.external || null };
      hit.score += 1 / (k + rank);
      hit.rounds += 1;
      // external 是连接器结果的原始记录（带 url / sourceLabel），融合后必须保留：
      // 丢了它，证据块里就会出现「本地知识库 · 一条其实来自业务系统的结果」
      if (row.external && !hit.external) hit.external = row.external;
      for (const m of Array.isArray(row.matchedBy) ? row.matchedBy : ['bm25']) {
        if (!hit.matchedBy.includes(m)) hit.matchedBy.push(m);
      }
      merged.set(id, hit);
    }
  }
  return [...merged.values()]
    .map((row) => ({ ...row, score: Math.round(row.score * 1e6) / 1e6 }))
    .sort((a, b) => (b.score - a.score) || (num(b.chunk?.year) - num(a.chunk?.year)) || str(a.chunk?.id).localeCompare(str(b.chunk?.id)));
}

/** 外部（连接器）结果参与同一套排序：按自身 score 排名后给 RRF 贡献 */
export function fuseWithRemote(localRows, remoteItems, options = {}) {
  const rankedLocal = (Array.isArray(localRows) ? localRows : []).map((row, i) => ({ ...row, rank: num(row?.rank, 0) || i + 1 }));
  const local = fuseRankedLists([rankedLocal], options);
  const remoteSorted = (Array.isArray(remoteItems) ? remoteItems : [])
    .slice()
    .sort((a, b) => (num(b.score) - num(a.score)) || str(a.title).localeCompare(str(b.title)));
  const remoteRows = remoteSorted.map((item, i) => ({
    chunk: {
      id: str(item.id) || `${str(item.sourceLabel)}:${i}`,
      docId: str(item.docId || item.id),
      title: str(item.title),
      text: str(item.snippet || item.text),
      heading: str(item.heading || '业务系统检索结果'),
      year: num(item.year),
      journal: str(item.sourceLabel),
      authors: Array.isArray(item.authors) ? item.authors : [],
    },
    score: num(item.score),
    rank: i + 1,
    matchedBy: ['remote'],
    external: item,
  }));
  const withRemote = fuseRankedLists([remoteRows], options)
    // 外部结果加一点固定权重：用户是主动把这些系统接进来的，同样排名下它更值得先看一眼。
    // 只乘在融合分上，所以不会改变「业务系统内部」的相对顺序。
    .map((row) => ({ ...row, score: Math.round(row.score * REMOTE_WEIGHT * 1e6) / 1e6 }));
  // 本地与外部各自融合后放在一个池子里，按「融合分」再排一次；
  // 外部结果再加一点固定权重（用户主动接进来的系统，值得优先看一眼）
  const pool = new Map();
  for (const row of local) pool.set(str(row.chunk.id), { ...row });
  for (const row of withRemote) {
    const id = str(row.chunk.id);
    const base = pool.get(id);
    if (base) {
      base.score += row.score;
      if (!base.external && row.external) base.external = row.external;
    } else pool.set(id, { ...row });
  }
  return [...pool.values()].sort((a, b) => (b.score - a.score) || str(a.chunk?.id).localeCompare(str(b.chunk?.id)));
}

/** 判断证据够不够：条数与最高分双条件，任一不达标就算不足 */
export function evidenceSufficient(hits, options) {
  const opts = normalizeAgentOptions(options);
  const list = Array.isArray(hits) ? hits : [];
  if (list.length < opts.minEvidence) return false;
  if (opts.minTopScore > 0 && num(list[0]?.score) < opts.minTopScore) return false;
  return true;
}

/**
 * 应用模型重排。ranking 允许两种形状：
 *   [{id, score}] 或 [{index, score}]（index 从 1 开始，对应 hits 顺序）
 * 只信任「重排里有提到的」，没提到的保持原顺序排在后面 —— 模型漏项的常见后果是
 * 把真正相关的那条丢掉，这里不做「只留重排结果」的激进处理。
 *
 * ★ 关键：重排之后要把 row.score 改写成「按新名次的递减分」。
 *   下游 groupByDocument / 证据块都按 score 排序，只改数组顺序的话，
 *   分组时会被原来的融合分重新排回去，重排等于白做（v3.6.0 首版就是这个 bug）。
 */
export function applyRerank(hits, ranking) {
  const list = Array.isArray(hits) ? hits : [];
  const rows = Array.isArray(ranking) ? ranking : [];
  if (!list.length || !rows.length) return list;
  const scoreById = new Map();
  rows.forEach((row, i) => {
    const score = num(row?.score ?? row?.relevance, 0) || rows.length - i;
    const id = str(row?.id);
    if (id) { scoreById.set(id, score); return; }
    const idx = num(row?.index, 0);
    if (idx > 0 && idx <= list.length) scoreById.set(str(list[idx - 1]?.chunk?.id), score);
  });
  const withScore = list.map((h, i) => {
    const s = scoreById.get(str(h?.chunk?.id));
    return { ...h, rerankScore: s === undefined ? null : s, _i: i };
  });
  withScore.sort((a, b) => {
    const sa = a.rerankScore === null ? -1 : a.rerankScore;
    const sb = b.rerankScore === null ? -1 : b.rerankScore;
    if (sb !== sa) return sb - sa;
    return a._i - b._i;
  });
  const n = withScore.length;
  return withScore.map(({ _i, ...rest }, idx) => ({ ...rest, fusedScore: rest.score, score: (n - idx) / n }));
}

/**
 * 主入口：跑一轮（或多轮）agent 检索。
 *
 * @returns {Promise<{hits, citations, steps, warnings, queries, rounds, ms}>}
 *   hits 已按「同一篇文献合并、每篇最多 maxPerDoc 块」整理好，可直接喂给 buildEvidenceBlock
 */
export async function runAgentRetrieval(input = {}) {
  const query = str(input.query).trim();
  const opts = normalizeAgentOptions(input.options);
  const deps = input.deps && typeof input.deps === 'object' ? input.deps : {};
  const onStep = typeof deps.onStep === 'function' ? deps.onStep : null;
  const startedAt = Date.now();
  const steps = [];
  const warnings = [];
  const step = (phase, label, detail = '', count = null) => {
    const row = { phase, label, detail: str(detail).slice(0, 200), count, at: Date.now() - startedAt };
    steps.push(row);
    try { onStep?.(row); } catch { /* 进度回调失败不影响检索 */ }
  };

  if (!query) {
    return { hits: [], citations: [], steps, warnings: ['问题为空'], queries: [], rounds: 0, ms: 0 };
  }

  const safe = async (fn, fallback, label) => {
    try { return await fn(); } catch (e) {
      warnings.push(`${label}失败：${str(e?.message || e).slice(0, 120)}`);
      return fallback;
    }
  };

  // ---- 1. 查询改写（失败就用原问题，绝不因此不检索）----
  step('rewrite', '拆解问题', '正在把问题拆成多个检索式');
  const firstQueries = deps.rewrite
    ? await safe(() => deps.rewrite({ query, reason: 'initial' }), [], '查询改写')
    : [];
  let queries = normalizeQueries([query, ...(Array.isArray(firstQueries) ? firstQueries : [])], opts.queriesPerRound);
  step('rewrite', '检索式已就绪', queries.join(' | '), queries.length);

  const allLocalLists = [];
  const allRemote = [];
  let rounds = 0;

  const runRound = async (roundQueries, roundIndex) => {
    rounds = roundIndex + 1;
    const localLists = [];
    const remoteItems = [];
    for (const q of roundQueries) {
      if (deps.searchLocal) {
        const rows = await safe(() => deps.searchLocal(q), [], `本地检索（${q}）`);
        if (Array.isArray(rows) && rows.length) localLists.push(rows);
        step('local', '本地知识库', `「${q}」命中 ${Array.isArray(rows) ? rows.length : 0} 块`, Array.isArray(rows) ? rows.length : 0);
      }
      if (deps.searchRemote) {
        const items = await safe(() => deps.searchRemote(q), [], `业务系统检索（${q}）`);
        if (Array.isArray(items) && items.length) remoteItems.push(...items);
        step('remote', '业务系统', `「${q}」返回 ${Array.isArray(items) ? items.length : 0} 条`, Array.isArray(items) ? items.length : 0);
      }
    }
    allLocalLists.push(...localLists);
    allRemote.push(...remoteItems);
    const fused = fuseWithRemote(fuseRankedLists(localLists, opts), remoteItems, opts);
    step('fuse', '融合排序', `本轮 ${fused.length} 条候选（RRF：词法 + 向量 + 业务系统）`, fused.length);
    return fused;
  };

  // 每轮各自融合一次，最后把所有轮次再做一次 RRF：
  // 一个块如果在两轮里都被召回，说明它对这个问题确实重要（而不是某个检索式的偶然命中）。
  const asRanked = (rows) => rows.map((row, i) => ({ ...row, rank: i + 1 }));
  const roundLists = [];
  let fused = await runRound(queries, 0);
  roundLists.push(asRanked(fused));
  let elapsed = Date.now() - startedAt;

  // ---- 2. 证据不足时补检索（最多 maxRounds 轮）----
  while (opts.expand && rounds < opts.maxRounds && elapsed < opts.budgetMs && !evidenceSufficient(fused, opts)) {
    const missing = Math.max(0, opts.minEvidence - fused.length);
    step('expand', '证据不足，补检索', `当前 ${fused.length} 条，目标 ${opts.minEvidence} 条`);
    const extra = await safe(
      () => deps.rewrite?.({ query, reason: 'expand', missing, tried: queries }),
      [], '补检索改写',
    );
    const next = normalizeQueries(Array.isArray(extra) ? extra : [], opts.queriesPerRound)
      .filter((q) => !queries.includes(q));
    if (!next.length) { warnings.push('补检索没有产出新的检索式，停在上一轮结果'); break; }
    queries = normalizeQueries([...queries, ...next], opts.queriesPerRound * opts.maxRounds);
    const more = await runRound(next, rounds);
    roundLists.push(asRanked(more));
    fused = fuseRankedLists(roundLists, opts);
    elapsed = Date.now() - startedAt;
  }

  // ---- 3. 重排（可选）----
  let ordered = fused;
  if (opts.rerank && deps.rerank && fused.length > 1) {
    step('rerank', '模型重排', `对 ${fused.length} 条候选按相关性重排`);
    const result = await safe(() => deps.rerank({ query, hits: hitsFromRows(fused) }), null, '重排');
    const ranking = Array.isArray(result) ? result : (Array.isArray(result?.ranking) ? result.ranking : []);
    if (ranking.length) {
      ordered = applyRerank(fused, ranking);
      step('rerank', '重排完成', `前 3 条已按相关性调整`, ordered.length);
    } else {
      warnings.push('重排没有返回可用结果，沿用融合排序');
    }
  }

  // ---- 4. 同一篇文献合并 ----
  const grouped = groupByDocument(ordered, { maxDocs: opts.maxDocs, maxPerDoc: opts.maxPerDoc });
  const finalHits = [];
  for (const doc of grouped) {
    for (const row of doc.rows) {
      const c = row.chunk || {};
      const external = row.external;
      finalHits.push({
        id: str(c.id),
        docId: str(c.docId || c.id),
        title: str(external?.title || c.title),
        titleZh: str(c.titleZh),
        authors: Array.isArray(external?.authors) && external.authors.length ? external.authors : (c.authors || []),
        journal: str(c.journal),
        year: num(external?.year || c.year),
        heading: str(c.heading),
        text: str(external?.snippet || c.text),
        url: str(external?.url || ''),
        score: num(row.score),
        matchedBy: row.matchedBy || [],
        sourceType: external ? 'connector' : 'local',
        sourceLabel: external ? str(external.sourceLabel) : '本地知识库',
      });
    }
  }
  step('done', '检索完成', `${finalHits.length} 条证据，${grouped.length} 篇文献，${rounds} 轮检索`, finalHits.length);

  return {
    hits: finalHits,
    citations: [],
    steps,
    warnings,
    queries,
    rounds,
    ms: Date.now() - startedAt,
  };
}

export { rrfFuse };
