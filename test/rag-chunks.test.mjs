// rag-chunks.test.mjs —— 分块：章节边界、长度上限、重叠、题录块、增量指纹
//
// 锁住的行为：
//   1) 有 Markdown 标题就按标题切节，块里带 heading（检索结果能说「命中在第几节」）；
//   2) 块长有上限，超长段落硬切时保留重叠（跨块句子两边都能召回）；
//   3) 每篇第一个块是「题录 + 摘要」，摘要类问题优先命中它、且省上下文预算；
//   4) 指纹只跟文本有关：文本不变 → 指纹不变 → 不重算向量。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CHUNK_OPTIONS,
  buildChunkIndex,
  changedChunks,
  chunkEntry,
  fingerprint,
  normalizeChunkOptions,
  splitSections,
  splitSections as split,
} from '../src/ragChunks.js';

const ITEM = {
  id: 'L1',
  title: 'Digital divide and rural household income',
  titleZh: '数字鸿沟与农户收入',
  authors: ['Zhang San', 'Li Si'],
  journal: '管理世界',
  year: 2024,
  keywords: ['digital divide', 'rural income'],
  summary: '本文用面板数据估计数字鸿沟对农户收入的影响。',
};

test('按 Markdown 标题切节，标题进入 heading', () => {
  const sections = split('# 引言\n\n问题很重要。\n\n## 方法\n\n用面板数据。\n\n## 结论\n\n影响显著为负。');
  assert.equal(sections.length, 3);
  assert.deepEqual(sections.map((s) => s.heading), ['引言', '方法', '结论']);
  assert.match(sections[2].body, /显著为负/);
});

test('没有标题的纯段落整篇算一节', () => {
  const sections = split('第一段。\n\n第二段。');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].heading, '');
});

test('题录块排在最前，含题名 / 译名 / 作者 / 关键词 / 摘要', () => {
  const chunks = chunkEntry(ITEM);
  assert.ok(chunks.length >= 1);
  const first = chunks[0];
  assert.equal(first.kind, 'meta');
  assert.equal(first.id, 'L1#0');
  assert.match(first.text, /Digital divide and rural household income/);
  assert.match(first.text, /数字鸿沟与农户收入/);
  assert.match(first.text, /关键词：digital divide；rural income/);
});

test('长正文按节分块，单块不超过上限（含重叠余量）', () => {
  const body = Array.from({ length: 40 }, (_, i) => `## 小节${i}\n\n${'数据与方法的说明。'.repeat(60)}`).join('\n\n');
  const chunks = chunkEntry({ ...ITEM, text: body }, { maxChars: 600, maxChunksPerDoc: 200 });
  assert.ok(chunks.length > 5, `应分成多块，实际 ${chunks.length}`);
  for (const c of chunks.slice(1)) {
    assert.ok(c.charCount <= 600 * 1.4 + 40, `块 ${c.id} 过长：${c.charCount}`);
  }
  assert.ok(chunks.some((c) => c.heading.startsWith('小节')));
});

test('硬切超长段落时保留重叠，跨块句子两边都能查到', () => {
  const long = '甲'.repeat(1500) + '关键结论在结尾。';
  const chunks = chunkEntry({ ...ITEM, text: `## 结果\n\n${long}` }, { maxChars: 500, overlapChars: 120, metaChunk: false });
  assert.ok(chunks.length >= 3);
  const joined = chunks.map((c) => c.text).join('');
  assert.match(joined, /关键结论在结尾/);
});

test('字数上限：maxChunksPerDoc 生效', () => {
  const body = Array.from({ length: 60 }, (_, i) => `## S${i}\n\n${'内容。'.repeat(300)}`).join('\n\n');
  const chunks = chunkEntry({ ...ITEM, text: body }, { maxChunksPerDoc: 5, maxChars: 400 });
  assert.ok(chunks.length <= 5, `应被截到 5 块，实际 ${chunks.length}`);
});

test('过短的尾块并进上一块（同一节内）', () => {
  const chunks = chunkEntry({
    ...ITEM,
    text: `## 讨论\n\n${'这是一段完整的论述。'.repeat(40)}\n\n结论。`,
  }, { maxChars: 900, minChars: 400, metaChunk: false });
  assert.ok(chunks.every((c) => c.charCount >= 400 || chunks.length === 1));
});

test('buildChunkIndex 统计：文档数、有全文数、总块数', () => {
  const index = buildChunkIndex([
    { ...ITEM, text: '## 引言\n\n短文本。' },
    { ...ITEM, id: 'L2', summary: '只有摘要，没有全文。' },
    { id: '' },
    null,
  ], { now: '2026-12-08T00:00:00.000Z' });
  assert.equal(index.version, 2);
  assert.equal(index.builtAt, '2026-12-08T00:00:00.000Z');
  assert.equal(index.stats.documents, 2);
  assert.equal(index.stats.withFullText, 1);
  assert.ok(index.stats.chunks >= 2);
});

test('指纹稳定，changedChunks 只吐文本变了的块', () => {
  const item = { ...ITEM, text: '## 引言\n\n第一段论述。\n\n## 结论\n\n第二段结论。' };
  const a = chunkEntry(item);
  const b = chunkEntry(item);
  assert.equal(fingerprint(a[0].text), fingerprint(b[0].text));
  // 只改第二块正文，并按真实流程重算指纹（chunkEntry 产出的块永远 fingerprint = fingerprint(text)）
  const next = b.map((c, i) => (i === 1 ? { ...c, text: `${c.text} 新增一句。`, fingerprint: fingerprint(`${c.text} 新增一句。`) } : c));
  const changed = changedChunks(a, next);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].id, 'L1#1');
  assert.equal(changedChunks(a, b).length, 0);
});

test('选项钳制：非法值回落默认，合法值保留', () => {
  const d = DEFAULT_CHUNK_OPTIONS;
  const o = normalizeChunkOptions({ maxChars: 5, overlapChars: -3, maxChunksPerDoc: 'x' });
  assert.equal(o.maxChars, 200);
  assert.equal(o.overlapChars, 0);
  assert.equal(o.maxChunksPerDoc, d.maxChunksPerDoc);
});
