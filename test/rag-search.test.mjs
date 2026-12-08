// rag-search.test.mjs —— 混合检索：BM25、余弦、RRF 融合、同篇合并、证据块与引用
//
// 锁住的行为：
//   1) 词面命中：标题 / 章节标题命中的块排在前（大模型先看的就是这两处）；
//   2) 向量命中：语义相近但用词不同的块能被召回，且维度不一致时不炸；
//   3) RRF：两路都命中的块一定排在只被一路命中的前面；
//   4) 同篇合并：一篇文献最多留 maxPerDoc 块，相邻块合并成一段；
//   5) 证据块：带编号、来源、位置，引用结构与证据块编号一致。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bm25Search,
  buildEvidenceBlock,
  citationsFromHits,
  cosineSimilarity,
  groupByDocument,
  hitsFromRows,
  rrfFuse,
  vectorSearch,
} from '../src/ragSearch.js';
import { chunkEntry } from '../src/ragChunks.js';

function chunk(id, text, extra = {}) {
  return {
    id: `${id}#0`,
    docId: id,
    seq: 0,
    heading: extra.heading || '',
    text,
    title: extra.title || '',
    titleZh: '',
    authors: [],
    journal: '',
    year: extra.year || 2024,
    tokens: text.toLowerCase().match(/[a-z][a-z0-9]*/g) || [],
    vec: extra.vec || null,
  };
}

const CHUNKS = [
  chunk('A', 'digital divide reduces rural household income significantly', { title: 'Digital divide and income' }),
  chunk('B', '面板数据估计结果显示数字鸿沟显著降低农户收入', { title: '数字鸿沟与农户收入' }),
  chunk('C', 'climate policy uncertainty and corporate investment', { title: 'Climate policy' }),
];

test('BM25：标题命中的块分数更高', () => {
  const rows = bm25Search(CHUNKS, 'digital divide', { limit: 5 });
  assert.ok(rows.length >= 1);
  assert.equal(rows[0].chunk.docId, 'A');
  assert.ok(rows[0].score > 0);
});

test('BM25：中文查询也能命中中文块', () => {
  const rows = bm25Search(CHUNKS, '数字鸿沟 农户收入', { limit: 5 });
  assert.equal(rows[0]?.chunk.docId, 'B');
});

test('BM25：完全不相关的查询返回空（不会硬塞结果）', () => {
  assert.deepEqual(bm25Search(CHUNKS, 'quantum chromodynamics lattice', { limit: 5 }), []);
  assert.deepEqual(bm25Search(CHUNKS, '', { limit: 5 }), []);
});

test('余弦：同向为 1，正交为 0，长度不一致为 0', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
  assert.equal(cosineSimilarity(null, [1]), 0);
});

test('向量检索：按相似度排序，没算过向量的块被跳过', () => {
  const withVec = [
    chunk('A', 'x', { vec: [0.9, 0.1] }),
    chunk('B', 'y', { vec: [0.2, 0.9] }),
    chunk('C', 'z'),
  ];
  const rows = vectorSearch(withVec, [1, 0], { limit: 5 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].chunk.docId, 'A');
});

test('RRF 融合：两路都命中的排第一，且能看出命中来源', () => {
  const a = chunk('A', 'alpha beta', { vec: [1, 0] });
  const b = chunk('B', 'beta only');
  const bm = [{ chunk: a, score: 3, rank: 1 }, { chunk: b, score: 1, rank: 2 }];
  const vec = [{ chunk: b, score: 0.9, rank: 1 }];
  const fused = rrfFuse(bm, vec, {});
  assert.equal(fused[0].chunk.docId, 'B', 'B 被两路命中，应排第一');
  assert.deepEqual(fused.find((r) => r.chunk.docId === 'B').matchedBy.sort(), ['bm25', 'vector']);
});

test('同篇合并：每篇最多 maxPerDoc 块，相邻块拼成一段', () => {
  const c1 = { ...chunk('A', '第一段。'), seq: 1, heading: '方法' };
  const c2 = { ...chunk('A', '第二段。'), id: 'A#2', seq: 2, heading: '方法' };
  const c3 = { ...chunk('A', '第三段。'), id: 'A#3', seq: 3, heading: '方法' };
  const rows = [
    { chunk: c1, score: 5 }, { chunk: c2, score: 4 }, { chunk: c3, score: 3 },
  ];
  const docs = groupByDocument(rows, { maxDocs: 5, maxPerDoc: 2 });
  assert.equal(docs.length, 1);
  // c1 与 c2 相邻 → 合并成一块；c3 与前一块不相邻 → 再占一块（maxPerDoc=2）
  assert.equal(docs[0].rows.length, 2);
  assert.match(docs[0].rows[0].chunk.text, /第一段。\n第二段。/);
});

test('同篇合并：maxDocs 生效，按最高分排序', () => {
  const rows = [
    { chunk: chunk('A', 'a'), score: 1 },
    { chunk: chunk('B', 'b'), score: 9 },
    { chunk: chunk('C', 'c'), score: 5 },
  ];
  const docs = groupByDocument(rows, { maxDocs: 2, maxPerDoc: 1 });
  assert.equal(docs.length, 2);
  assert.deepEqual(docs.map((d) => d.docId), ['B', 'C']);
});

test('证据块：编号连续、带来源与位置、末行给引用要求', () => {
  const hits = [
    { title: 'Digital divide', journal: 'JDE', year: 2024, heading: '实验设计', text: 'synthetic panel results', sourceLabel: '本地知识库' },
    { title: 'OA 成果库', text: '校内成果：数字普惠金融与农户收入', sourceLabel: '校内成果库', url: 'https://example.com/a' },
  ];
  const block = buildEvidenceBlock(hits);
  assert.match(block, /\[1\] Digital divide/);
  assert.match(block, /\[2\] OA 成果库/);
  assert.match(block, /来源：本地知识库 · 位置：实验设计/);
  assert.match(block, /链接：https:\/\/example.com\/a/);
  assert.match(block, /引用时写 \[编号\]/);
});

test('证据块：空输入也给引用要求，不返回 undefined', () => {
  const block = buildEvidenceBlock([]);
  assert.equal(typeof block, 'string');
  assert.match(block, /引用时写/);
});

test('引用结构：编号与证据块逐条对齐（同篇不同块各占一条，不做去重）', () => {
  const hits = [
    { docId: 'A', title: 'T1', heading: '方法', text: 'x'.repeat(300) },
    { docId: 'A', title: 'T1', heading: '结果', text: '另一块' },
    { docId: 'B', title: 'T2', heading: '', sourceLabel: '校内成果库', sourceType: 'connector', url: 'https://x.cn' },
  ];
  const cites = citationsFromHits(hits);
  assert.equal(cites.length, hits.length, '一条证据对应一条引用，编号不会错位');
  assert.deepEqual(cites.map((c) => c.index), [1, 2, 3]);
  assert.equal(cites[2].sourceType, 'connector');
  assert.equal(cites[1].heading, '结果');
  assert.ok(cites[0].snippet.length <= 180);
});

test('hitsFromRows：把融合结果拍平成证据块需要的形状', () => {
  const rows = [{ chunk: chunk('A', '正文', { title: '题目' }), score: 0.5, matchedBy: ['bm25'] }];
  const hits = hitsFromRows(rows);
  assert.equal(hits[0].docId, 'A');
  assert.equal(hits[0].title, '题目');
  assert.equal(hits[0].sourceType, 'local');
  assert.equal(hits[0].score, 0.5);
});

test('分块产物可直接进检索（分块与检索的口径一致）', () => {
  const chunks = chunkEntry({
    id: 'L9',
    title: '数字鸿沟与农户收入',
    summary: '摘要',
    text: '## 实证结果\n\n数字鸿沟显著降低农户收入，且在低收入组更明显。',
  });
  const rows = bm25Search(chunks, '数字鸿沟 农户收入', { limit: 5 });
  assert.ok(rows.length >= 1);
  assert.ok(rows.some((r) => r.chunk.heading === '实证结果'));
});
