// rag-http.test.mjs —— Agent RAG 的 HTTP 级端到端测试（真实服务 + 本地 mock 业务系统）
//
// 覆盖用户真正会走的路：
//   ① /api/rag/status 能报出块数 / 向量覆盖 / 连接器；
//   ② /api/rag/settings 会把越界参数钳制后再落库；
//   ③ 业务系统连接器：新建 → 脱敏返回 → 带占位符更新不丢 Key → 单条测试 → 删除；
//   ④ /api/rag/search 能同时召回本地块与业务系统结果，来源标得对；
//   ⑤ /api/chat 在出正文前先推检索步骤（ragStep），并把引用随流返回。

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../server.js';
import * as store from '../src/store.js';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

const json = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };

/** SSE 帧解析：取出所有 data: 后面的 JSON */
function sseFrames(body) {
  return String(body).split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((p) => p && p !== '[DONE]')
    .map((p) => { try { return JSON.parse(p); } catch { return null; } })
    .filter(Boolean);
}

/** mock：既当模型上游（chat/completions），又当业务系统检索接口 */
function mockUpstream(state) {
  return createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    const url = new URL(req.url, 'http://x');
    if (url.pathname.endsWith('/chat/completions')) {
      state.chatCalls.push(body);
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '依据 [1] 的结论。' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      // 非流式：给一段不是 JSON 数组的正文 —— 检索改写拿不到检索式时会退回原问题，
      // 正好覆盖「模型不听话也必须照常检索」这条降级路径
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: '我建议检索相关文献。' } }] }));
    }
    if (url.pathname === '/api/search') {
      state.searchCalls.push(url.searchParams.get('q'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        data: { items: [
          { id: 'oa-1', title: '数字普惠金融对农户收入的成果报告', summary: '校内成果：数字普惠金融显著提高农户收入。', url: 'https://oa.example.edu/1', date: '2024-06-01', authors: ['王五'] },
          { id: 'oa-2', title: '与检索无关的记录', summary: '别的主题' },
        ] },
      }));
    }
    res.writeHead(404);
    res.end('{}');
  });
}

test('Agent RAG：检索设置、连接器增删改测、搜索与对话全链路', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'worlex-rag-'));
  const uploadDir = path.join(dataDir, 'uploads');
  const state = { chatCalls: [], searchCalls: [] };
  const upstream = mockUpstream(state);
  const upstreamBase = await listen(upstream);

  const appServer = createServer();
  let base = '';
  t.after(async () => {
    await close(appServer);
    await close(upstream);
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  store.configure({ dataDir });
  store.saveSettings({
    aiProvider: 'custom',
    _modelMigrated: true,
    activeProfileId: 'p1',
    modelProfiles: [{
      id: 'p1', label: '本地 mock', provider: 'custom',
      baseURL: `${upstreamBase}/v1`, apiKey: 'k', model: 'mock-model',
      streamMode: 'nonstream', systemPromptMode: 'auto', authMode: 'none', visionOverride: 'no',
      createdAt: new Date().toISOString(),
    }],
    modelRouter: { enabled: false, failover: false, queue: [] },
    rag: {
      embedding: { enabled: false },
      agent: { maxRounds: 1, rerank: false, expand: false, minEvidence: 2, maxDocs: 4 },
    },
    ragConnectors: [],
  });
  // 一篇有摘要的文献 + 一段独立正文，够本地 BM25 召回
  store.upsertLiterature({
    id: 'L1', title: '数字鸿沟与农户收入', titleZh: '数字鸿沟与农户收入',
    authors: ['张三'], journal: '管理世界', year: 2024, status: 'done',
    summary: '本文用面板数据估计数字鸿沟对农户收入的影响，结果显示显著为负。',
    keywords: ['数字鸿沟', '农户收入'],
  });

  const { app } = createApp({ uploadDir });
  const appServerWithApp = createServer(app);
  appServerWithApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => appServerWithApp.once('listening', resolve));
  base = `http://127.0.0.1:${appServerWithApp.address().port}`;
  t.after(async () => { await close(appServerWithApp); });

  await t.test('status：报出块数与向量覆盖（未启用向量时为 0）', async () => {
    const status = await json(await fetch(`${base}/api/rag/status`));
    assert.ok(status.chunks >= 1, `应有分块结果，实际 ${status.chunks}`);
    assert.ok(status.documents >= 1);
    assert.equal(status.vectorCoverage, 0);
    assert.equal(status.embedding.enabled, false);
  });

  await t.test('settings：越界参数被钳制后落库', async () => {
    const r = await json(await fetch(`${base}/api/rag/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embedding: { enabled: true, batchSize: 999, maxChars: 10 }, agent: { maxRounds: 99, minEvidence: -3 } }),
    }));
    assert.equal(r.ok, true);
    assert.equal(r.status.agent.maxRounds, 4);
    assert.equal(r.status.agent.minEvidence, 0);
    assert.equal(store.getSettings().rag.embedding.batchSize, 64);
    // 再关掉向量，后面的用例不依赖真实嵌入服务
    await fetch(`${base}/api/rag/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embedding: { enabled: false } }),
    });
  });

  let connectorId = '';
  await t.test('连接器：新建校验 → 脱敏返回 → 占位符更新不丢 Key → 单条测试', async () => {
    const bad = await fetch(`${base}/api/rag/connectors`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '校内成果库' }),
    });
    assert.equal(bad.status, 400);

    const created = await json(await fetch(`${base}/api/rag/connectors`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '校内成果库', baseURL: upstreamBase, path: '/api/search?q={{query}}',
        auth: { mode: 'bearer', token: 'sk-secret' }, allowPrivate: true,
      }),
    }));
    assert.equal(created.ok, true);
    assert.equal(created.connector.auth.token, '••••••');
    assert.equal(created.connector.auth.hasToken, true);
    connectorId = created.connector.id;
    assert.ok(connectorId);

    const listed = await json(await fetch(`${base}/api/rag/connectors`));
    assert.equal(listed.connectors.length, 1);
    assert.ok(!JSON.stringify(listed).includes('sk-secret'), '接口返回里不能出现明文 token');

    // 前端把脱敏后的配置原样存回来：Key 必须还在
    const updated = await json(await fetch(`${base}/api/rag/connectors/${connectorId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '校内成果库（改）', baseURL: upstreamBase, path: '/api/search?q={{query}}', auth: { mode: 'bearer', token: '••••••' }, allowPrivate: true }),
    }));
    assert.equal(updated.ok, true);
    assert.equal(updated.connector.name, '校内成果库（改）');
    const saved = store.getSettings().ragConnectors.find((c) => c.id === connectorId);
    assert.equal(saved.auth.token, 'sk-secret');

    const tested = await json(await fetch(`${base}/api/rag/connectors/${connectorId}/test`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '数字普惠金融' }),
    }));
    assert.equal(tested.ok, true, JSON.stringify(tested));
    assert.equal(tested.parsed, 2);
    assert.match(tested.items[0].title, /数字普惠金融/);
    assert.deepEqual(state.searchCalls.at(-1), '数字普惠金融');
  });

  await t.test('search：本地块 + 业务系统结果同时进入证据，来源标注正确', async () => {
    const r = await json(await fetch(`${base}/api/rag/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '数字鸿沟 农户收入', profileId: 'p1' }),
    }));
    assert.ok(Array.isArray(r.hits), JSON.stringify(r).slice(0, 300));
    const local = r.hits.find((h) => h.sourceType === 'local');
    const remote = r.hits.find((h) => h.sourceType === 'connector');
    assert.ok(local, '应有本地知识库证据');
    assert.ok(remote, '应有业务系统证据');
    assert.equal(remote.sourceLabel, '校内成果库（改）');
    assert.ok(Array.isArray(r.steps) && r.steps.some((s) => s.phase === 'fuse'));
    assert.ok(r.queries.length >= 1);
  });

  await t.test('chat：先推检索步骤，再带引用与正文流式返回', async () => {
    const conv = await json(await fetch(`${base}/api/chat/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }));
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: conv.id, content: '数字鸿沟对农户收入有什么影响？', profileId: 'p1' }),
    });
    const frames = sseFrames(await res.text());
    const stepFrames = frames.filter((f) => f.ragStep);
    assert.ok(stepFrames.length >= 2, `应推送检索步骤，实际 ${stepFrames.length}`);
    const ragFrame = frames.find((f) => f.rag);
    assert.ok(ragFrame, '应推送检索汇总');
    assert.ok(ragFrame.rag.evidence >= 1);
    assert.deepEqual(ragFrame.rag.connectors, ['校内成果库（改）']);
    const refsFrame = frames.find((f) => Array.isArray(f.references));
    assert.ok(refsFrame && refsFrame.references.length >= 1, '应随流返回引用');
    assert.ok(frames.some((f) => f.delta), '应有正文增量');
  });

  await t.test('删除连接器后不再参与检索', async () => {
    const del = await json(await fetch(`${base}/api/rag/connectors/${connectorId}`, { method: 'DELETE' }));
    assert.equal(del.ok, true);
    const status = await json(await fetch(`${base}/api/rag/status`));
    assert.equal(status.connectorCount, 0);
    const r = await json(await fetch(`${base}/api/rag/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '数字鸿沟', profileId: 'p1' }),
    }));
    assert.ok(!r.hits.some((h) => h.sourceType === 'connector'));
  });
});
