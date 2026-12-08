// directionRoutes.js —— 方向分析（三）：HTTP 路由 + 会话存储 + 后台分析任务
//
// 链路：检索（OpenAlex，见 directionSearch.js）→ 用户勾选 → 后台调模型
//      （prompt 与解析见 directionAnalyze.js）→ 报告落到 session.analyses。
//
// 分析为什么要做成「后台任务 + 轮询」而不是一次 POST 等结果：
//   一次分析要读 10~30 篇摘要、生成三四千字 JSON，本地 7B 模型能跑两三分钟。
//   HTTP 一步到底很容易被浏览器/代理掐断，也看不到进度。这里改成
//   POST 立刻拿 jobId，再轮询 /api/direction/job/:id 取状态与已生成字数。

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_FILTERS, MAX_TOPICS, MAX_RESULTS, SEARCH_FIELDS, SORTS, WORK_TYPES, INDEX_FIELD_ALIASES,
  normalizeFilters, normalizeTopic, searchTopics, linksFor, topicPhrases,
} from './directionSearch.js';
import {
  ANALYSIS_MODES, buildAnalysisMessages, parseAnalysisJson, normalizeAnalysis, hasAnalysisContent, normalizeMode,
  applyVisualizationFallback,
} from './directionAnalyze.js';
import { queryPublicationRank, formatRank, isWosCoreRank } from './easyscholar.js';
import { translateSegments } from './academicTranslate.js';
import { startTranslateJob, getTranslateJob, cancelTranslateJob, translateJobSummary } from './translateJobs.js';
import { createTrace, describeLiterature, resourceLabel } from './directionTrace.js';
import { DIRECTION_TEMPLATES } from './directionTemplates.js';
import { MAX_CSV_BYTES, parseResearchCsv, profileResearchCsv } from './directionData.js';

const str = (v) => String(v == null ? '' : v);
const clean = (v) => str(v).replace(/\s+/g, ' ').trim();
/** 会话里最多留几份历史报告 / 几个会话：文件要跟着数据备份走，不能无限长 */
const MAX_ANALYSES = 10;
const MAX_SESSIONS = 20;
const MAX_JOB_HISTORY = 30;
/** 单次分析最多塞几篇：50 篇摘要是本机模型还能读得动的经验上限 */
const MAX_ANALYZE_PAPERS = 50;
/** 单次翻译最多几篇：翻译引擎限速分段，比分析更吃时间 */
const MAX_TRANSLATE_PAPERS = 50;
/** 单篇摘要写进会话文件时的上限（候选列表本身不需要全文摘要） */
const SAVED_ABSTRACT = 2000;

function normalizeTopics(raw) {
  const list = (Array.isArray(raw) ? raw : []).slice(0, MAX_TOPICS);
  return list
    .map((t, i) => normalizeTopic(t, i))
    .filter((t) => topicPhrases(t.keywords).length)
    .map((t, i) => ({ ...t, id: t.id || `t${i + 1}` }));
}

/** 翻译结果解析：要求模型按「标题：/摘要：」两段输出；格式跑偏时整段当摘要兜底 */
export function parseTranslation(text) {
  const raw = str(text).replace(/\r\n/g, '\n').trim();
  const title = /^(?:标题|Title)\s*[:：]\s*([\s\S]*?)(?:\n\s*(?:摘要|Abstract)\s*[:：]|$)/im.exec(raw)?.[1];
  const abstract = /^(?:摘要|Abstract)\s*[:：]\s*([\s\S]*)$/im.exec(raw)?.[1];
  return { title: clean(title), abstract: clean(abstract) || clean(raw) };
}

function sessionTitle(topics) {
  const names = topics.map((t) => clean(t.name) || topicPhrases(t.keywords)[0] || '').filter(Boolean);
  const text = names.slice(0, 3).join(' × ');
  return clean(text).slice(0, 60) || `方向分析 ${new Date().toLocaleString('zh-CN')}`;
}

function slimPaper(paper) {
  return {
    id: paper.id,
    doi: paper.doi || '',
    title: paper.title || '',
    abstract: str(paper.abstract).slice(0, SAVED_ABSTRACT),
    keywords: Array.isArray(paper.keywords) ? paper.keywords.slice(0, 12) : [],
    year: paper.year || 0,
    date: paper.date || '',
    authors: Array.isArray(paper.authors) ? paper.authors.slice(0, 12) : [],
    authorLine: paper.authorLine || '',
    venue: paper.venue || '',
    venueId: paper.venueId || '',
    issn: paper.issn || '',
    isCore: paper.isCore === true,
    citedBy: paper.citedBy || 0,
    type: paper.type || '',
    language: paper.language || '',
    titleZh: clean(paper.titleZh),
    abstractZh: clean(paper.abstractZh),
    topic: paper.topic || '',
    oaUrl: paper.oaUrl || '',
    landUrl: paper.landUrl || '',
    url: paper.url || '',
    topics: Array.isArray(paper.topics) ? paper.topics : [],
  };
}

function normalizeSession(raw) {
  const now = new Date().toISOString();
  const topics = Array.isArray(raw?.topics) ? raw.topics : [];
  const papers = (Array.isArray(raw?.papers) ? raw.papers : []).slice(0, MAX_RESULTS).map(slimPaper);
  const ids = new Set(papers.map((p) => p.id));
  return {
    id: clean(raw?.id) || `dir-${randomUUID().slice(0, 8)}`,
    title: clean(raw?.title).slice(0, 60) || sessionTitle(topics),
    createdAt: clean(raw?.createdAt) || now,
    updatedAt: clean(raw?.updatedAt) || now,
    topics,
    filters: normalizeFilters(raw?.filters),
    papers,
    // 选中集合永远和候选列表对齐，避免删掉文献后留下幽灵 id
    selected: (Array.isArray(raw?.selected) ? raw.selected : []).filter((id) => ids.has(id)),
    perTopic: Array.isArray(raw?.perTopic) ? raw.perTopic : [],
    analyses: (Array.isArray(raw?.analyses) ? raw.analyses : []).slice(0, MAX_ANALYSES),
    stats: raw?.stats && typeof raw.stats === 'object' ? raw.stats : {},
    searchTrace: (Array.isArray(raw?.searchTrace) ? raw.searchTrace : []).slice(0, 100),
    model: clean(raw?.model),
    // 用户专业背景：跟随会话保存，换主题也不用重新填
    major: clean(raw?.major).slice(0, 160),
  };
}

function sessionSummary(session) {
  const latest = session.analyses[0] || null;
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    paperCount: session.papers.length,
    selectedCount: session.selected.length,
    hasAnalysis: Boolean(latest),
    topics: session.topics.map((t) => ({ id: t.id, name: t.name, keywords: t.keywords })),
    latestMode: latest?.mode || '',
    latestAt: latest?.createdAt || '',
    major: session.major || '',
    gapCount: latest?.analysis?.gaps?.length || 0,
    directionCount: latest?.analysis?.directions?.length || 0,
  };
}

/** 报告 → Markdown：导出到「Markdown 笔记」时用，也用于复制到剪贴板 */
export function analysisToMarkdown(session, record) {
  const a = record?.analysis || {};
  // evidence 里的编号对应「送进模型的那批文献」的次序，不是候选列表次序
  const order = (record?.paperIds || []).length ? record.paperIds : (session.selected || []);
  const paperAt = (n) => session.papers.find((p) => p.id === order[n - 1]) || null;
  const cite = (evidence) => (evidence || []).map((n) => {
    const paper = paperAt(n);
    return `[${n}] ${paper ? clean(paper.title).slice(0, 80) : '（文献已移除）'}`;
  }).join('；');
  const lines = [`# 方向分析：${session.title}`, '', `主题：${session.topics.map((t) => clean(t.name) || t.keywords).join('；')}`, `文献样本：${record?.paperCount || session.selected.length} 篇｜模型：${record?.model || '未记录'}｜生成时间：${record?.createdAt || ''}`, ''];
  const major = clean(record?.major || session.major);
  if (major) lines.push(`分析视角：结合用户专业「${major}」定制`, '');
  if (a.overview) lines.push('## 综述', '', a.overview, '');
  const land = a.landscape || {};
  if (land.evolution || land.consensus || land.debates || land.methodTrends) {
    lines.push('## 研究格局');
    if (land.evolution) lines.push('', `**脉络**：${land.evolution}`);
    if (land.consensus) lines.push('', `**共识**：${land.consensus}`);
    if (land.debates) lines.push('', `**分歧**：${land.debates}`);
    if (land.methodTrends) lines.push('', `**方法趋势**：${land.methodTrends}`);
    lines.push('');
  }
  if ((a.gaps || []).length) {
    lines.push('## 研究空白', '');
    a.gaps.forEach((gap, i) => {
      lines.push(`### ${i + 1}. ${gap.title}`, '', gap.statement || '');
      if (gap.why) lines.push('', `**为什么仍是空白**：${gap.why}`);
      if (gap.type) lines.push(`**空白类型**：${gap.type}`);
      if (gap.rootCause) lines.push(`**成因**：${gap.rootCause}`);
      if (gap.impact) lines.push(`**价值**：${gap.impact}`);
      if ((gap.openQuestions || []).length) lines.push('', '**仍未回答的问题**：', ...gap.openQuestions.map((q) => `- ${q}`));
      if (gap.check) lines.push(`**如何核查**：${gap.check}`);
      lines.push('', `置信度：${gap.confidence}｜证据：${cite(gap.evidence)}`, '');
    });
  }
  if ((a.directions || []).length) {
    lines.push('## 研究方向', '');
    a.directions.forEach((d, i) => {
      lines.push(`### ${i + 1}. ${d.title}`, '', `**研究问题**：${d.question || '—'}`);
      if (d.hypothesis) lines.push('', `**可检验假设**：${d.hypothesis}`);
      if (d.approach) lines.push('', `**技术路线**：${d.approach}`);
      if ((d.steps || []).length) lines.push('', '**分步计划**：', ...d.steps.map((s, n) => `${n + 1}. ${s}`));
      if (d.data) lines.push('', `**数据 / 条件**：${d.data}`);
      if (d.evaluation) lines.push(`**评价方式**：${d.evaluation}`);
      if (d.contribution) lines.push(`**预期贡献**：${d.contribution}`);
      if (d.novelty) lines.push(`**新在哪里**：${d.novelty}`);
      if (d.resources) lines.push(`**必要条件**：${d.resources}`);
      if (d.timeline) lines.push(`**阶段安排**：${d.timeline}`);
      lines.push('', `难度：${d.difficulty}${d.risks ? `｜风险：${d.risks}` : ''}`, '', `证据：${cite(d.evidence)}`, '');
    });
  }
  if ((a.clusters || []).length) {
    lines.push('## 主题簇', '');
    a.clusters.forEach((c) => lines.push(`- **${c.name}**：${c.summary || ''}${c.papers.length ? `（文献 ${c.papers.join('、')}）` : ''}`));
    lines.push('');
  }
  if ((a.agenda || []).length) {
    lines.push('## 执行路线图', '');
    a.agenda.forEach((item) => {
      lines.push(`### ${item.phase}`);
      if (item.goal) lines.push('', `**目标**：${item.goal}`);
      if ((item.tasks || []).length) lines.push('', ...item.tasks.map((t) => `- ${t}`));
      if (item.deliverable) lines.push('', `**交付**：${item.deliverable}`);
      lines.push('');
    });
  }
  if ((a.readingOrder || []).length) {
    lines.push('## 建议阅读顺序', '');
    a.readingOrder.forEach((r) => {
      const paper = paperAt(r.index);
      lines.push(`${r.index}. ${paper ? clean(paper.title) : `文献 ${r.index}`}${r.reason ? ` —— ${r.reason}` : ''}${r.focus ? `（重点看：${r.focus}）` : ''}`);
    });
    lines.push('');
  }
  if ((a.visualization?.keywords || []).length) {
    lines.push('## 摘要关键词（英文）', '', a.visualization.keywords.map((k) => k.text).join(' · '), '');
  }
  if ((a.cautions || []).length) {
    lines.push('## 使用边界', '');
    a.cautions.forEach((c) => lines.push(`- ${c}`));
    lines.push('');
  }
  lines.push('---', '', '> 本报告由所选文献摘要生成，未阅读全文；引用前请核对原文。');
  return lines.join('\n');
}

export function registerDirectionRoutes(app, {
  store, resolveRequestModel, fetchModelCompletion, readLLMResponse, fetchImpl, logger,
  queryRankImpl = queryPublicationRank, translateImpl = translateSegments,
} = {}) {
  const log = typeof logger === 'function' ? logger : () => {};
  /** 期刊等级查询缓存：同一期刊在多个会话里重复出现，不必每次都打 easyScholar（限速 2 次/秒） */
  const rankCache = new Map();

  const venueKey = (name) => clean(name).toLowerCase();

  /** easyScholar 单次查询 → {summary, items, wosCore, source}；失败也缓存，避免反复打接口 */
  async function rankOfVenue(name, secretKey, trace) {
    const key = venueKey(name);
    if (!key) return null;
    if (rankCache.has(key)) {
      trace?.start('本地缓存', `读取期刊核验结果「${name}」`, '期刊核验缓存')('cached', '未发送外部请求');
      return rankCache.get(key);
    }
    const finish = trace?.start('easyScholar', `核验期刊「${name}」`, 'https://www.easyscholar.cc/open/getPublicationRank');
    let value = { summary: 'easyScholar 未收录', items: [], wosCore: false, source: 'error' };
    try {
      const raw = await queryRankImpl(name, secretKey);
      if (raw?.code === 200) {
        const fmt = formatRank(raw.data);
        value = { ...fmt, wosCore: isWosCoreRank(raw.data), source: 'easyscholar' };
      }
      finish?.(raw?.code === 200 ? 'done' : 'error', raw?.code === 200 ? (value.wosCore ? '符合 WoS 核验规则' : '未识别为 WoS 核心') : '服务未返回可用核验结果');
    } catch {
      finish?.('error', '期刊核验请求失败');
      value = { summary: '等级查询失败', items: [], wosCore: false, source: 'error' };
    }
    rankCache.set(key, value);
    return value;
  }
  /** jobId → 运行状态。只在内存里，进程重启后前端重新点一次即可（报告本身已落盘） */
  const jobs = new Map();
  const searches = new Map();

  function trackRun(id, run) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) return 0;
    if (searches.has(id)) return 409;
    for (const [key, entry] of searches) {
      if (searches.size < MAX_JOB_HISTORY) break;
      if (entry.status !== 'running') searches.delete(key);
    }
    if (searches.size >= MAX_JOB_HISTORY) return 429;
    searches.set(id, run);
    return 0;
  }

  const readState = () => {
    const state = store.getDirectionState();
    const sessions = Array.isArray(state?.sessions) ? state.sessions.map(normalizeSession) : [];
    return {
      version: 1,
      sessions,
      activeSessionId: clean(state?.activeSessionId),
      preferences: { model: '', abstractChars: 1100, maxPapers: 30, language: 'zh', ...(state?.preferences || {}) },
    };
  };
  const writeState = (state) => store.saveDirectionState({
    version: 1,
    sessions: state.sessions.slice(0, MAX_SESSIONS),
    activeSessionId: state.activeSessionId,
    preferences: state.preferences,
  });
  const findSession = (state, id) => state.sessions.find((s) => s.id === id) || null;
  const touch = (session) => { session.updatedAt = new Date().toISOString(); return session; };

  const meta = {
    fields: SEARCH_FIELDS,
    indexFields: INDEX_FIELD_ALIASES,
    types: WORK_TYPES,
    sorts: SORTS,
    modes: ANALYSIS_MODES,
    researchTemplates: DIRECTION_TEMPLATES,
    limits: { maxTopics: MAX_TOPICS, maxResults: MAX_RESULTS, maxAnalyzePapers: MAX_ANALYZE_PAPERS, maxTranslatePapers: MAX_TRANSLATE_PAPERS },
    defaults: DEFAULT_FILTERS,
    source: {
      id: 'openalex',
      label: 'OpenAlex',
      note: '开放学术数据库（免密钥、含摘要与引用数）。只取英文期刊论文（含综述），排除预印本、会议论文与非核心来源；核心名单用 OpenAlex 的 CWTS Core（近似 WoS 核心），配置 easyScholar Key 后再按 WoS 收录严格核对。百度学术 / X-MOL 需要登录与人机验证，服务端取不到，已改为一键跳转。',
    },
  };

  // ---------- 会话列表 ----------
  app.get('/api/direction', (_req, res) => {
    const state = readState();
    res.json({
      sessions: state.sessions.map(sessionSummary),
      activeSessionId: state.activeSessionId,
      preferences: state.preferences,
      meta,
    });
  });

  app.get('/api/direction/session/:id', (req, res) => {
    const state = readState();
    const session = findSession(state, req.params.id);
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });
    res.json({ session, meta, links: linksFor(session.topics) });
  });

  app.patch('/api/direction/session/:id', (req, res) => {
    const state = readState();
    const session = findSession(state, req.params.id);
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });
    if (typeof req.body?.title === 'string' && clean(req.body.title)) session.title = clean(req.body.title).slice(0, 60);
    if (typeof req.body?.major === 'string') session.major = clean(req.body.major).slice(0, 160);
    if (Array.isArray(req.body?.selected)) {
      const ids = new Set(session.papers.map((p) => p.id));
      session.selected = [...new Set(req.body.selected.filter((id) => ids.has(id)))];
    }
    touch(session);
    state.activeSessionId = session.id;
    writeState(state);
    res.json({ session: sessionSummary(session) });
  });

  app.delete('/api/direction/session/:id', (req, res) => {
    const state = readState();
    const before = state.sessions.length;
    state.sessions = state.sessions.filter((s) => s.id !== req.params.id);
    if (state.sessions.length === before) return res.status(404).json({ error: '这次检索记录已不存在' });
    if (state.activeSessionId === req.params.id) state.activeSessionId = state.sessions[0]?.id || '';
    writeState(state);
    res.json({ ok: true, sessions: state.sessions.map(sessionSummary) });
  });

  // ---------- 候选文献的期刊等级 ----------
  // 前端拿到一页候选后按 venue 查询；没配 easyScholar Key 时用 OpenAlex 的核心来源标记兜底。
  app.post('/api/direction/ranks', async (req, res) => {
    const papers = (Array.isArray(req.body?.papers) ? req.body.papers : []).slice(0, 60);
    const secretKey = clean(store.getSettings()?.easyScholarKey);
    const pending = new Map();
    if (secretKey) {
      for (const p of papers) {
        const name = clean(p?.venue);
        if (name && !pending.has(venueKey(name))) pending.set(venueKey(name), name);
      }
    }
    const ranked = new Map();
    const trace = createTrace();
    const run = { trace, status: 'running' };
    const conflict = trackRun(clean(req.body?.traceId), run);
    if (conflict) return res.status(conflict).json({ error: '期刊查询任务重复或过多' });
    if (secretKey) {
      for (const [key, name] of pending) ranked.set(key, await rankOfVenue(name, secretKey, trace));
    } else {
      trace.start('easyScholar', '候选期刊核验')('skipped', '未配置密钥');
    }
    const byId = {};
    for (const p of papers) {
      const id = clean(p?.id);
      if (!id) continue;
      const es = ranked.get(venueKey(p?.venue)) || null;
      const items = es?.items?.length ? [...es.items] : [];
      if (p?.isCore === true && !items.some((i) => i.label === '核心来源')) {
        items.unshift({ label: '核心来源', value: 'CWTS Core' });
      }
      byId[id] = {
        summary: es?.summary || (p?.isCore ? 'CWTS Core 核心来源' : ''),
        items,
        wosCore: es?.wosCore === true,
        coreSource: p?.isCore === true,
        source: es?.source || (p?.isCore ? 'openalex' : 'none'),
      };
    }
    run.status = [...ranked.values()].some((rank) => rank?.source === 'error') ? 'partial' : 'done';
    res.json({
      configured: Boolean(secretKey),
      byId, events: trace.events,
      note: secretKey
        ? '等级来自 easyScholar；WoS 核心按 SCI / SSCI / AHCI / ESCI 数据集判定。'
        : '未配置 easyScholar SecretKey，仅显示 OpenAlex 的 CWTS Core 标记（与 WoS 核心高度重叠，但不是同一份名单）。',
    });
  });

  app.post('/api/direction/data-profile', (req, res) => {
    const trace = createTrace();
    const name = clean(req.body?.name).split(/[\\/]/).pop().slice(0, 180);
    const text = req.body?.text;
    const read = trace.start('本地 CSV 解析器', '读取并校验选中的 CSV', name || '选中的 CSV');
    let table;
    try {
      if (typeof text !== 'string' || !text || Buffer.byteLength(text, 'utf8') > MAX_CSV_BYTES) {
        throw new Error('请选择不超过 2 MiB 的 UTF-8 CSV 文件');
      }
      table = parseResearchCsv(text);
      read('done', `读取 ${table.rows.length} 行、${table.headers.length} 列`);
    } catch (error) {
      const message = error.code ? 'CSV 格式有误，请检查引号与每行列数' : error.message;
      read('error', message);
      return res.status(422).json({ error: message, events: trace.events });
    }
    const summarize = trace.start('本地统计', '计算每列缺失数及数值列的最小值、最大值、均值', name || '选中的 CSV');
    const summary = profileResearchCsv(table);
    summarize('done', `完成 ${summary.columns.length} 列统计`);
    res.json({ summary, events: trace.events });
  });

  // ---------- 中文翻译（翻译引擎，不走大模型；后台任务 + 轮询） ----------
  // 标题与摘要拆成两段分别送给引擎：免费接口有单次字数上限，且不再需要「标题：/摘要：」提示词格式。
  app.post('/api/direction/translate', (req, res) => {
    const state = readState();
    const session = findSession(state, clean(req.body?.sessionId));
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });
    const ids = [...new Set(Array.isArray(req.body?.paperIds) ? req.body.paperIds : [])].slice(0, MAX_TRANSLATE_PAPERS);
    const force = req.body?.force === true;
    const picked = ids
      .map((id) => session.papers.find((p) => p.id === id))
      .filter((p) => p && (force || !p.titleZh))
      .slice(0, MAX_TRANSLATE_PAPERS);
    if (!picked.length) return res.json({ byId: {}, hint: '所选文献都已翻译过', skipped: true });

    const settings = store.getSettings();
    const byIdView = {};
    const segments = [];
    for (const paper of picked) {
      if (clean(paper.title)) segments.push({ id: `${paper.id}|title`, text: paper.title });
      const abstract = clean(paper.abstract).slice(0, 1200);
      if (abstract) segments.push({ id: `${paper.id}|abstract`, text: abstract });
    }
    if (!segments.length) return res.status(400).json({ error: '所选文献没有可翻译的标题或摘要' });

    const trace = createTrace();
    const complete = trace.start('Worlex', '翻译选中的标题与摘要', '所选文献');
    const job = startTranslateJob({
      kind: 'direction',
      items: segments,
      settings,
      engine: clean(req.body?.engine),
      translateImpl,
      trace,
      onResult: (raw) => {
        const translated = Object.values(raw).filter((item) => item.translation).length;
        complete(translated === segments.length ? 'done' : translated ? 'partial' : 'error', `译出 ${translated}/${segments.length} 段`);
        for (const paper of picked) {
          const titleOut = raw[`${paper.id}|title`];
          const abstractOut = raw[`${paper.id}|abstract`];
          if (titleOut?.translation) paper.titleZh = clean(titleOut.translation).slice(0, 500);
          if (abstractOut?.translation) paper.abstractZh = clean(abstractOut.translation).slice(0, 4000);
          const error = titleOut?.error || abstractOut?.error;
          byIdView[paper.id] = {
            ...(titleOut?.translation ? { titleZh: paper.titleZh } : {}),
            ...(abstractOut?.translation ? { abstractZh: paper.abstractZh } : {}),
            ...(error ? { error: '翻译引擎未返回可用译文' } : {}),
          };
        }
        // 无论部分失败还是全部成功，已译出的都落盘
        const latest = readState();
        const target = findSession(latest, session.id);
        if (target && translated) {
          const save = trace.start('Worlex', '保存译文', '本地方向分析会话');
          for (const paper of picked) {
            const saved = target.papers.find((p) => p.id === paper.id);
            if (!saved) continue;
            if (paper.titleZh) saved.titleZh = paper.titleZh;
            if (paper.abstractZh) saved.abstractZh = paper.abstractZh;
          }
          touch(target);
          try {
            writeState(latest);
            save('done', `保存 ${translated} 段译文`);
          } catch (error) {
            save('error', '译文未写入会话');
            throw error;
          }
        }
        return byIdView;
      },
    });
    job.paperIds = picked.map((p) => p.id);
    res.json({ jobId: job.id, total: picked.length, segments: segments.length, engine: job.engine });
  });

  app.get('/api/direction/translate/job/:jobId', (req, res) => {
    const job = getTranslateJob(req.params.jobId);
    if (!job || job.kind !== 'direction') return res.status(404).json({ error: '翻译任务已结束（或服务已重启）' });
    res.json(translateJobSummary(job));
  });

  app.post('/api/direction/translate/job/:jobId/cancel', (req, res) => {
    const ok = cancelTranslateJob(req.params.jobId);
    res.json({ ok });
  });

  // ---------- 检索 ----------
  app.get('/api/direction/search-trace/:id', (req, res) => {
    const run = searches.get(req.params.id);
    if (!run) return res.status(404).json({ error: '检索执行记录不存在' });
    res.json({ status: run.status, events: run.trace.events });
  });

  app.post('/api/direction/search', async (req, res) => {
    const topics = normalizeTopics(req.body?.topics);
    if (!topics.length) return res.status(400).json({ error: '请至少填一个主题关键词（多个词用逗号分隔表示「必须同时包含」）' });
    const filters = normalizeFilters(req.body?.filters);
    const mailto = clean(req.body?.mailto);
    const trace = createTrace();
    const run = { trace, status: 'running' };
    const traceId = clean(req.body?.traceId);
    const conflict = trackRun(traceId, run);
    if (conflict) return res.status(conflict).json({ error: conflict === 409 ? '检索任务已存在' : '运行中的检索过多，请稍后再试' });
    const complete = trace.start('Worlex', '检索科研文献', '方向分析');
    try {
      const result = await searchTopics(topics, filters, { fetchImpl, mailto, concurrency: 3, trace });
      if (result.error) {
        complete('error', '检索条件无效');
        run.status = 'error';
        return res.status(400).json({ error: result.error });
      }
      const failures = result.perTopic.filter((topic) => topic.error).length;
      if (result.perTopic.every((topic) => !topic.pages && topic.error)) {
        complete('error', '所有主题的首个检索请求均失败');
        run.status = 'error';
        return res.status(502).json({ error: '所有主题的检索请求均失败，请查看执行记录后重试' });
      }
      trace.start('本地筛选', '按检索范围筛选并合并主题', 'OpenAlex 返回的文献元数据')('done',
        `去重 ${result.duplicated} 篇，保留 ${result.papers.length} 篇候选${failures ? `；${failures} 个主题检索失败` : ''}`);

      // 严格口径：配了 easyScholar Key 时再按 WoS 收录交叉核对一次。
      // OpenAlex 的 is_core 是 CWTS Core，虽然高度重叠但不是 WoS 名单；
      // 没配 Key 时只能保留核心来源标记，并在界面上如实说明。
      const secretKey = clean(store.getSettings()?.easyScholarKey);
      let wosFiltered = 0;
      let wosStrict = false;
      if (secretKey && result.papers.length) {
        const names = new Map();
        for (const p of result.papers) {
          const name = clean(p.venue);
          if (name) names.set(venueKey(name), name);
        }
        const checked = new Map();
        let budget = 30;   // easyScholar 限速 2 次/秒，别把一次检索拖到几分钟
        for (const [key, name] of names) {
          if (budget <= 0) break;
          checked.set(key, await rankOfVenue(name, secretKey, trace));
          budget -= 1;
        }
        const unverified = names.size - [...checked.values()].filter((rank) => rank?.source === 'easyscholar').length;
        const before = result.papers.length;
        wosStrict = unverified === 0 && result.papers.every((paper) => venueKey(paper.venue));
        result.papers = result.papers.filter((p) => {
          const rank = checked.get(venueKey(p.venue));
          return rank?.source === 'easyscholar' ? rank.wosCore === true : p.isCore === true;
        });
        wosFiltered = before - result.papers.length;
        trace.start('本地筛选', '应用期刊核验结果', '期刊核验结果及 CWTS Core 标记')('done',
          `排除 ${wosFiltered} 篇；${unverified} 种期刊未完成 WoS 核验，未核验文献仍按 CWTS Core 判断`);
      } else {
        trace.start('easyScholar', '期刊核验')('skipped', secretKey ? '没有候选文献' : '未配置 easyScholar Key，未访问');
      }

      const summarize = trace.start('本地统计', '统计年份与摘要覆盖', '本次候选文献元数据');
      const literature = describeLiterature(result.papers);
      summarize('done', `有摘要 ${literature.withAbstract}/${result.papers.length} 篇，年份缺失 ${literature.missingYear} 篇${literature.byYear.length ? `；年度篇数：${literature.byYear.map(([year, count]) => `${year}：${count}`).join('，')}` : ''}`);

      const state = readState();
      const existing = clean(req.body?.sessionId) ? findSession(state, req.body.sessionId) : null;
      const session = normalizeSession({
        ...(existing || {}),
        id: existing?.id,
        topics,
        filters,
        papers: result.papers,
        perTopic: result.perTopic,
        stats: {
          duplicated: result.duplicated || 0,
          truncated: Boolean(result.truncated),
          droppedByExclude: (result.perTopic || []).reduce((sum, t) => sum + (t.droppedByExclude || 0), 0),
          droppedByScope: (result.perTopic || []).reduce((sum, t) => sum + (t.droppedByScope || 0), 0),
          wosFiltered,
          totalHits: (result.perTopic || []).reduce((sum, t) => sum + (t.total || 0), 0),
          searchedAt: new Date().toISOString(),
        },
        // 换了一批候选，旧报告仍然留着（标题里标了当时的文献数），但选中集合只保留还在列表里的
        selected: existing?.selected || [],
      });
      if (!existing) session.title = clean(req.body?.title).slice(0, 60) || sessionTitle(topics);
      touch(session);

      if (existing) {
        const index = state.sessions.findIndex((s) => s.id === session.id);
        state.sessions[index] = session;
      } else {
        state.sessions.unshift(session);
      }
      state.activeSessionId = session.id;
      const saved = trace.start('Worlex', '保存本次检索', '本地方向分析会话');
      const searchStatus = failures ? 'partial' : 'done';
      const searchResult = `保留 ${session.papers.length} 篇候选${failures ? `，${failures} 个主题检索不完整` : ''}`;
      // Persist a terminal snapshot in the same write as the search results.
      session.searchTrace = trace.events.map((event) => event.status === 'running' ? {
        ...event, status: event === trace.events[0] ? searchStatus : 'done', elapsedMs: Date.now() - event.at,
        result: event === trace.events[0] ? searchResult : '已保存',
      } : event);
      try { writeState(state); } catch (error) { saved('error', '本地写入失败'); throw error; }
      saved('done', '已保存');
      complete(searchStatus, searchResult);
      run.status = searchStatus;
      session.searchTrace = trace.events;
      res.json({
        session,
        meta,
        links: linksFor(session.topics),
        empty: session.papers.length === 0, partial: Boolean(failures),
        wosStrict,
        hint: session.papers.length
          ? (wosStrict ? '' : '未完成 WoS 核验的文献使用 CWTS Core 标记；两者不是同一口径。')
          : '没有命中：试试放宽年份 / 引用数限制，或改用英文关键词（该数据源以英文文献为主）。',
      });
    } catch {
      complete('error', '检索未完成或结果未保存');
      trace.closePending('error', '检索中断');
      run.status = 'error';
      const message = '检索未完成或结果未保存，请查看执行记录后重试';
      log(`[方向分析] ${message}`);
      res.status(502).json({ error: message });
    }
  });

  // ---------- 分析（后台任务） ----------
  app.post('/api/direction/analyze', (req, res) => {
    const state = readState();
    const session = findSession(state, clean(req.body?.sessionId));
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });

    const wanted = Array.isArray(req.body?.paperIds) ? req.body.paperIds : session.selected;
    const byId = new Map(session.papers.map((p) => [p.id, p]));
    const papers = [...new Set(wanted)].map((id) => byId.get(id)).filter(Boolean);
    if (!papers.length) return res.status(400).json({ error: '请先勾选至少 1 篇文献' });
    if (papers.length > MAX_ANALYZE_PAPERS) return res.status(400).json({ error: `单次最多分析 ${MAX_ANALYZE_PAPERS} 篇，请减少勾选` });
    if (!papers.some((p) => str(p.abstract).length >= 60)) {
      return res.status(400).json({ error: '所选文献都没有摘要，无法做空白分析。请换几篇带摘要的文献，或放宽「只看有摘要」的限制重新检索' });
    }

    const picked = resolveRequestModel(req.body?.profileId);
    if (picked?.error) return res.status(400).json({ error: picked.error });
    const profile = picked.profile;
    if (req.body?.allowAbstractTransfer !== true) return res.status(400).json({ error: '请先确认将所选文献的标题与摘要发送至所选模型' });

    const running = [...jobs.values()].find((j) => j.sessionId === session.id && j.status === 'running');
    if (running) return res.status(409).json({ error: '这一次检索正在分析中，等它跑完再开新的', jobId: running.id });

    const mode = normalizeMode(req.body?.mode);
    // 专业背景以本次输入为准；没带就用会话里存的，前端也会在输入时自动保存。
    const major = clean(req.body?.major ?? session.major).slice(0, 160);
    const job = {
      id: `job-${randomUUID().slice(0, 8)}`,
      sessionId: session.id,
      mode,
      major,
      status: 'running',
      text: '',
      error: '',
      analysis: null,
      model: profile.model || '',
      paperIds: papers.map((p) => p.id),
      paperCount: papers.length,
      startedAt: Date.now(),
      finishedAt: 0,
      cancel: () => {},
      trace: createTrace(),
      controller: new AbortController(),
    };
    job.trace.start('用户确认', '授权本次模型分析', profile.label ? `${profile.label} / ${profile.model || ''}` : profile.model || '所选模型')('done', `已确认提交 ${papers.length} 篇所选文献；不切换供应商`);
    jobs.set(job.id, job);
    // 只留最近的若干条任务记录，避免长跑进程里无限攒
    if (jobs.size > MAX_JOB_HISTORY) {
      const stale = [...jobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt);
      for (const item of stale.slice(0, jobs.size - MAX_JOB_HISTORY)) jobs.delete(item.id);
    }

    session.selected = papers.map((p) => p.id);
    session.model = job.model;
    session.major = major;
    touch(session);
    state.activeSessionId = session.id;
    writeState(state);

    runAnalysis({
      job, session, papers, mode,
      focus: clean(req.body?.focus),
      major,
      profile,
      fetchModelCompletion, readLLMResponse, log,
      onDone: (analysis) => {
        const record = {
          id: `rep-${randomUUID().slice(0, 8)}`,
          mode,
          major: job.major,
          model: job.model,
          createdAt: new Date().toISOString(),
          elapsedMs: Date.now() - job.startedAt,
          paperCount: papers.length,
          paperIds: papers.map((p) => p.id),
          analysis,
          trace: job.trace.events.map((event) => event.status === 'running'
            ? { ...event, status: 'done', result: '报告已保存', elapsedMs: Date.now() - event.at }
            : event),
        };
        // 这里必须重新读一次状态：分析跑了两三分钟，期间用户可能已经改过标题或勾选
        const latest = readState();
        const target = findSession(latest, session.id);
        if (!target) throw new Error('这次检索会话已删除');
        target.analyses = [record, ...(target.analyses || [])].slice(0, MAX_ANALYSES);
        target.model = job.model;
        touch(target);
        latest.activeSessionId = target.id;
        writeState(latest);
        job.recordId = record.id;
      },
    }).catch((error) => {
      job.status = job.controller.signal.aborted ? 'cancelled' : 'error';
      job.trace.closePending(job.status, job.status === 'cancelled' ? '已取消' : '分析中断');
      job.finishedAt = Date.now();
      job.error = job.status === 'cancelled' ? '已取消' : (error?.directionMessage || '分析失败，请查看执行记录');
      log(`[方向分析] 分析失败：${job.error}`);
    });

    res.json({ jobId: job.id, paperCount: papers.length, mode, model: job.model, major });
  });

  app.get('/api/direction/job/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: '这次分析任务已结束（或服务已重启），请重新点「开始分析」' });
    res.json({
      id: job.id,
      status: job.status,
      chars: job.text.length,
      elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
      paperCount: job.paperCount,
      mode: job.mode,
      model: job.model,
      analysis: job.analysis,
      recordId: job.recordId || '',
      error: job.error,
      events: job.trace.events,
    });
  });

  app.post('/api/direction/job/:jobId/cancel', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: '任务已结束' });
    if (job.status === 'running') {
      job.controller.abort();
      try { job.cancel(); } catch { /* 已经结束就无所谓 */ }
    }
    res.json({ ok: true });
  });

  // ---------- 报告导出 / 打开原文 ----------
  app.post('/api/direction/export-markdown', (req, res) => {
    const state = readState();
    const session = findSession(state, clean(req.body?.sessionId));
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });
    const record = (session.analyses || []).find((r) => r.id === clean(req.body?.recordId)) || session.analyses[0];
    if (!record) return res.status(400).json({ error: '还没有可导出的分析报告' });
    const content = analysisToMarkdown(session, record);
    const note = store.upsertMarkdownNote({
      id: store.newId(),
      title: `方向分析 · ${session.title}`.slice(0, 160),
      content,
      sourceName: '方向分析',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    res.json({ ok: true, noteId: note.id, title: note.title, chars: content.length });
  });

  app.get('/api/direction/markdown/:sessionId', (req, res) => {
    const state = readState();
    const session = findSession(state, req.params.sessionId);
    if (!session) return res.status(404).json({ error: '这次检索记录已不存在' });
    const record = (session.analyses || []).find((r) => r.id === clean(req.query.recordId)) || session.analyses[0];
    if (!record) return res.status(400).json({ error: '还没有可导出的分析报告' });
    res.json({ markdown: analysisToMarkdown(session, record) });
  });

  return {
    meta,
    /** 供测试断言用：当前后台任务快照 */
    jobList: () => [...jobs.values()].map((j) => ({ id: j.id, status: j.status, chars: j.text.length })),
  };
}

/** 真正跑模型的那一段：与路由分开，方便单测直接喂假模型 */
async function runAnalysis({
  job, session, papers, mode, focus, major, profile,
  fetchModelCompletion, readLLMResponse, onDone, log = () => {},
}) {
  const { signal } = job.controller;
  const build = job.trace.start('Worlex', '准备证据上下文', '所选文献及研究问题');
  const messages = buildAnalysisMessages({ topics: session.topics, papers, mode, focus, major });
  build('done', `整理 ${papers.length} 篇文献元数据与可用摘要`);
  const inference = job.trace.start('配置的模型', '从摘要生成研究空白与方向', profile.model || '所选模型');
  let request;
  let full;
  try {
    request = await fetchModelCompletion(profile, {
      model: profile.model, messages, temperature: 0.35, max_tokens: 9000,
    }, {
      stream: true, singleProvider: true, signal,
      onRequest: ({ url, format, model }) => job.trace.start(profile.label || '模型接口',
        `发送模型请求 · ${model || '所选模型'} · ${format}`, resourceLabel(url, format === 'responses' ? '/…/responses' : '/…/chat/completions')),
      onTransport: ({ url, proxyUrl }) => job.trace.start('网络连接',
        proxyUrl && url.startsWith('https:') ? '通过配置的代理发送 HTTPS 请求' : '发起模型网络请求', resourceLabel(url)),
    });
    job.cancel = () => request.abort?.();
    signal.throwIfAborted();
    if (!request.up?.ok) {
      const status = request.up?.status || 0;
      throw Object.assign(new Error('模型接口请求失败'), { directionMessage: `AI 接口返回 HTTP ${status}` });
    }
    const out = await readLLMResponse(request.up, { onDelta: (delta) => { job.text += delta; } });
    signal.throwIfAborted();
    full = str(out.full || job.text).trim();
    if (out.aborted) throw new Error('模型连接中断，未保存不完整的报告');
    inference('done', `接收 ${full.length} 个字符`);
  } catch (error) {
    inference(signal.aborted ? 'cancelled' : 'error', signal.aborted ? '已取消模型分析' : '未收到完整模型输出');
    throw error;
  } finally {
    request?.cancel?.();
    request?.abort?.();
  }

  const validate = job.trace.start('Worlex', '校验报告结构和证据编号', '模型返回的 JSON');
  try {
    const parsed = parseAnalysisJson(full);
    if (!parsed) {
      throw new Error(`模型输出不是可解析的 JSON（已生成 ${full.length} 字）。可换用能力更强的模型，或减少文献数量。`);
    }
    const analysis = normalizeAnalysis(parsed, { paperCount: papers.length, mode });
    if (!hasAnalysisContent(analysis)) {
      throw new Error('模型返回了空的空白 / 方向列表，请重试或换模型');
    }
    // 模型偶尔漏给 visualization：用词本身来自摘要与作者关键词的本地兜底补齐，
    // 保证「英文词云 + 主题图谱」不会因模型格式跑偏而整块消失。
    const vizBefore = JSON.stringify([analysis.visualization.keywords.length, analysis.visualization.nodes.length, analysis.clusters.length]);
    applyVisualizationFallback(analysis, papers);
    const vizAfter = JSON.stringify([analysis.visualization.keywords.length, analysis.visualization.nodes.length, analysis.clusters.length]);
    validate('done', `保留 ${(analysis.gaps || []).length} 个研究空白、${(analysis.directions || []).length} 个方向；${vizBefore !== vizAfter ? '英文词云 / 图谱已按摘要与关键词补齐；' : ''}不等于事实核验`);
    job.analysis = analysis;
    const save = job.trace.start('Worlex', '保存分析报告', '本地方向分析会话');
    try {
      onDone?.(analysis);
      save('done', '报告已保存');
    } catch (error) {
      save('error', '报告未写入本地会话');
      log(`[方向分析] 报告落盘失败：${error.message}`);
    }
    job.status = 'done';
    job.finishedAt = Date.now();
  } catch (error) {
    validate('error', error.message);
    error.directionMessage = error.message;
    throw error;
  }
}
