// connectors.test.mjs —— 通用业务系统连接器：模板、鉴权、字段映射、脱敏、校验
//
// 这一层对着「不确定的第三方接口」写，所以测试重点不是「某家系统的报文」，而是：
//   1) 用户把 query 塞进 URL / JSON 时不会把结构撑坏（模板转义）；
//   2) 鉴权的四种写法都要对，且 token 不能出现在返回给前端的数据里；
//   3) 返回字段名千奇百怪时，映射与兜底能把标题 / 摘要 / 链接认出来；
//   4) 内网地址默认拦住（避免应用变成任意地址代理），需要时显式放行。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CONNECTOR_LIMITS,
  activeConnectors,
  buildConnectorRequest,
  ensureConnectorId,
  getByPath,
  isPrivateHost,
  maskConnector,
  mergeSecrets,
  normalizeConnector,
  parseConnectorResult,
  pickResultList,
  renderTemplate,
  validateConnector,
} from '../src/connectors.js';

const BASE = {
  id: 'c1',
  name: '校内成果库',
  baseURL: 'https://research.example.edu',
  method: 'GET',
  path: '/api/search?q={{query}}&size={{limit}}',
};

test('模板：query 做 URL 编码，queryRaw 只做 JSON 转义，limit / nowYear 可用', () => {
  assert.equal(renderTemplate('/s?q={{query}}', { query: '数字 鸿沟&x' }), '/s?q=%E6%95%B0%E5%AD%97%20%E9%B8%BF%E6%B2%9F%26x');
  assert.equal(renderTemplate('{"q":"{{queryRaw}}"}', { query: 'a"b' }), '{"q":"a\\"b"}');
  assert.equal(renderTemplate('{{limit}}', { limit: 7 }), '7');
  assert.equal(renderTemplate('{{nowYear}}', {}), String(new Date().getFullYear()));
});

test('路径取值：支持 a.b[0].c，取不到返回 undefined 而不是抛错', () => {
  const obj = { data: { items: [{ title: 'T', meta: { year: 2024 } }] } };
  assert.equal(getByPath(obj, 'data.items[0].meta.year'), 2024);
  assert.equal(getByPath(obj, 'data.missing[0].x'), undefined);
  assert.equal(getByPath(obj, ''), obj);
});

test('GET 请求：地址拼接 + bearer 鉴权 + 额外请求头', () => {
  const req = buildConnectorRequest({
    ...BASE,
    auth: { mode: 'bearer', token: 'sk-abc' },
    headers: [{ name: 'X-Tenant', value: 'lab-a' }],
  }, '数字鸿沟', { limit: 5 });
  assert.equal(req.error, '');
  assert.equal(req.method, 'GET');
  assert.match(req.url, /^https:\/\/research\.example\.edu\/api\/search\?q=/);
  assert.match(req.url, /size=5/);
  assert.equal(req.headers.Authorization, 'Bearer sk-abc');
  assert.equal(req.headers['X-Tenant'], 'lab-a');
});

test('query 形态鉴权：token 追加到 URL，不落到 header', () => {
  const req = buildConnectorRequest({
    ...BASE,
    auth: { mode: 'query', paramName: 'access_token', token: 't0k' },
  }, 'q');
  assert.match(req.url, /access_token=t0k/);
  assert.equal(req.headers.Authorization, undefined);
});

test('basic 鉴权：Base64 编码 username:token', () => {
  const req = buildConnectorRequest({ ...BASE, auth: { mode: 'basic', username: 'u', token: 'p' } }, 'q');
  assert.equal(req.headers.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
});

test('POST 请求：渲染 JSON 模板；模板渲染后不是合法 JSON 就用兜底体', () => {
  const ok = buildConnectorRequest({
    ...BASE,
    method: 'POST',
    path: '/api/search',
    bodyTemplate: '{"kw":"{{queryRaw}}","n":{{limit}}}',
  }, '数字鸿沟', { limit: 3 });
  assert.equal(ok.method, 'POST');
  assert.deepEqual(JSON.parse(ok.body), { kw: '数字鸿沟', n: 3 });
  assert.match(ok.headers['Content-Type'], /json/);

  const broken = buildConnectorRequest({ ...BASE, method: 'POST', bodyTemplate: '{"kw": {{query}} }' }, 'a b');
  assert.deepEqual(JSON.parse(broken.body), { query: 'a b', limit: 5 });
});

test('内网地址默认拒绝，勾选 allowPrivate 后放行', () => {
  assert.equal(isPrivateHost('http://192.168.1.9/api'), true);
  assert.equal(isPrivateHost('http://10.0.0.2/api'), true);
  assert.equal(isPrivateHost('http://localhost:3000/api'), true);
  assert.equal(isPrivateHost('https://research.example.edu/api'), false);
  const blocked = buildConnectorRequest({ ...BASE, baseURL: 'http://192.168.1.9' }, 'q');
  assert.match(blocked.error, /内网/);
  const allowed = buildConnectorRequest({ ...BASE, baseURL: 'http://192.168.1.9', allowPrivate: true }, 'q');
  assert.equal(allowed.error, '');
});

test('结果数组自动探测：data.items / results / data 都能认', () => {
  const rows = [{ title: 'a' }];
  assert.deepEqual(pickResultList({ data: { items: rows } }), rows);
  assert.deepEqual(pickResultList({ results: rows }), rows);
  assert.deepEqual(pickResultList({ data: rows }), rows);
  assert.deepEqual(pickResultList(rows), rows);
  assert.deepEqual(pickResultList({ nothing: 1 }), []);
  assert.deepEqual(pickResultList({ data: { items: rows } }, 'data.items'), rows);
});

test('字段映射：自定义路径优先，缺失字段用常见别名兜底', () => {
  const items = parseConnectorResult({ ...BASE, fieldMap: { title: 'meta.name', snippet: 'meta.abs' } }, {
    data: { items: [
      { id: 'x1', meta: { name: '数字普惠金融与农户收入', abs: '摘要正文' }, url: 'https://a.cn/1', date: '2024-05-01', authors: ['张三', '李四'] },
      { id: 'x2', title: '没有 meta 的记录', summary: '用 summary 兜底', link: 'https://a.cn/2' },
      { id: 'x3' },
    ] },
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].title, '数字普惠金融与农户收入');
  assert.equal(items[0].text, '摘要正文');
  assert.equal(items[0].url, 'https://a.cn/1');
  assert.equal(items[0].year, 2024);
  assert.deepEqual(items[0].authors, ['张三', '李四']);
  assert.equal(items[1].title, '没有 meta 的记录');
  assert.equal(items[1].text, '用 summary 兜底');
  assert.equal(items[0].sourceType, 'connector');
  assert.equal(items[0].sourceLabel, '校内成果库');
  assert.match(items[0].docId, /^c1:/);
});

test('字段映射：maxResults 上限生效', () => {
  const payload = { items: Array.from({ length: 20 }, (_, i) => ({ title: `T${i}` })) };
  const items = parseConnectorResult({ ...BASE, maxResults: 3 }, payload);
  assert.equal(items.length, 3);
});

test('脱敏：对外输出不含明文 token / 敏感请求头', () => {
  const masked = maskConnector({
    ...BASE,
    auth: { mode: 'bearer', token: 'sk-secret' },
    headers: [{ name: 'Authorization', value: 'Bearer sk-secret' }, { name: 'X-Tenant', value: 'lab-a' }],
  });
  assert.equal(masked.auth.hasToken, true);
  assert.equal(masked.auth.token, '••••••');
  assert.ok(!JSON.stringify(masked).includes('sk-secret'));
  assert.equal(masked.headers[1].value, 'lab-a');
});

test('回填：前端把占位符原样提交回来时保留原 token', () => {
  const prev = { ...BASE, auth: { mode: 'bearer', token: 'sk-old' } };
  const next = mergeSecrets({ ...BASE, auth: { mode: 'bearer', token: '••••••' } }, prev);
  assert.equal(next.auth.token, 'sk-old');
  const replaced = mergeSecrets({ ...BASE, auth: { mode: 'bearer', token: 'sk-new' } }, prev);
  assert.equal(replaced.auth.token, 'sk-new');
});

test('校验：缺名称 / 缺地址 / 选了鉴权却没 token 都要拦下来', () => {
  assert.match(validateConnector({ baseURL: 'https://x.com' }), /名称/);
  assert.match(validateConnector({ name: 'A' }), /地址/);
  assert.match(validateConnector({ name: 'A', baseURL: 'https://x.com', auth: { mode: 'bearer' } }), /Token/);
  assert.equal(validateConnector({ name: 'A', baseURL: 'https://x.com' }), '');
});

test('启停与上限：禁用 / 缺地址的不参与检索', () => {
  const list = activeConnectors([
    { ...BASE, enabled: true },
    { ...BASE, id: 'c2', enabled: false },
    { ...BASE, id: 'c3', baseURL: '' },
  ]);
  assert.deepEqual(list.map((c) => c.id), ['c1']);
  assert.equal(activeConnectors(null).length, 0);
});

test('方法白名单：非法方法回退 GET；超时被钳制', () => {
  assert.equal(normalizeConnector({ ...BASE, method: 'DELETE' }).method, 'GET');
  assert.equal(normalizeConnector({ ...BASE, timeoutMs: 999999 }).timeoutMs, CONNECTOR_LIMITS.timeoutMs[1]);
  assert.equal(normalizeConnector({ ...BASE, maxResults: 100 }).maxResults, CONNECTOR_LIMITS.maxResults[1]);
});

test('id 兜底：新建连接器没给 id 时自动生成', () => {
  const c = ensureConnectorId({ name: 'OA', baseURL: 'https://x.com' }, () => 'conn_1');
  assert.equal(c.id, 'conn_1');
});
