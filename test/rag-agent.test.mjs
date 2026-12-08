// rag-agent.test.mjs —— 多步检索编排：改写、并行检索、RRF、补检索、重排、降级
//
// 这一组测试全部用「假 LLM + 假检索」：agent 的价值在于流程正确（几轮、每轮发了什么、
// 失败时怎么退化），而不在于某次真实模型回答得好不好。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_AGENT_OPTIONS,
  applyRerank,
  evidenceSufficient,
  fuseRankedLists,
  fuseWithRemote,
  normalizeAgentOptions,
  normalizeQueries,
  runAgentRetrieval,
} from '../src/ragAgent.js';

function chunkRow(docId, text, score, seq = 0) {
  return {
    chunk: {
      id: `${docId}#${seq}`, docId, seq, text, heading: '方法',
      title: `论文 ${docId}`, titleZh: '', authors: [], journal: 'J', year: 2024,
    },
    score, rank: 1, matchedBy: ['bm25'],
  };
}

test('检索式规范化：去重、去空、截断长度、数量上限', () => {
  const qs = normalizeQueries(['  数字鸿沟  ', '数字鸿沟', '', null, 'x'.repeat(500), '第三'], 3);
  assert.equal(qs.length, 3);
  assert.equal(qs[0], '数字鸿沟');
  assert.equal(qs[1].length, 200, '超长检索式被截到 200 字');
});

test('首轮证据足够：不再补检索，步骤里能看到本地/融合/完成', async () => {
  const rewriteCalls = [];
  const result = await runAgentRetrieval({
    query: '数字鸿沟对农户收入的影响',
    options: { maxRounds: 2, minEvidence: 2, rerank: false },
    deps: {
      rewrite: async ({ reason }) => { rewriteCalls.push(reason); return ['digital divide rural income']; },
      searchLocal: async () => [chunkRow('A', '数字鸿沟降低收入', 3), chunkRow('B', 'digital divide', 2)],
    },
  });
  assert.equal(rewriteCalls.length, 1, '只应改写一次');
  assert.equal(result.rounds, 1);
  assert.equal(result.hits.length, 2);
  assert.ok(result.steps.some((s) => s.phase === 'local'));
  assert.ok(result.steps.some((s) => s.phase === 'fuse'));
  assert.equal(result.steps[result.steps.length - 1].phase, 'done');
});

test('首轮证据不足：用缺失信息再改写一轮，轮数记为 2', async () => {
  const reasons = [];
  const result = await runAgentRetrieval({
    query: '数字普惠金融',
    options: { maxRounds: 2, minEvidence: 3, rerank: false },
    deps: {
      rewrite: async ({ reason, missing }) => {
        reasons.push(`${reason}:${missing ?? ''}`);
        return reason === 'initial' ? ['digital finance'] : ['农村金融 普惠', 'rural finance inclusion'];
      },
      // 首轮两个检索式都只能拿到同一块（A）；补检索的两个检索式才能召回 B / C
      searchLocal: async (q) => (/rural|农村/.test(q)
        ? [chunkRow('B', '农村金融', 2), chunkRow('C', 'rural finance', 1)]
        : [chunkRow('A', '普惠金融', 3)]),
    },
  });
  assert.deepEqual(reasons, ['initial:', 'expand:2']);
  assert.equal(result.rounds, 2);
  assert.ok(result.hits.length >= 2);
  assert.ok(result.steps.some((s) => s.phase === 'expand'));
});

test('补检索拿不到新检索式就停下，并说明原因', async () => {
  const result = await runAgentRetrieval({
    query: 'q',
    options: { maxRounds: 3, minEvidence: 5, rerank: false },
    deps: {
      rewrite: async ({ reason }) => (reason === 'initial' ? ['a'] : ['a']),
      searchLocal: async () => [chunkRow('A', 'x', 1)],
    },
  });
  assert.equal(result.rounds, 1);
  assert.match(result.warnings.join(' '), /没有产出新的检索式/);
});

test('业务系统结果进入证据，来源标成连接器名', async () => {
  const result = await runAgentRetrieval({
    query: '成果库',
    options: { minEvidence: 1, rerank: false, expand: false },
    deps: {
      searchLocal: async () => [chunkRow('A', '本地命中', 2)],
      searchRemote: async () => [{
        id: 'c1:x1', docId: 'c1:x1', title: '校内成果：数字普惠金融', snippet: '获奖成果',
        url: 'https://a.edu/1', sourceType: 'connector', sourceLabel: '校内成果库', score: 4, year: 2023,
      }],
    },
  });
  const remote = result.hits.find((h) => h.sourceType === 'connector');
  assert.ok(remote, '应包含连接器结果');
  assert.equal(remote.sourceLabel, '校内成果库');
  assert.equal(remote.url, 'https://a.edu/1');
  assert.ok(result.steps.some((s) => s.phase === 'remote'));
});

test('重排：模型给的 ranking 会改变证据顺序，没提到的保持在后', async () => {
  const result = await runAgentRetrieval({
    query: 'q',
    options: { minEvidence: 1, rerank: true, expand: false, maxDocs: 5 },
    deps: {
      searchLocal: async () => [chunkRow('A', '最像但不相关', 5), chunkRow('B', '真正相关', 3), chunkRow('C', '一般', 2)],
      rerank: async ({ hits }) => ({ ranking: [{ id: hits[1].id, score: 10 }, { id: hits[0].id, score: 1 }] }),
    },
  });
  assert.equal(result.hits[0].docId, 'B');
  assert.ok(result.steps.some((s) => s.phase === 'rerank' && /重排完成/.test(s.label)));
});

test('依赖抛错不炸流程：失败写进 warnings，能拿到的结果照常返回', async () => {
  const result = await runAgentRetrieval({
    query: 'q',
    options: { minEvidence: 1, rerank: true, expand: false },
    deps: {
      rewrite: async () => { throw new Error('模型 429'); },
      // 给两条，重排才有东西可排（只有一条时不会调用 rerank）
      searchLocal: async () => [chunkRow('A', 'x', 2), chunkRow('B', 'y', 1)],
      searchRemote: async () => { throw new Error('business down'); },
      rerank: async () => { throw new Error('rerank 500'); },
    },
  });
  assert.ok(result.hits.length >= 1);
  const text = result.warnings.join(' ');
  assert.match(text, /查询改写失败/);
  assert.match(text, /业务系统检索.*失败/);
  assert.match(text, /重排失败/);
});

test('空问题：直接返回空结果，不打检索', async () => {
  let called = false;
  const result = await runAgentRetrieval({ query: '   ', deps: { searchLocal: async () => { called = true; return []; } } });
  assert.equal(called, false);
  assert.equal(result.hits.length, 0);
  assert.match(result.warnings.join(' '), /问题为空/);
});

test('证据是否充足：条数与最高分双条件', () => {
  const hits = [{ score: 0.2 }, { score: 0.1 }, { score: 0.1 }];
  assert.equal(evidenceSufficient(hits, { minEvidence: 3 }), true);
  assert.equal(evidenceSufficient(hits, { minEvidence: 4 }), false);
  assert.equal(evidenceSufficient(hits, { minEvidence: 1, minTopScore: 0.5 }), false);
});

test('RRF 多轮融合：两轮都命中的块排在最前', () => {
  const fused = fuseRankedLists([
    [{ chunk: { id: 'A#0' }, rank: 1 }, { chunk: { id: 'B#0' }, rank: 2 }],
    [{ chunk: { id: 'C#0' }, rank: 1 }, { chunk: { id: 'B#0' }, rank: 2 }],
  ]);
  assert.equal(fused[0].chunk.id, 'B#0');
  assert.equal(fused[0].rounds, 2);
});

test('fuseWithRemote：外部结果按 score 参与排序，能压过弱本地结果', () => {
  const fused = fuseWithRemote(
    [chunkRow('A', '本地弱命中', 0.1)],
    [{ id: 'c1:x', title: '强相关成果', snippet: 's', sourceLabel: '成果库', score: 9 }],
  );
  assert.equal(fused[0].chunk.title, '强相关成果');
});

test('applyRerank：支持按 index 打分（模型只给序号时也能重排）', () => {
  const hits = [{ chunk: { id: 'A#0' } }, { chunk: { id: 'B#0' } }];
  const out = applyRerank(hits, [{ index: 2, score: 9 }, { index: 1, score: 1 }]);
  assert.equal(out[0].chunk.id, 'B#0');
});

test('选项钳制：maxRounds / maxDocs 有硬上限', () => {
  const o = normalizeAgentOptions({ maxRounds: 99, maxDocs: 99, minEvidence: -5, budgetMs: 1 });
  assert.equal(o.maxRounds, 4);
  assert.equal(o.maxDocs, 12);
  assert.equal(o.minEvidence, 0);
  assert.equal(o.budgetMs, 1000);
  assert.equal(normalizeAgentOptions(null).maxRounds, DEFAULT_AGENT_OPTIONS.maxRounds);
});
