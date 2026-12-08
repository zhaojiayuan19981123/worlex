// embeddings.js —— 向量嵌入（复用用户已配置的 OpenAI 兼容模型）
//
// 为什么不在应用里内置一个向量模型：
//   本应用是「自带 Key、自带中转」的桌面应用，用户已经配好了 OpenAI 兼容的对话模型；
//   绝大多数中转（硅基流动 / 智谱 / 通义 / OpenAI / Ollama）都同时提供 /embeddings，
//   让用户在「RAG 检索」卡片里选一条配置即可，不必额外装运行时。
//   拿不到向量时**一律降级到 BM25**，检索继续可用 —— 这是本模块最重要的约束。
//
// 这里只做「纯逻辑」：URL / 请求体 / 响应解析 / 缓存键 / 向量归一化。
// 真正发请求的是 server.js（要复用 modelFetch 的代理、超时与重试）。

import { cosineSimilarity } from './ragSearch.js';

export const DEFAULT_EMBEDDING_CONFIG = {
  enabled: false,      // 用户没配嵌入模型时保持关闭：纯 BM25 也能用
  profileId: '',       // 复用哪条模型配置（空 = 跟随当前激活模型）
  model: '',           // 嵌入模型名（空 = 取该配置的 model，多数中转两者同名也可用）
  batchSize: 16,       // 一次请求送多少个块（太大会 413，太小会慢）
  maxChars: 4000,      // 单块送入前截断（嵌入模型上下文通常 8k token）
  timeoutSeconds: 60,
  cacheLimit: 60000,   // 向量缓存条数上限（约 60k × 1024 × 4B ≈ 240MB，超过就淘汰最旧的）
};

function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join(' ');
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

function clampInt(v, fallback, min, max) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeEmbeddingConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_EMBEDDING_CONFIG;
  return {
    enabled: r.enabled === undefined ? d.enabled : !!r.enabled,
    profileId: str(r.profileId).trim(),
    model: str(r.model).trim(),
    batchSize: clampInt(r.batchSize, d.batchSize, 1, 64),
    maxChars: clampInt(r.maxChars, d.maxChars, 200, 20000),
    timeoutSeconds: clampInt(r.timeoutSeconds, d.timeoutSeconds, 5, 300),
    cacheLimit: clampInt(r.cacheLimit, d.cacheLimit, 0, 500000),
  };
}

/**
 * 嵌入端点：Base URL 可能写成 https://x.com、https://x.com/v1、甚至已经带了 /embeddings。
 * 与聊天端点一样，只写域名时补 /v1（见 server.js buildEndpointAttempts 的同款判断）。
 */
export function buildEmbeddingUrl(baseURL) {
  const base = str(baseURL).trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/embeddings$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/embeddings`;
  // 带别的路径（如中转给的 /openai/v1/chat）就换掉末段
  if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, '/embeddings');
  if (/\/responses$/i.test(base)) return base.replace(/\/responses$/i, '/embeddings');
  return `${base}/v1/embeddings`;
}

export function buildEmbeddingBody(model, inputs, options = {}) {
  const list = (Array.isArray(inputs) ? inputs : [inputs]).map((t) => str(t).slice(0, clampInt(options.maxChars, DEFAULT_EMBEDDING_CONFIG.maxChars, 200, 20000)));
  const body = { model: str(model), input: list };
  // encoding_format 只有部分家认；不传反而最兼容（默认就是 float 数组）
  return body;
}

/**
 * 解析响应。兼容三种写法：
 *   1) OpenAI：{ data: [{ embedding: [..], index: 0 }] }
 *   2) 部分中转：{ data: [[..], [..]] }
 *   3) 少数中转直接给 { embeddings: [[..]] }
 * 返回的 vectors 一定与输入顺序对齐；数量对不上则整体判失败（宁可不加向量，也不错位）。
 */
export function parseEmbeddingResponse(json, expected = 0) {
  const j = json && typeof json === 'object' ? json : {};
  const fail = (error) => ({ ok: false, error, vectors: [], dim: 0 });
  const errorText = str(j.error?.message || j.error || j.message || '').trim();
  if (errorText) return fail(errorText);

  let rows = null;
  if (Array.isArray(j.data)) rows = j.data;
  else if (Array.isArray(j.embeddings)) rows = j.embeddings;
  if (!rows) return fail('嵌入接口没有返回 data 字段');

  const vectors = [];
  for (const row of rows) {
    if (Array.isArray(row)) { vectors.push(row.map(Number)); continue; }
    if (row && Array.isArray(row.embedding)) { vectors.push(row.embedding.map(Number)); continue; }
    return fail('嵌入返回格式无法识别（既不是数组，也没有 embedding 字段）');
  }
  if (!vectors.length) return fail('嵌入接口返回了空的向量列表');
  if (expected > 0 && vectors.length !== expected) {
    return fail(`嵌入数量不匹配：请求 ${expected} 条，返回 ${vectors.length} 条`);
  }
  const dim = vectors[0].length;
  if (vectors.some((v) => v.length !== dim)) return fail('嵌入维度不一致');
  if (!dim) return fail('嵌入维度为 0');
  return { ok: true, error: '', vectors, dim, model: str(j.model) };
}

/** 归一化：把向量缩到单位长度，之后余弦就等价于点积，算得更快也更稳 */
export function normalizeVector(vec) {
  if (!Array.isArray(vec) || !vec.length) return [];
  let sum = 0;
  for (const v of vec) { const x = Number(v) || 0; sum += x * x; }
  if (!sum) return [];
  const norm = Math.sqrt(sum);
  return vec.map((v) => (Number(v) || 0) / norm);
}

/**
 * 缓存键：块 id + 文本指纹 + 模型名。
 * 三个都参与，才能保证「改了一句话」「换了一个嵌入模型」都会让旧向量失效 ——
 * 只按块 id 缓存的话，重新解析过的文献会继续用旧向量，检索结果悄悄变错。
 */
export function vectorCacheKey(chunk, model) {
  const id = str(chunk?.id);
  const fp = str(chunk?.fingerprint);
  const m = str(model);
  return id && fp ? `${id}|${fp}|${m}` : '';
}

/** 从缓存里挑出还没算过向量的块（保持原顺序） */
export function missingVectorChunks(chunks, cache, model, maxChars) {
  const out = [];
  for (const c of Array.isArray(chunks) ? chunks : []) {
    const key = vectorCacheKey(c, model);
    if (!key) continue;
    const hit = cache && typeof cache === 'object' ? cache[key] : null;
    if (Array.isArray(hit) && hit.length) continue;
    out.push({ chunk: c, key, text: str(c.text).slice(0, Math.max(200, Number(maxChars) || 4000)) });
  }
  return out;
}

/** 把向量贴回块上（返回新数组，避免原地改调用方的对象） */
export function attachVectors(chunks, cache, model) {
  return (Array.isArray(chunks) ? chunks : []).map((c) => {
    const key = vectorCacheKey(c, model);
    const vec = key && cache ? cache[key] : null;
    return Array.isArray(vec) && vec.length ? { ...c, vec } : c;
  });
}

/** 批量切片：按 batchSize 分组，避免一次请求过大 */
export function batchChunks(items, batchSize) {
  const size = Math.max(1, Math.floor(Number(batchSize) || 16));
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * 淘汰缓存：按插入顺序（Map 的迭代顺序）丢最旧的。
 * 缓存是纯对象，这里借用 Object.keys 的顺序（JS 对象对字符串键保持插入顺序）。
 */
export function pruneVectorCache(cache, limit) {
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  const src = cache && typeof cache === 'object' ? cache : {};
  const keys = Object.keys(src);
  if (!max || keys.length <= max) return src;
  const next = {};
  for (const key of keys.slice(keys.length - max)) next[key] = src[key];
  return next;
}

/** 检索时判断要不要走向量这一路（关闭或缺向量就只走 BM25） */
export function vectorReady(config, chunks) {
  const cfg = normalizeEmbeddingConfig(config);
  if (!cfg.enabled) return false;
  return (Array.isArray(chunks) ? chunks : []).some((c) => Array.isArray(c?.vec) && c.vec.length);
}

/** 测试连接用：把两类失败说人话 */
export function describeEmbeddingFailure(status, detail) {
  const code = Number(status) || 0;
  const text = str(detail).slice(0, 200);
  if (code === 404) return `该服务没有 /embeddings 接口（HTTP 404）。请确认这条配置提供嵌入模型，或改选别家。${text ? ' 详情：' + text : ''}`;
  if (code === 401 || code === 403) return `嵌入接口鉴权失败（HTTP ${code}），请检查 API Key。${text ? ' 详情：' + text : ''}`;
  if (code === 429) return `嵌入接口限流（HTTP 429），稍后再试或调小批量。${text ? ' 详情：' + text : ''}`;
  if (!code) return `连不上嵌入接口：${text || '无响应'}`;
  return `嵌入接口返回 HTTP ${code}${text ? '：' + text : ''}`;
}

/** 供 server.js 计算查询向量：与块共用同一套截断，保证量纲一致 */
export function queryTextForEmbedding(query, maxChars) {
  return str(query).replace(/\s+/g, ' ').trim().slice(0, Math.max(200, Number(maxChars) || 4000));
}

export { cosineSimilarity };
