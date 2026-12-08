// rag-wiring.test.mjs —— 检索增强的接线一致性
//
// Agent RAG 横跨「服务端路由 / 前端弹窗 / 聊天渲染 / 样式」四处，漏一处就是「点了没反应」。
// 这里只断言接线，不重复各模块自己的单测（那些在 rag-chunks / rag-search / embeddings /
// connectors / rag-agent / rag-http 里）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const html = read('../public/index.html');
const app = read('../public/app.js');
const server = read('../server.js');
const css = read('../public/workbench-extras.css');

test('后端：/api/rag 全套路由都在', () => {
  const routes = [
    "app.get('/api/rag/status'",
    "app.post('/api/rag/settings'",
    "app.post('/api/rag/test-embedding'",
    "app.post('/api/rag/search'",
    "app.post('/api/rag/reindex'",
    "app.get('/api/rag/connectors'",
    "app.post('/api/rag/connectors'",
    "app.put('/api/rag/connectors/:id'",
    "app.delete('/api/rag/connectors/:id'",
    "app.post('/api/rag/connectors/:id/test'",
  ];
  for (const r of routes) assert.ok(server.includes(r), `缺少路由：${r}`);
});

test('后端：/api/chat 走 agent 检索并推送步骤，失败有整篇检索兜底', () => {
  assert.match(server, /ragRetrieve\(effectiveContent/);
  assert.match(server, /sseSend\(res, \{ ragStep: step \}\)/);
  assert.match(server, /sseSend\(res, \{\s*\n?\s*rag: \{/);
  // 兜底：agent 抛错时退回旧 searchEntries，否则检索一出问题整条对话就答不了
  assert.match(server, /catch \(e\) \{[\s\S]{0,400}searchEntries\(kbIndex, effectiveContent, 8\)/);
});

test('后端：知识库重建会一并刷新块索引，启动时加载向量缓存', () => {
  assert.match(server, /function rebuildKnowledge\(\)[\s\S]{0,600}rebuildRagChunks\(\)/);
  assert.match(server, /rebuildRagChunks\(\);\s*\n\s*loadRagVectors\(\)/);
});

test('前端：顶栏入口、弹窗与所有表单控件都在 DOM 里', () => {
  const ids = [
    'btnRagSettings', 'ragModal', 'ragStatus', 'ragEmbedEnabled', 'ragEmbedProfile', 'ragEmbedModel',
    'ragEmbedBatch', 'btnRagTestEmbed', 'btnRagReindex', 'ragEmbedHint', 'ragRounds', 'ragQueries',
    'ragMinEvidence', 'ragMaxDocs', 'ragRerank', 'ragExpand', 'ragConnCount', 'ragConnList',
    'ragConnEditor', 'btnRagConnNew', 'btnRagSave', 'btnRagCancel', 'btnRagClose',
  ];
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `弹窗缺少元素 #${id}`);
  // 弹窗必须挂在页面顶层（不能塞进某个 view 里，否则切视图后按钮就点不到了）
  assert.ok(html.indexOf('id="ragModal"') < html.indexOf('<!-- 分类新建/重命名弹窗 -->'));
});

test('前端：bindRag 被 init 调用，且按钮有监听', () => {
  assert.match(app, /function bindRag\(\)/);
  assert.match(app, /bindTopJournals\(\);\s*\n\s*bindRag\(\);/);
  assert.match(app, /\$\('btnRagSettings'\)\?\.addEventListener\('click', openRagModal\)/);
  assert.match(app, /\$\('btnRagSave'\)\?\.addEventListener\('click', saveRagForm\)/);
});

test('前端：聊天流处理 ragStep / rag 帧，渲染步骤条与来源徽标', () => {
  assert.match(app, /if \(event\.ragStep\)/);
  assert.match(app, /if \(event\.rag\) holder\.rag = \{/);
  assert.match(app, /function chatRagHtml\(/);
  assert.match(app, /chatRagHtml\(m\)/);
  assert.match(app, /class="ai-ref-src"/);
  // 业务系统引用必须能点开原文（本地引用仍然打开文献）
  assert.match(app, /target="_blank" rel="noopener"/);
});

test('前端：本项目 $() 只支持 id，检索增强代码不能拿它查属性选择器', () => {
  const block = app.slice(app.indexOf('// ============ 检索增强（Agent RAG） ============'), app.indexOf('// ============ 邮箱'));
  assert.ok(block.length > 2000, '没取到检索增强代码块');
  assert.ok(!/\$\(\s*'\[/.test(block), '$() 不支持属性选择器，请改用 document.querySelector');
  assert.match(block, /\$\('ragModal'\)\?\.addEventListener/);
});

test('样式：步骤条、来源徽标、弹窗容器都有定义', () => {
  for (const sel of ['.chat-rag', '.chat-rag-panel', '.chat-rag-step', '.ai-ref-src', '.rag-status', '.rag-grid', '.rag-conn-item', '.rag-conn-editor']) {
    assert.ok(css.includes(`${sel} `) || css.includes(`${sel}{`) || css.includes(`${sel},`) || css.includes(`${sel}\n`), `样式缺少 ${sel}`);
  }
});

test('store：检索设置与连接器有默认值，老 settings.json 也能读到', () => {
  const storeSrc = read('../src/store.js');
  assert.match(storeSrc, /rag: \{/);
  assert.match(storeSrc, /embedding: \{ enabled: false/);
  assert.match(storeSrc, /ragConnectors: \[\]/);
});

test('模型配置下拉：检索增强复用已有 profile，不新增一套密钥存储', () => {
  assert.match(app, /api\('\/api\/rag\/status'\)/);
  assert.match(app, /api\('\/api\/rag\/connectors'\)/);
  // 用现成的 profiles 列表渲染下拉，避免出现「第二套模型配置」
  const block = app.slice(app.indexOf('function renderRagView('), app.indexOf('function renderRagConnList('));
  assert.match(block, /profiles\.map\(/);
});
