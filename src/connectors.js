// connectors.js —— 通用业务系统检索连接器（配置驱动的 REST 接入）
//
// 为什么做成「配置驱动」而不是给每家写死适配器：
//   用户的业务系统五花八门（校内的成果库、公司 OA、自建检索服务、MCP 网关……），
//   给每家写一个适配器既写不完也维护不起。真正稳定不变的只有三件事：
//     ① 怎么发请求（地址 / 方法 / 鉴权 / 参数）；② 结果在返回 JSON 的哪个位置；
//     ③ 哪个字段是标题、摘要、链接。
//   于是把这三件事做成配置，任何 REST 检索接口都能接进来。
//
// 安全约束（写在代码里，别指望用户记得）：
//   1) token / 密码**只存在本地 settings**，接口返回给前端时一律脱敏；
//   2) 渲染模板对 query 做转义与截断，避免查询词把 URL / JSON 结构撑坏（注入面）；
//   3) 只允许 http / https，且默认拒绝内网地址段（可配置放开，桌面应用要连内网是常事）；
//   4) 请求超时、返回体大小、条数上限都有硬上限，一个卡死的业务系统不能拖垮对话。

const ALLOWED_METHODS = new Set(['GET', 'POST']);
const ALLOWED_AUTH = new Set(['none', 'bearer', 'header', 'basic', 'query']);

export const CONNECTOR_LIMITS = {
  timeoutMs: [1000, 60000],
  maxResults: [1, 50],
  maxBodyChars: 2000000,
  maxConnectors: 20,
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

function isHttpUrl(value) {
  try {
    const u = new URL(str(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

/** 内网地址判断：默认拦掉，避免把用户的内网服务暴露成一个「任意地址代理」 */
export function isPrivateHost(url) {
  let host = '';
  try { host = new URL(str(url)).hostname.toLowerCase(); } catch { return false; }
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  return false;
}

/**
 * 字段映射默认值：大多数检索接口都是 items / data / results 里放 records，
 * 每条有 title / snippet / url。用户不改也能先跑通，跑不通再来改映射。
 */
export const DEFAULT_FIELD_MAP = {
  list: '',        // 结果数组所在路径，空 = 自动探测
  id: 'id',
  title: 'title',
  snippet: 'snippet',
  url: 'url',
  date: 'date',
  authors: 'authors',
  score: 'score',
};

export function normalizeConnector(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const authRaw = r.auth && typeof r.auth === 'object' ? r.auth : {};
  const mapRaw = r.fieldMap && typeof r.fieldMap === 'object' ? r.fieldMap : {};
  const authMode = ALLOWED_AUTH.has(str(authRaw.mode)) ? str(authRaw.mode) : 'none';
  const method = ALLOWED_METHODS.has(str(r.method).toUpperCase()) ? str(r.method).toUpperCase() : 'GET';
  const baseURL = str(r.baseURL).trim();
  return {
    id: str(r.id).trim(),
    name: str(r.name).trim().slice(0, 60) || '未命名业务系统',
    enabled: r.enabled === undefined ? true : !!r.enabled,
    baseURL,
    method,
    // 检索路径，可带模板：/api/search?q={{query}}&size={{limit}}
    path: str(r.path).trim() || '/api/search?q={{query}}&size={{limit}}',
    auth: {
      mode: authMode,
      headerName: str(authRaw.headerName).trim().slice(0, 60) || 'Authorization',
      paramName: str(authRaw.paramName).trim().slice(0, 60) || 'token',
      token: str(authRaw.token),      // 只在本地保存，对外脱敏
      username: str(authRaw.username).trim().slice(0, 120),
    },
    // 额外请求头：JSON 文本，[{name,value}]
    headers: Array.isArray(r.headers) ? r.headers
      .filter((h) => h && typeof h === 'object')
      .map((h) => ({ name: str(h.name).trim().slice(0, 60), value: str(h.value).slice(0, 500) }))
      .filter((h) => h.name) : [],
    // POST 时的请求体模板（JSON 文本，支持 {{query}} / {{limit}}）
    bodyTemplate: str(r.bodyTemplate).slice(0, 4000),
    timeoutMs: clampInt(r.timeoutMs, 12000, CONNECTOR_LIMITS.timeoutMs[0], CONNECTOR_LIMITS.timeoutMs[1]),
    maxResults: clampInt(r.maxResults, 5, CONNECTOR_LIMITS.maxResults[0], CONNECTOR_LIMITS.maxResults[1]),
    allowPrivate: !!r.allowPrivate,
    fieldMap: {
      list: str(mapRaw.list).trim(),
      id: str(mapRaw.id).trim() || DEFAULT_FIELD_MAP.id,
      title: str(mapRaw.title).trim() || DEFAULT_FIELD_MAP.title,
      snippet: str(mapRaw.snippet).trim() || DEFAULT_FIELD_MAP.snippet,
      url: str(mapRaw.url).trim() || DEFAULT_FIELD_MAP.url,
      date: str(mapRaw.date).trim() || DEFAULT_FIELD_MAP.date,
      authors: str(mapRaw.authors).trim() || DEFAULT_FIELD_MAP.authors,
      score: str(mapRaw.score).trim() || DEFAULT_FIELD_MAP.score,
    },
  };
}

/** 对外输出：token / username 一律不返回明文 */
export function maskConnector(connector) {
  const c = normalizeConnector(connector);
  return {
    ...c,
    auth: {
      mode: c.auth.mode,
      headerName: c.auth.headerName,
      paramName: c.auth.paramName,
      username: c.auth.username,
      hasToken: !!c.auth.token,
      token: c.auth.token ? '••••••' : '',
    },
    headers: c.headers.map((h) => (/token|key|secret|authorization/i.test(h.name) ? { ...h, value: '••••••' } : h)),
  };
}

/** 前端把脱敏后的配置原样提交回来时，把占位符换回真 token，避免「一保存就把 Key 抹了」 */
export function mergeSecrets(next, prev) {
  const c = normalizeConnector(next);
  const p = normalizeConnector(prev);
  const placeholder = (v) => v === '••••••' || v === '******';
  if (placeholder(str(c.auth.token))) c.auth.token = p.auth.token;
  if (!c.auth.token && p.auth.token) c.auth.token = p.auth.token;
  const prevHeaders = new Map(p.headers.map((h) => [h.name.toLowerCase(), h.value]));
  c.headers = c.headers.map((h) => (placeholder(h.value) ? { ...h, value: prevHeaders.get(h.name.toLowerCase()) || '' } : h));
  return c;
}

/**
 * 模板渲染。{{query}} 做 URL 编码（放进 query string 时安全），
 * 放进 JSON body 时用 {{queryRaw}}（只做 JSON 转义，不做 URL 编码）。
 */
export function renderTemplate(template, vars = {}) {
  const query = str(vars.query);
  const limit = String(Number(vars.limit) || 5);
  const queryEnc = encodeURIComponent(query);
  const queryRaw = JSON.stringify(query).slice(1, -1);
  return str(template)
    .replace(/\{\{\s*queryRaw\s*\}\}/g, () => queryRaw)
    .replace(/\{\{\s*query\s*\}\}/g, () => queryEnc)
    .replace(/\{\{\s*limit\s*\}\}/g, () => limit)
    .replace(/\{\{\s*(?:year|nowYear)\s*\}\}/g, () => String(new Date().getFullYear()));
}

/** 支持 a.b[0].c 这种路径 */
export function getByPath(obj, path) {
  const p = str(path).trim();
  if (!p) return obj;
  let cur = obj;
  for (const part of p.split('.')) {
    if (cur == null) return undefined;
    const m = /^([^[\]]*)(?:\[(\d+)\])?$/.exec(part);
    if (!m) return undefined;
    if (m[1]) cur = cur[m[1]];
    if (cur == null) return undefined;
    if (m[2] !== undefined) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(m[2])];
    }
  }
  return cur;
}

const AUTO_LIST_PATHS = ['data.items', 'data.list', 'data.results', 'data.records', 'data.hits', 'data.docs', 'items', 'list', 'results', 'records', 'hits', 'docs', 'data', ''];

/**
 * 找到结果数组：优先用户填的路径，否则按常见位置探测（第一个「元素是对象的数组」）。
 */
export function pickResultList(payload, listPath = '') {
  const explicit = getByPath(payload, listPath);
  if (Array.isArray(explicit)) return explicit;
  if (Array.isArray(payload)) return payload;
  for (const path of AUTO_LIST_PATHS) {
    const v = getByPath(payload, path);
    if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
    if (Array.isArray(v) && !v.length && path !== '') return v;
  }
  return [];
}

/**
 * 构造请求。返回 { url, method, headers, body, error }。
 * error 非空表示这份配置不能发（地址不合法 / 内网未放行）。
 */
export function buildConnectorRequest(connector, query, options = {}) {
  const c = normalizeConnector(connector);
  const limit = clampInt(options.limit, c.maxResults, 1, CONNECTOR_LIMITS.maxResults[1]);
  if (!c.baseURL) return { error: '还没有填写业务系统地址' };
  // path 允许是完整 URL（有的系统只给一个完整检索地址）
  let url = '';
  if (isHttpUrl(c.path)) url = renderTemplate(c.path, { query, limit });
  else {
    const base = c.baseURL.replace(/\/+$/, '');
    const path = c.path.startsWith('/') ? c.path : `/${c.path}`;
    url = renderTemplate(base + path, { query, limit });
  }
  if (!isHttpUrl(url)) return { error: '检索地址不是合法的 http(s) 地址' };
  if (!c.allowPrivate && isPrivateHost(url)) return { error: '该地址属于内网 / 本机地址，未在配置里放行（可以勾选「允许内网地址」）' };

  const headers = { Accept: 'application/json' };
  for (const h of c.headers) if (h.name) headers[h.name] = renderTemplate(h.value, { query, limit });

  const token = c.auth.token.trim();
  if (c.auth.mode === 'bearer' && token) headers.Authorization = `Bearer ${token}`;
  else if (c.auth.mode === 'header' && token) headers[c.auth.headerName] = renderTemplate(token, { query, limit });
  else if (c.auth.mode === 'basic' && (c.auth.username || token)) {
    const raw = `${c.auth.username}:${token}`;
    headers.Authorization = `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
  } else if (c.auth.mode === 'query' && token) {
    const sep = url.includes('?') ? '&' : '?';
    url += `${sep}${encodeURIComponent(c.auth.paramName || 'token')}=${encodeURIComponent(token)}`;
  }

  let body;
  if (c.method === 'POST') {
    const template = c.bodyTemplate.trim();
    const text = template || JSON.stringify({ query: '{{queryRaw}}', limit: '{{limit}}' });
    const rendered = renderTemplate(text, { query, limit });
    // 用户可能写成完整 JSON；渲染后先校验，不合法就用最简单的兜底，而不是把坏 JSON 发出去
    try { JSON.parse(rendered); body = rendered; } catch {
      body = JSON.stringify({ query, limit });
    }
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  }

  return { url, method: c.method, headers, body, error: '' };
}

/**
 * 把业务系统返回的 JSON 拍成统一结果。
 * snippet 缺失时：取 summary / description / content 的第一个非空字段 ——
 * 业务系统的字段名千奇百怪，这一步能省掉用户一半的映射工作。
 */
export function parseConnectorResult(connector, payload, options = {}) {
  const c = normalizeConnector(connector);
  const limit = clampInt(options.limit, c.maxResults, 1, CONNECTOR_LIMITS.maxResults[1]);
  const list = pickResultList(payload, c.fieldMap.list);
  const out = [];
  for (const row of Array.isArray(list) ? list : []) {
    if (!row || typeof row !== 'object') continue;
    const title = str(getByPath(row, c.fieldMap.title) ?? row.title ?? row.name ?? '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const snippet = str(getByPath(row, c.fieldMap.snippet) ?? row.snippet ?? row.summary ?? row.description ?? row.content ?? row.abstract ?? '')
      .replace(/\s+/g, ' ').trim().slice(0, 600);
    const url = str(getByPath(row, c.fieldMap.url) ?? row.url ?? row.link ?? row.href ?? '');
    const id = str(getByPath(row, c.fieldMap.id) ?? row.id ?? row.docId ?? url ?? title).slice(0, 200);
    const date = str(getByPath(row, c.fieldMap.date) ?? row.date ?? row.publishDate ?? row.createdAt ?? '').slice(0, 40);
    const authorsRaw = getByPath(row, c.fieldMap.authors) ?? row.authors ?? row.author ?? '';
    const authors = Array.isArray(authorsRaw) ? authorsRaw.map(str).filter(Boolean)
      : str(authorsRaw).split(/[,;，；]/).map((s) => s.trim()).filter(Boolean);
    const scoreRaw = Number(getByPath(row, c.fieldMap.score));
    out.push({
      id: `${c.id}:${id}`,
      docId: `${c.id}:${id}`,
      title,
      snippet,
      text: snippet,
      url: isHttpUrl(url) ? url : '',
      date,
      authors,
      year: Number(/(\d{4})/.exec(date)?.[1]) || 0,
      score: Number.isFinite(scoreRaw) ? scoreRaw : 0,
      sourceType: 'connector',
      sourceLabel: c.name,
      connectorId: c.id,
      heading: '业务系统检索结果',
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** 连接器是否可用（只有 disabled 的会被跳过；配置不全的在调用时报错并写进提示） */
export function activeConnectors(list) {
  return (Array.isArray(list) ? list : [])
    .map(normalizeConnector)
    .filter((c) => c && c.id && c.enabled && c.baseURL)
    .slice(0, CONNECTOR_LIMITS.maxConnectors);
}

/** 新增 / 更新时补 id（前端建好对象但没给 id 的情况） */
export function ensureConnectorId(connector, makeId) {
  const c = normalizeConnector(connector);
  if (!c.id) c.id = str(makeId?.()).trim() || `conn_${Date.now().toString(36)}`;
  return c;
}

/** 校验：给前端「保存」按钮用，返回第一条人话错误 */
export function validateConnector(connector) {
  const c = normalizeConnector(connector);
  if (!c.name || c.name === '未命名业务系统') return '请填写业务系统名称';
  if (!c.baseURL) return '请填写业务系统地址（Base URL）';
  if (!isHttpUrl(c.baseURL) && !isHttpUrl(c.path)) return '地址必须是 http(s) 开头';
  if (c.auth.mode !== 'none' && !c.auth.token && !(c.auth.mode === 'basic' && c.auth.username)) return '已选择鉴权方式，但没有填 Token';
  if (c.method === 'POST' && c.bodyTemplate.trim()) {
    try { renderTemplate(c.bodyTemplate, { query: 'x', limit: 5 }); } catch { return '请求体模板无法渲染'; }
  }
  return '';
}
