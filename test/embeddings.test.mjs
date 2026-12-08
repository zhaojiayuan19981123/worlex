// embeddings.test.mjs —— 嵌入端点、响应解析、缓存键、降级判断
//
// 这一层最容易「静默出错」：端点拼错、批量返回错位、换了模型还沿用旧向量，
// 表现出来都是「检索结果怪怪的」，很难归因。所以这里逐条锁死。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_EMBEDDING_CONFIG,
  attachVectors,
  batchChunks,
  buildEmbeddingBody,
  buildEmbeddingUrl,
  describeEmbeddingFailure,
  missingVectorChunks,
  normalizeEmbeddingConfig,
  normalizeVector,
  parseEmbeddingResponse,
  pruneVectorCache,
  queryTextForEmbedding,
  vectorCacheKey,
  vectorReady,
} from '../src/embeddings.js';

test('端点：只写域名补 /v1，已带 /v1 直接接 embeddings，已带 /embeddings 不再重复', () => {
  assert.equal(buildEmbeddingUrl('https://api.siliconflow.cn'), 'https://api.siliconflow.cn/v1/embeddings');
  assert.equal(buildEmbeddingUrl('https://api.siliconflow.cn/v1'), 'https://api.siliconflow.cn/v1/embeddings');
  assert.equal(buildEmbeddingUrl('https://api.openai.com/v1/embeddings'), 'https://api.openai.com/v1/embeddings');
  assert.equal(buildEmbeddingUrl('https://x.com/v1/chat/completions'), 'https://x.com/v1/embeddings');
  assert.equal(buildEmbeddingUrl('https://x.com/v1/responses'), 'https://x.com/v1/embeddings');
  assert.equal(buildEmbeddingUrl(''), '');
});

test('请求体：按 maxChars 截断，空输入也保留结构', () => {
  const body = buildEmbeddingBody('bge-m3', ['x'.repeat(5000)], { maxChars: 800 });
  assert.equal(body.model, 'bge-m3');
  assert.equal(body.input[0].length, 800);
  assert.ok(Array.isArray(buildEmbeddingBody('m', []).input));
});

test('解析：OpenAI 标准格式按 index 顺序返回', () => {
  const r = parseEmbeddingResponse({ data: [{ embedding: [0.1, 0.2], index: 0 }, { embedding: [0.3, 0.4], index: 1 }] }, 2);
  assert.equal(r.ok, true);
  assert.equal(r.dim, 2);
  assert.deepEqual(r.vectors[1], [0.3, 0.4]);
});

test('解析：兼容 data 直接是数组、embeddings 字段两种中转写法', () => {
  assert.equal(parseEmbeddingResponse({ data: [[1, 2]] }, 1).ok, true);
  assert.equal(parseEmbeddingResponse({ embeddings: [[1, 2, 3]] }, 1).ok, true);
});

test('解析：数量不匹配 / 维度不一致 / 上游报错 一律判失败，绝不返回错位向量', () => {
  assert.match(parseEmbeddingResponse({ data: [[1, 2]] }, 3).error, /数量不匹配/);
  assert.match(parseEmbeddingResponse({ data: [[1, 2], [1, 2, 3]] }, 2).error, /维度不一致/);
  assert.match(parseEmbeddingResponse({ error: { message: 'model not found' } }, 1).error, /model not found/);
  assert.equal(parseEmbeddingResponse({}, 1).ok, false);
});

test('归一化：单位长度，零向量返回空数组', () => {
  const v = normalizeVector([3, 4]);
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-9);
  assert.deepEqual(normalizeVector([0, 0]), []);
  assert.deepEqual(normalizeVector(null), []);
});

test('缓存键：块 id / 文本指纹 / 模型 三者任一变化都要换键', () => {
  const c = { id: 'L1#0', fingerprint: 'abcd1234' };
  const k1 = vectorCacheKey(c, 'bge-m3');
  assert.equal(vectorCacheKey(c, 'bge-m3'), k1);
  assert.notEqual(vectorCacheKey({ ...c, fingerprint: 'ffff0000' }, 'bge-m3'), k1);
  assert.notEqual(vectorCacheKey(c, 'text-embedding-3'), k1);
  assert.equal(vectorCacheKey({ id: '' }, 'm'), '');
});

test('增量：只挑还没算过向量的块', () => {
  const chunks = [
    { id: 'A#0', fingerprint: 'f1', text: '甲' },
    { id: 'B#0', fingerprint: 'f2', text: '乙' },
  ];
  const cache = { 'A#0|f1|m': [0.1, 0.2] };
  const missing = missingVectorChunks(chunks, cache, 'm', 4000);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].key, 'B#0|f2|m');
  const attached = attachVectors(chunks, cache, 'm');
  assert.deepEqual(attached[0].vec, [0.1, 0.2]);
  assert.equal(attached[1].vec, undefined);
  // 不改原对象
  assert.equal(chunks[0].vec, undefined);
});

test('批量：按 batchSize 切开，边界不丢不重', () => {
  const items = Array.from({ length: 7 }, (_, i) => i);
  const batches = batchChunks(items, 3);
  assert.deepEqual(batches.map((b) => b.length), [3, 3, 1]);
  assert.deepEqual(batches.flat(), items);
});

test('缓存淘汰：超上限时丢最旧的，没超不动', () => {
  const cache = { a: 1, b: 2, c: 3 };
  assert.deepEqual(Object.keys(pruneVectorCache(cache, 10)), ['a', 'b', 'c']);
  assert.deepEqual(Object.keys(pruneVectorCache(cache, 2)), ['b', 'c']);
  assert.deepEqual(pruneVectorCache(cache, 0), cache);
});

test('是否走向量：关闭或没有任何向量时只走词法', () => {
  const chunks = [{ id: 'A', vec: [1, 0] }];
  assert.equal(vectorReady({ enabled: false }, chunks), false);
  assert.equal(vectorReady({ enabled: true }, [{ id: 'A' }]), false);
  assert.equal(vectorReady({ enabled: true }, chunks), true);
});

test('配置钳制：batchSize 上限 64，maxChars 下限 200', () => {
  const c = normalizeEmbeddingConfig({ enabled: 'yes', batchSize: 999, maxChars: 10 });
  assert.equal(c.enabled, true);
  assert.equal(c.batchSize, 64);
  assert.equal(c.maxChars, 200);
  assert.equal(normalizeEmbeddingConfig(null).enabled, DEFAULT_EMBEDDING_CONFIG.enabled);
});

test('失败提示：404 说清楚是「这家没有嵌入接口」', () => {
  assert.match(describeEmbeddingFailure(404, ''), /没有 \/embeddings 接口/);
  assert.match(describeEmbeddingFailure(401, ''), /鉴权失败/);
  assert.match(describeEmbeddingFailure(0, 'ECONNREFUSED'), /连不上/);
});

test('查询文本同样按 maxChars 截断（与块口径一致）', () => {
  assert.equal(queryTextForEmbedding('a  b\n\nc', 100), 'a b c');
  assert.equal(queryTextForEmbedding('x'.repeat(9000), 4000).length, 4000);
});
