/* direction.js —— 方向分析视图
 *
 * 挂载约定与 special-issue.js / knowledge-graph.js 一致：
 *   切入  window.DirectionView.mount(container)
 *   切走  window.DirectionView.close()
 *
 * 数据流：
 *   GET    /api/direction                      会话列表 + 元信息（字段/排序/模式）
 *   GET    /api/direction/session/:id          单个会话（候选文献 + 历史报告）
 *   POST   /api/direction/search               检索（落库成会话）
 *   POST   /api/direction/analyze              启动后台分析 → 拿 jobId
 *   GET    /api/direction/job/:id              轮询：状态 / 已生成字数 / 报告
 *   POST   /api/direction/job/:id/cancel       取消
 *   PATCH  /api/direction/session/:id          改标题 / 存勾选
 *   DELETE /api/direction/session/:id          删会话
 *   GET    /api/direction/markdown/:id         报告转 Markdown（复制用）
 *   POST   /api/direction/export-markdown      报告存进「Markdown 笔记」
 *
 * 布局：左「检索条件」+ 右「候选文献 / 分析报告」两个页签。
 * 为什么不是卡片网格：候选动辄几十篇、要逐篇勾选对比，行式列表一屏能看到 8~10 条，
 * 勾选和读标题是一件事；分析报告则要读长文，所以两者分页签而不是硬塞在一屏。
 */
(() => {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = (u) => {
    try { const x = new URL(String(u || '')); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; }
  };
  const toast = (msg, type = '') => window.Worlex?.toast?.(msg, type) || console.log('[方向分析]', msg);

  async function api(path, opts = {}) {
    const init = { ...opts };
    if (init.body !== undefined) {
      init.body = JSON.stringify(init.body);
      init.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    }
    if (window.Worlex?.api) return window.Worlex.api(path, init);
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  // 类型 / 语言 / 核心期刊是硬口径，服务端也会再归一一次：
  // 只要英文期刊论文（含综述），排除预印本、会议论文与非核心来源。
  const DEFAULT_FILTERS = {
    yearFrom: 0, yearTo: 0, minCitations: 0,
    type: 'article|review', language: 'en', coreOnly: true,
    onlyWithAbstract: true, includeRetracted: false, sort: 'relevance', perTopic: 30,
  };
  const PAGE_SIZE = 10;
  // 单次分析最多 50 篇：与后端 meta.limits.maxAnalyzePapers 对齐
  const MAX_SELECT = 50;
  const TRANSLATE_ENGINE_KEY = 'direction:translateEngine';
  const MAJOR_KEY = 'direction:major';

  const S = {
    mounted: false,
    container: null,
    root: null,
    meta: null,
    sessions: [],
    session: null,
    // 侧栏编辑区（与已保存会话解耦：改条件不该立刻改掉历史）
    topics: [],
    filters: { ...DEFAULT_FILTERS },
    tab: 'papers',
    busy: '',
    job: null,
    liveTrace: null,
    sideTraces: new Map(),
    csvSummary: null,
    csvBusy: false,
    pollTimer: null,
    selection: new Set(),
    expanded: new Set(),
    page: 1,
    ranks: {},          // paperId → {summary, items, wosCore, coreSource}
    rankLoading: false,
    rankNote: '',
    translating: false,
    translateEngine: localStorage.getItem(TRANSLATE_ENGINE_KEY) || '',
    major: localStorage.getItem(MAJOR_KEY) || '',
    translateJobId: '',
    translateSessionId: '',
    translateTimer: null,
    engines: [],
    vizTab: 'wordcloud',
    reportId: '',
    error: '',
    hint: '',
    pollStartedAt: 0,
  };

  const $ = (sel) => S.root?.querySelector(sel);
  const $$ = (sel) => [...(S.root?.querySelectorAll(sel) || [])];
  const nowYear = new Date().getFullYear();

  // ==================== 挂载 ====================

  function mount(container) {
    S.container = container;
    if (!S.mounted) {
      container.innerHTML = skeleton();
      S.mounted = true;
      bind();
    }
    S.root = container;
    if (!S.topics.length) S.topics = [blankTopic()];
    loadEngines();
    refresh();
    // 切走再回来时（分析还在跑），把轮询接上，否则会一直显示「分析中…」不更新
    if (S.job?.status === 'running' && S.job.id && !S.pollTimer) startPoll(S.job.id);
    if (S.translateJobId && S.translating) pollTranslate(S.translateJobId);
  }

  function close() {
    stopPoll();
  }

  function skeleton() {
    return `
      <div class="dir-shell">
        <aside class="dir-side">
          <div class="dir-side-head">
            <div class="dir-side-title">检索条件</div>
            <select class="dir-history" data-dir="history" title="历史检索"><option value="">历史检索…</option></select>
          </div>
          <label class="dir-template-label" for="dir-research-template">拟研究方向</label>
          <select id="dir-research-template" class="dir-select dir-template" data-dir="template"><option value="">选择研究模板…</option></select>
          <div class="dir-topics" data-dir-topics></div>
          <button class="btn btn-sm dir-add-topic" data-dir="add-topic">＋ 添加主题</button>
          <div class="dir-adv">
            <details data-dir-adv>
              <summary>高级检索</summary>
              <div class="dir-adv-body">
                <div class="dir-adv-row">
                  <label>年份</label>
                  <input class="dir-num" type="number" min="1900" max="${nowYear + 1}" placeholder="起" data-filter="yearFrom">
                  <span>–</span>
                  <input class="dir-num" type="number" min="1900" max="${nowYear + 1}" placeholder="止" data-filter="yearTo">
                </div>
                <div class="dir-adv-row">
                  <label>最低被引</label>
                  <input class="dir-num" type="number" min="0" step="10" placeholder="0" data-filter="minCitations">
                  <label class="dir-inline-check"><input type="checkbox" data-filter="onlyWithAbstract" checked> 只保留有摘要</label>
                </div>
                <div class="dir-scope-note">仅英文期刊论文（含综述）；预印本、会议论文、非核心来源不纳入</div>
                <div class="dir-adv-row">
                  <label>排序</label>
                  <select class="dir-select" data-filter="sort">
                    <option value="relevance">相关度</option>
                    <option value="cited">引用数</option>
                    <option value="recent">最新发表</option>
                  </select>
                  <label>每主题</label>
                  <input class="dir-num" type="number" min="5" max="50" step="5" value="30" data-filter="perTopic">
                </div>
                <label class="dir-inline-check"><input type="checkbox" data-filter="includeRetracted"> 包含已撤稿文献</label>
              </div>
            </details>
          </div>
          <div class="dir-side-foot">
            <button class="btn btn-primary dir-search-btn" data-dir="search">检索文献</button>
            <div class="dir-jump">
              <span>去网页看：</span>
              <button class="dir-link" data-dir="jump-baidu">百度学术</button>
              <button class="dir-link" data-dir="jump-xmol">X-MOL</button>
            </div>
          </div>
        </aside>

        <main class="dir-main">
          <div class="dir-main-head">
            <div class="seg-tabs dir-tabs">
              <button class="seg-tab active" data-dirtab="papers">候选文献 <span class="dir-count" data-dir-count>0</span></button>
              <button class="seg-tab" data-dirtab="report">分析报告</button>
              <button class="seg-tab" data-dirtab="trace">执行记录</button>
              <button class="seg-tab" data-dirtab="data">数据分析</button>
            </div>
            <div class="tb-spacer"></div>
            <label class="dir-inline-check dir-all"><input type="checkbox" data-dir="select-all"> 全选（前50）</label>
            <button class="btn btn-sm" data-dir="select-top50" title="一键勾选前 50 篇候选文献（单次分析上限）">一键选前 50 篇</button>
            <span class="dir-selcount" data-dir-selcount>已选 0 / 50 篇</span>
            <select class="dir-select dir-translate-engine" data-dir="translate-engine" title="翻译引擎（不使用大模型）"><option value="">翻译引擎：自动</option></select>
            <button class="btn btn-sm" data-dir="translate-selected" title="用翻译引擎把勾选文献的标题与摘要译成中文">翻译成中文</button>
            <button class="btn btn-sm hidden" data-dir="cancel-translate">取消翻译</button>
            <select class="dir-select" data-dir="mode" title="分析口径">
              <option value="both">空白 + 方向</option>
              <option value="gap">只找空白</option>
              <option value="direction">只给方向</option>
            </select>
            <div id="dirModelRow" class="ai-model-row dir-model-row"></div>
            <button class="btn btn-primary dir-run" data-dir="analyze">开始分析</button>
            <button class="btn dir-cancel hidden" data-dir="cancel">取消</button>
          </div>
          <div class="dir-context-row">
            <label for="dir-major">我的专业</label>
            <input id="dir-major" class="dir-major-input" data-dir="major" maxlength="160" placeholder="例如：管理科学与工程 / 数据挖掘 / 金融科技">
            <span>填写后，大模型会结合你的专业背景解释研究空白、细化研究方向与执行步骤</span>
          </div>
          <div class="dir-banner hidden" data-dir-banner></div>
          <div class="dir-pane" data-dirpane="papers"></div>
          <div class="dir-pane hidden" data-dirpane="report"></div>
          <div class="dir-pane hidden" data-dirpane="trace"></div>
          <div class="dir-pane hidden" data-dirpane="data">
            <div class="dir-data">
              <label class="dir-template-label" for="dir-csv">本地 CSV（UTF-8，最大 2 MiB）</label>
              <input id="dir-csv" type="file" accept=".csv,text/csv" data-dir="csv">
              <div data-dir-data-summary></div>
            </div>
          </div>
        </main>
      </div>`;
  }

  // ==================== 事件 ====================

  function bind() {
    S.container.addEventListener('click', onClick);
    S.container.addEventListener('change', onChange);
    S.container.addEventListener('input', onInput);
    S.container.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target?.matches?.('.dir-topic-kw') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSearch(); }
    });
  }

  function onClick(event) {
    const tab = event.target.closest('[data-dirtab]');
    // 切页签必须重绘：report 面板平时是空的（只有 class，没有内容），
    // 只切 class 会得到一块高度为 0 的「不可见」区域。
    if (tab) { S.tab = tab.dataset.dirtab; renderPane(); return; }

    const action = event.target.closest('[data-dir]');
    if (action) {
      const name = action.dataset.dir;
      if (name === 'add-topic') { addTopic(); return; }
      if (name === 'del-topic') { removeTopic(action.closest('[data-topic-id]')?.dataset.topicId); return; }
      if (name === 'search') { doSearch(); return; }
      if (name === 'analyze') { doAnalyze(); return; }
      if (name === 'cancel') { cancelAnalyze(); return; }
      if (name === 'select-all') { return; } // checkbox 由 change 处理
      if (name === 'select-top50') { selectTop50(); return; }
      if (name === 'jump-baidu' || name === 'jump-xmol') { jump(name === 'jump-baidu' ? 'baidu' : 'xmol'); return; }
      if (name === 'clear-selection') { S.selection.clear(); renderPapers(); renderHead(); saveSelection(); return; }
      if (name === 'cancel-translate') { cancelTranslate(); return; }
      if (name === 'viz-tab') { S.vizTab = action.dataset.vizTab; renderReport(); return; }
      if (name === 'download-svg') { downloadSvg(action.closest('.dir-viz')?.querySelector('svg')); return; }
      if (name === 'page-prev') { S.page = Math.max(1, S.page - 1); renderPapers(); return; }
      if (name === 'page-next') { S.page = Math.min(pageCount(), S.page + 1); renderPapers(); return; }
      if (name === 'translate-paper') { translatePapers([action.dataset.paperId]); return; }
      if (name === 'translate-selected') { translatePapers([...S.selection]); return; }
      if (name === 'sample') { applySample(action.dataset.sample); return; }
      if (name === 'export-md') { exportMarkdown(); return; }
      if (name === 'copy-md') { copyMarkdown(); return; }
      if (name === 'open-paper') { focusPaper(Number(action.dataset.index)); return; }
      if (name === 'switch-report') { S.reportId = action.dataset.recordId || ''; S.tab = 'report'; render(); return; }
      if (name === 'new-search' && !S.busy) { S.session = null; S.liveTrace = null; S.selection.clear(); S.tab = 'papers'; render(); return; }
      return;
    }

    const paper = event.target.closest('[data-paper-id]');
    if (paper) {
      const link = event.target.closest('a[target="_blank"]');
      if (link && !event.defaultPrevented) recordBrowserOpen(link.href);
      const box = paper.querySelector('input[type="checkbox"]');
      // 点摘要「展开」与点外链不该顺手切换勾选
      if (event.target.closest('a, .dir-abs-toggle')) return;
      if (box && event.target !== box) {
        box.checked = !box.checked;
        togglePaper(paper.dataset.paperId, box.checked);
        return;
      }
    }
  }

  function onChange(event) {
    const target = event.target;
    if (target.matches('[data-dir="csv"]')) {
      if (target.files?.[0]) profileCsv(target.files[0]);
      target.value = '';
      return;
    }
    if (target.matches('[data-dir="template"]')) {
      const template = S.meta?.researchTemplates?.find((item) => item.id === target.value);
      target.value = '';
      if (!template) return;
      if (currentTopics().length && !window.confirm('用此模板替换当前编辑区的检索主题？历史记录不会立即更改。')) return;
      S.topics = template.topics.map((topic) => ({ ...topic }));
      renderTopics();
      return;
    }
    if (target.matches('[data-dir="history"]')) {
      if (S.busy) return;
      const id = target.value;
      S.liveTrace = null;
      if (id) loadSession(id);
      return;
    }
    if (target.matches('[data-dir="select-all"]')) {
      const ids = visiblePapers().map((p) => p.id).slice(0, MAX_SELECT);
      ids.forEach((id) => (target.checked ? S.selection.add(id) : S.selection.delete(id)));
      if (visiblePapers().length > MAX_SELECT && target.checked) toast(`候选超过 ${MAX_SELECT} 篇，已勾选前 ${MAX_SELECT} 篇`, 'warn');
      renderPapers();
      renderHead();
      saveSelection();
      return;
    }
    if (target.matches('[data-dir="translate-engine"]')) {
      S.translateEngine = target.value;
      localStorage.setItem(TRANSLATE_ENGINE_KEY, S.translateEngine);
      return;
    }
    if (target.matches('[data-paper-id] input[type="checkbox"]')) {
      togglePaper(target.closest('[data-paper-id]').dataset.paperId, target.checked);
      return;
    }
    if (target.matches('[data-dir="mode"]')) {
      S.mode = target.value;
      return;
    }
    const filter = target.dataset.filter;
    if (filter) {
      const numeric = ['yearFrom', 'yearTo', 'minCitations', 'perTopic'].includes(filter);
      S.filters[filter] = target.type === 'checkbox' ? target.checked : (numeric ? Number(target.value || 0) : target.value);
    }
    const topicField = target.dataset.topicField;
    if (topicField) {
      const topic = S.topics.find((t) => t.id === target.closest('[data-topic-id]')?.dataset.topicId);
      if (topic) topic.field = target.value;
    }
  }

  function onInput(event) {
    const target = event.target;
    if (target.matches('[data-dir="major"]')) {
      S.major = target.value.slice(0, 160);
      localStorage.setItem(MAJOR_KEY, S.major);
      if (S.session && S.session.major !== S.major) {
        api(`/api/direction/session/${encodeURIComponent(S.session.id)}`, { method: 'PATCH', body: { major: S.major } })
          .then(() => { S.session.major = S.major; }).catch(() => {});
      }
      return;
    }
    const topicId = target.closest('[data-topic-id]')?.dataset.topicId;
    if (topicId && (target.matches('[data-topic-name]') || target.matches('[data-topic-kw]') || target.matches('[data-topic-exclude]'))) {
      const topic = S.topics.find((t) => t.id === topicId);
      if (!topic) return;
      if (target.matches('[data-topic-name]')) topic.name = target.value;
      if (target.matches('[data-topic-kw]')) topic.keywords = target.value;
      if (target.matches('[data-topic-exclude]')) topic.exclude = target.value;
    }
  }

  // ==================== 数据 ====================

  async function loadEngines() {
    try {
      const data = await api('/api/translate/engines');
      S.engines = data.engines || [];
    } catch { S.engines = []; }
    const box = $('[data-dir="translate-engine"]');
    if (!box) return;
    // 已配密钥的排前面，免密钥的标出来；大模型引擎不会出现在清单里
    const sorted = [...S.engines].sort((x, y) => Number(y.configured) - Number(x.configured));
    const preferred = S.translateEngine && sorted.some((e) => e.id === S.translateEngine) ? S.translateEngine : '';
    box.innerHTML = `<option value="">翻译引擎：自动</option>${sorted.map((e) =>
      `<option value="${esc(e.id)}"${preferred === e.id ? ' selected' : ''}>${esc(e.label.replace(/（[^）]*）/g, ''))}${e.configured ? ' · 已配置' : ''}</option>`).join('')}`;
    box.value = preferred;
  }

  async function refresh() {
    try {
      const data = await api('/api/direction');
      S.meta = data.meta;
      S.sessions = data.sessions || [];
      const active = data.activeSessionId;
      if (!S.session && active) {
        await loadSession(active, { silent: true });
        return;
      }
      render();
    } catch (error) {
      S.error = error.message;
      render();
    }
  }

  async function loadSession(id, { silent = false } = {}) {
    try {
      const data = await api(`/api/direction/session/${encodeURIComponent(id)}`);
      S.session = data.session;
      S.meta = data.meta || S.meta;
      S.topics = (data.session.topics || []).map((t, i) => ({ id: t.id || `t${i + 1}`, name: t.name || `主题 ${i + 1}`, keywords: t.keywords || '', exclude: t.exclude || '', field: t.field || 'default' }));
      if (!S.topics.length) S.topics = [blankTopic()];
      S.filters = { ...DEFAULT_FILTERS, ...(data.session.filters || {}) };
      if (data.session.major) {
        S.major = data.session.major;
        localStorage.setItem(MAJOR_KEY, S.major);
      }
      S.selection = new Set(data.session.selected || []);
      S.reportId = data.session.analyses?.[0]?.id || '';
      S.expanded.clear();
      S.page = 1;
      S.ranks = {};
      S.rankNote = '';
      S.error = '';
      render();
    } catch (error) {
      if (!silent) toast(error.message, 'error');
      S.session = null;
      S.topics = S.topics.length ? S.topics : [blankTopic()];
      render();
    }
  }

  function blankTopic() {
    const n = S.topics.length + 1;
    return { id: `t${Date.now().toString(36)}${n}`, name: `主题 ${n}`, keywords: '', exclude: '', field: 'default' };
  }

  function addTopic() {
    if (S.topics.length >= (S.meta?.limits?.maxTopics || 6)) { toast(`最多 ${S.meta?.limits?.maxTopics || 6} 个主题`, 'error'); return; }
    S.topics = [...S.topics, blankTopic()];
    renderTopics();
  }

  function removeTopic(id) {
    if (!id) return;
    if (S.topics.length <= 1) { toast('至少保留一个主题', 'error'); return; }
    S.topics = S.topics.filter((t) => t.id !== id);
    renderTopics();
  }

  function currentTopics() {
    return S.topics
      .map((t) => ({ ...t, keywords: String(t.keywords || '').trim() }))
      .filter((t) => t.keywords);
  }

  const visiblePapers = () => (S.session?.papers || []);
  const pageCount = () => Math.max(1, Math.ceil(visiblePapers().length / PAGE_SIZE));
  const pagedPapers = () => visiblePapers().slice((S.page - 1) * PAGE_SIZE, S.page * PAGE_SIZE);

  const titleOf = (p) => cleanText(p?.titleZh || p?.title || '（无标题）');
  const abstractOf = (p) => cleanText(p?.abstractZh || p?.abstract || '');
  function cleanText(v) { return String(v ?? '').replace(/\s+/g, ' ').trim(); }

  function rankChips(paper) {
    const rank = S.ranks[paper.id];
    if (!rank || rank.pending) return '<span class="dir-rank is-loading">等级…</span>';
    if (!rank.items?.length) return '<span class="dir-rank is-empty">—</span>';
    const toneOf = window.RankUtils?.rankSystemTone || (() => 'gray');
    return rank.items.slice(0, 4).map((i) => {
      const tone = toneOf(i.label, i.value);
      return `<span class="dir-rank rank-chip-${tone}">${esc(i.label)} <b>${esc(i.value)}</b></span>`;
    }).join('');
  }

  async function loadRanks(papers) {
    const need = papers.filter((p) => p.venue && !S.ranks[p.id]);
    if (!need.length || S.rankLoading) return;
    need.forEach((p) => { S.ranks[p.id] = { pending: true, items: [], summary: '' }; });
    S.rankLoading = true;
    const ranks = S.ranks;
    const sessionId = S.session?.id || '';
    const traceId = crypto.randomUUID?.();
    const key = `rank-${traceId || Date.now()}`;
    const label = '候选期刊等级';
    let waiting = true;
    let timer;
    const poll = async () => {
      try {
        const snapshot = await api(`/api/direction/search-trace/${encodeURIComponent(traceId)}`);
        if (waiting) updateSideTrace(key, label, snapshot.events || [], sessionId);
      } catch { /* The POST also carries the final result. */ }
      if (waiting) timer = setTimeout(poll, 800);
    };
    if (traceId) timer = setTimeout(poll, 250);
    try {
      const data = await api('/api/direction/ranks', {
        method: 'POST',
        body: { traceId, papers: need.map((p) => ({ id: p.id, venue: p.venue, isCore: p.isCore })) },
      });
      updateSideTrace(key, label, data.events || [], sessionId);
      Object.assign(ranks, data.byId || {});
      if (S.ranks === ranks) S.rankNote = data.note || '';
    } catch (e) {
      need.forEach((p) => { ranks[p.id] = { items: [], summary: '等级查询失败' }; });
    } finally {
      waiting = false;
      clearTimeout(timer);
      S.rankLoading = false;
      if (S.tab === 'papers') renderPapers();
    }
  }

  // ==================== 渲染 ====================

  function render() {
    if (!S.root) return;
    renderTopics();
    const templates = $('[data-dir="template"]');
    if (templates) templates.innerHTML = '<option value="">选择研究模板…</option>' + (S.meta?.researchTemplates || []).map((item) =>
      `<option value="${esc(item.id)}">${esc(item.label)}</option>`).join('');
    renderFilters();
    renderHistory();
    renderLinks();
    renderHead();
    renderPane();
  }

  function renderTopics() {
    const box = $('[data-dir-topics]');
    if (!box) return;
    box.innerHTML = S.topics.map((topic, index) => `
      <div class="dir-topic" data-topic-id="${esc(topic.id)}">
        <div class="dir-topic-head">
          <input class="dir-topic-name" data-topic-name value="${esc(topic.name || `主题 ${index + 1}`)}" maxlength="40" title="主题名称（只影响显示）">
          ${S.topics.length > 1 ? '<button class="dir-topic-del" data-dir="del-topic" title="删除这个主题">×</button>' : ''}
        </div>
        <textarea class="dir-topic-kw" data-topic-kw rows="2" placeholder="关键词：多个词用逗号分隔 = 必须同时包含，如 large language model, recommendation">${esc(topic.keywords)}</textarea>
        <div class="dir-topic-row">
          <select class="dir-select" data-topic-field title="在哪些字段里检索">
            ${(S.meta?.fields || [{ id: 'default', label: '全部字段' }]).map((f) => `<option value="${esc(f.id)}"${topic.field === f.id ? ' selected' : ''}>${esc(f.label)}</option>`).join('')}
          </select>
          <input class="dir-topic-ex" data-topic-exclude value="${esc(topic.exclude || '')}" placeholder="排除词（可留空）" title="标题或摘要里出现这些词就丢弃；多个用逗号分隔">
        </div>
      </div>`).join('');
  }

  function renderFilters() {
    const f = S.filters;
    const set = (sel, value) => { const box = $(sel); if (box) box.value = value; };
    set('[data-filter="yearFrom"]', f.yearFrom || '');
    set('[data-filter="yearTo"]', f.yearTo || '');
    set('[data-filter="minCitations"]', f.minCitations || '');
    set('[data-filter="sort"]', f.sort || 'relevance');
    set('[data-filter="perTopic"]', f.perTopic || 30);
    const only = $('[data-filter="onlyWithAbstract"]'); if (only) only.checked = f.onlyWithAbstract !== false;
    const retracted = $('[data-filter="includeRetracted"]'); if (retracted) retracted.checked = Boolean(f.includeRetracted);
    const mode = $('[data-dir="mode"]'); if (mode) mode.value = S.mode || 'both';
    const major = $('[data-dir="major"]'); if (major) major.value = S.major || '';
  }

  function renderHistory() {
    const box = $('[data-dir="history"]');
    if (!box) return;
    const options = S.sessions.map((s) => `<option value="${esc(s.id)}"${S.session?.id === s.id ? ' selected' : ''}>${esc(s.title)}（${s.paperCount} 篇${s.hasAnalysis ? ' · 有报告' : ''}）</option>`);
    box.innerHTML = `<option value="">历史检索（${S.sessions.length}）</option>${options.join('')}`;
  }

  function renderLinks() {
    const topics = currentTopics();
    const keywords = topics.flatMap((t) => String(t.keywords).split(/[,;，；\n]+/)).map((s) => s.trim()).filter(Boolean).slice(0, 3).join(' ');
    S.linkQuery = keywords;
  }

  function jump(which) {
    const q = S.linkQuery;
    if (!q) { toast('先在上面填一个主题关键词', 'error'); return; }
    const url = which === 'baidu'
      ? `https://xueshu.baidu.com/s?wd=${encodeURIComponent(q)}`
      : `https://www.x-mol.com/paper/search/q?option=${encodeURIComponent(q)}`;
    window.open(url, '_blank', 'noopener');
    recordBrowserOpen(url);
  }

  function recordBrowserOpen(url) {
    if (!safeUrl(url)) return;
    const at = Date.now();
    updateSideTrace(`browser-${at}`, '浏览器跳转', [{
      at, tool: '浏览器', action: '发起外部链接跳转', resource: new URL(url).origin,
      result: '已交给浏览器，页面加载结果未知', status: 'handedOff',
    }]);
  }

  function renderHead() {
    const count = visiblePapers().length;
    const countBox = $('[data-dir-count]');
    if (countBox) countBox.textContent = String(count);
    const cap = S.meta?.limits?.maxAnalyzePapers || MAX_SELECT;
    const sel = $('[data-dir-selcount]');
    if (sel) sel.textContent = `已选 ${S.selection.size} / ${cap} 篇`;
    const all = $('[data-dir="select-all"]');
    if (all) {
      const ids = visiblePapers().map((p) => p.id).slice(0, cap);
      const checked = ids.length > 0 && ids.every((id) => S.selection.has(id));
      all.checked = checked;
      all.indeterminate = !checked && ids.some((id) => S.selection.has(id));
    }
    const top50 = $('[data-dir="select-top50"]');
    if (top50) top50.disabled = !visiblePapers().length;
    const translateBtn = $('[data-dir="translate-selected"]');
    if (translateBtn) translateBtn.disabled = S.translating || !S.selection.size;
    const cancelTranslateBtn = $('[data-dir="cancel-translate"]');
    if (cancelTranslateBtn) cancelTranslateBtn.classList.toggle('hidden', !S.translating);
    const run = $('[data-dir="analyze"]');
    const cancel = $('[data-dir="cancel"]');
    const running = S.job?.status === 'running';
    if (run) {
      run.disabled = running || Boolean(S.busy);
      run.textContent = running ? '分析中…' : '开始分析';
    }
    // 跑长任务时才露出「取消」：本地 7B 模型能跑两三分钟，没有取消口子只能等
    if (cancel) cancel.classList.toggle('hidden', !running);
    const searchBtn = $('[data-dir="search"]');
    if (searchBtn) {
      searchBtn.disabled = Boolean(S.busy);
      searchBtn.textContent = S.busy === 'search' ? '检索中…' : '检索文献';
    }
    const modelRow = $('.dir-model-row');
    if (modelRow) modelRow.classList.toggle('hidden', false);
    const history = $('[data-dir="history"]');
    if (history) history.disabled = Boolean(S.busy);
  }

  function setTab(tab) {
    S.tab = tab;
    $$('[data-dirtab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.dirtab === tab));
    $$('[data-dirpane]').forEach((pane) => pane.classList.toggle('hidden', pane.dataset.dirpane !== tab));
  }

  function renderPane() {
    setTab(S.tab);
    if (S.tab === 'papers') renderPapers();
    else if (S.tab === 'report') renderReport();
    else if (S.tab === 'data') renderCsv();
    else renderTrace();
  }

  function updateSideTrace(key, label, events, sessionId = S.session?.id || '') {
    S.sideTraces.set(key, { label, events, sessionId });
    if (S.sideTraces.size > 16) S.sideTraces.delete(S.sideTraces.keys().next().value);
    if (S.tab === 'trace') renderTrace();
  }

  function renderTrace() {
    const pane = $('[data-dirpane="trace"]');
    if (!pane) return;
    const labels = { running: '运行中', done: '完成', error: '失败', partial: '部分完成', skipped: '跳过', cached: '缓存', cancelled: '已取消', handedOff: '已交接' };
    const renderEvents = (events) => `<ol class="dir-trace-list">${events.map((event) => {
      const status = labels[event.status] || '未知';
      const time = new Date(event.at).toLocaleTimeString('zh-CN');
      const elapsed = Number.isFinite(event.elapsedMs) ? ` · ${event.elapsedMs} ms` : '';
      return `<li class="dir-trace-step"><time>${esc(time)}</time>
        <div><strong>${esc(event.action)}</strong><div class="dir-trace-meta">${esc(event.tool)}${event.resource ? ` · ${esc(event.resource)}` : ''}</div>
        ${event.result ? `<div>${esc(event.result)}</div>` : ''}</div>
        <span class="dir-trace-status" data-status="${esc(event.status)}">${esc(status + elapsed)}</span></li>`;
    }).join('')}</ol>`;
    const groups = [];
    if (S.liveTrace?.events?.length) groups.push([S.liveTrace.label, S.liveTrace.events]);
    if (S.session?.searchTrace?.length && S.liveTrace?.kind !== 'search') groups.push(['最近一次已保存检索', S.session.searchTrace]);
    for (const { label, events, sessionId } of [...S.sideTraces.values()].reverse()) {
      if (events.length && (sessionId === null || sessionId === (S.session?.id || ''))) groups.push([label, events]);
    }
    for (const record of S.session?.analyses || []) {
      if (record.trace?.length && record.id !== S.liveTrace?.recordId) groups.push([`分析报告 · ${record.model || '所选模型'} · ${new Date(record.createdAt).toLocaleString('zh-CN')}`, record.trace]);
    }
    const html = groups.map(([title, events]) => `<section class="dir-trace-group"><h3>${esc(title)}</h3>${renderEvents(events)}</section>`).join('')
      || '<div class="dir-trace-empty">暂无执行记录</div>';
    if (pane._traceHtml !== html) { pane.innerHTML = html; pane._traceHtml = html; }
  }

  async function profileCsv(file) {
    if (S.csvBusy) return;
    if (!/\.csv$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
      toast('请选择不超过 2 MiB 的 CSV 文件', 'error');
      return;
    }
    S.csvBusy = true;
    S.csvSummary = null;
    const at = Date.now();
    const label = '本地 CSV 分析';
    const key = `csv-${at}`;
    const step = { at, tool: '浏览器文件接口', action: '读取用户选定的文件', resource: file.name, status: 'running' };
    const events = [step];
    const update = () => updateSideTrace(key, label, events, null);
    update();
    renderCsv();
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      Object.assign(step, { status: 'done', elapsedMs: Date.now() - at, result: `读取 ${file.size} 字节` });
      const local = { at: Date.now(), tool: 'Worlex', action: '调用本地统计接口', resource: 'POST /api/direction/data-profile', status: 'running' };
      events.push(local);
      update();
      const response = await fetch('/api/direction/data-profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: file.name, text }),
      });
      const data = await response.json();
      Object.assign(local, { status: response.ok ? 'done' : 'error', elapsedMs: Date.now() - local.at, result: `HTTP ${response.status}` });
      events.push(...(data.events || []));
      update();
      if (!response.ok) throw new Error(data.error || 'CSV 统计失败');
      S.csvSummary = data.summary;
    } catch (error) {
      if (step.status === 'running') {
        Object.assign(step, { status: 'error', elapsedMs: Date.now() - at, result: '无法读取文件或文件不是 UTF-8' });
      }
      const pending = events.find((event) => event.status === 'running');
      if (pending) Object.assign(pending, { status: 'error', elapsedMs: Date.now() - pending.at, result: '未收到可解析的本机响应' });
      update();
      toast(error.message, 'error');
    } finally {
      S.csvBusy = false;
      renderCsv();
    }
  }

  function renderCsv() {
    const box = $('[data-dir-data-summary]');
    if (!box) return;
    const input = $('[data-dir="csv"]');
    if (input) input.disabled = S.csvBusy;
    const summary = S.csvSummary;
    if (!summary) { box.textContent = S.csvBusy ? '正在统计…' : ''; return; }
    const number = (value) => Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumSignificantDigits: 8 }) : '—';
    box.innerHTML = `<p>${summary.rows} 行 · ${summary.columns.length} 列</p><div class="dir-data-scroll"><table>
      <thead><tr><th>列名</th><th>缺失</th><th>数值</th><th>最小值</th><th>最大值</th><th>均值</th></tr></thead>
      <tbody>${summary.columns.map((col) => `<tr><th scope="row">${esc(col.name)}</th><td>${col.missing}</td><td>${col.numeric}</td>
        <td>${number(col.min)}</td><td>${number(col.max)}</td><td>${number(col.mean)}</td></tr>`).join('')}</tbody></table></div>`;
  }

  function banner(text, { tone = '', spin = false } = {}) {
    const box = $('[data-dir-banner]');
    if (!box) return;
    if (!text) { box.className = 'dir-banner hidden'; box.innerHTML = ''; return; }
    box.className = `dir-banner ${tone ? `is-${tone}` : ''}`;
    box.innerHTML = `${spin ? '<span class="dir-spinner" aria-hidden="true"></span>' : ''}<span>${esc(text)}</span>`;
  }

  function renderPapers() {
    const pane = $('[data-dirpane="papers"]');
    if (!pane) return;
    if (S.error) {
      pane.innerHTML = `<div class="dir-empty"><b>出错了</b><p>${esc(S.error)}</p></div>`;
      return;
    }
    const papers = visiblePapers();
    if (!papers.length) {
      pane.innerHTML = emptyState();
      return;
    }
    if (S.page > pageCount()) S.page = pageCount();
    const shown = pagedPapers();
    const stats = S.session?.stats || {};
    const perTopic = S.session?.perTopic || [];
    const failed = perTopic.filter((t) => t.error);
    const offset = (S.page - 1) * PAGE_SIZE;
    pane.innerHTML = `
      <div class="dir-paper-head">
        <div>共 <b>${papers.length}</b> 篇候选${stats.totalHits ? `（各主题命中合计 ${Number(stats.totalHits).toLocaleString('zh-CN')} 篇）` : ''}${stats.duplicated ? `，合并去重 ${stats.duplicated} 篇` : ''}${stats.droppedByExclude ? `，按排除词过滤 ${stats.droppedByExclude} 篇` : ''}${stats.wosFiltered ? `，按 WoS 收录剔除 ${stats.wosFiltered} 篇` : ''}</div>
        ${S.selection.size ? `<button class="dir-link" data-dir="clear-selection">清空勾选</button>` : ''}
      </div>
      ${failed.length ? `<div class="dir-warn">${failed.map((t) => `${esc(t.topicName)}：${esc(t.error)}`).join('；')}</div>` : ''}
      <div class="dir-papers">${shown.map((p, i) => paperRow(p, offset + i)).join('')}</div>
      <div class="dir-pager">
        <span>第 ${S.page} / ${pageCount()} 页 · 显示 ${offset + 1}–${Math.min(offset + PAGE_SIZE, papers.length)} 篇</span>
        <span class="tb-spacer"></span>
        <button class="btn btn-sm" data-dir="page-prev"${S.page <= 1 ? ' disabled' : ''}>上一页</button>
        <button class="btn btn-sm btn-primary" data-dir="page-next"${S.page >= pageCount() ? ' disabled' : ''}>下一页</button>
      </div>
      ${S.rankNote ? `<div class="dir-rank-note">${esc(S.rankNote)}</div>` : ''}`;
    // 等级按需查询：只查这一页出现的期刊，结果缓存到会话生命周期内
    loadRanks(shown);
  }

  function paperRow(paper, index) {
    const checked = S.selection.has(paper.id);
    const open = S.expanded.has(paper.id);
    const url = safeUrl(paper.oaUrl || paper.url);
    const title = titleOf(paper);
    const abstract = abstractOf(paper);
    const translated = Boolean(paper.titleZh || paper.abstractZh);
    const tags = (paper.topics || []).slice(0, 2).map((t) => `<span class="dir-tag">${esc(t)}</span>`).join('');
    const meta = [
      paper.authorLine || '',
      paper.year || '',
      paper.venue || '',
      paper.citedBy ? `被引 ${paper.citedBy}` : '',
    ].filter(Boolean).map(esc).join(' · ');
    return `
      <div class="dir-paper${checked ? ' is-checked' : ''}${open ? ' is-open' : ''}" data-paper-id="${esc(paper.id)}">
        <label class="dir-check"><input type="checkbox"${checked ? ' checked' : ''} aria-label="选择这篇文献"></label>
        <div class="dir-paper-body">
          <div class="dir-paper-title">${esc(title)}${translated ? '<span class="dir-zh-badge">中</span>' : ''}${url ? ` <a href="${esc(url)}" target="_blank" rel="noopener">原文 ↗</a>` : ''}</div>
          <div class="dir-paper-meta">${esc(String(index + 1)).padStart(2, '0')} · ${meta || '元数据不全'}${tags ? ` ${tags}` : ''}</div>
          <div class="dir-paper-rank">${rankChips(paper)}</div>
          ${abstract
            ? `<div class="dir-paper-abs" data-abs>
                 <span class="dir-abs-text">${esc(abstract.slice(0, open ? 1400 : 180))}${!open && abstract.length > 180 ? '…' : ''}</span>
                 ${abstract.length > 180 ? `<button class="dir-abs-toggle" data-dir="toggle-abs">${open ? '收起' : '展开摘要'}</button>` : ''}
                 <button class="dir-translate-btn" data-dir="translate-paper" data-paper-id="${esc(paper.id)}" title="把标题和摘要翻译成中文">${translated ? '重译' : '译中文'}</button>
               </div>`
            : '<div class="dir-paper-abs is-missing">公开元数据没有摘要，这一篇交给模型时只能按标题判断</div>'}
        </div>
      </div>`;
  }

  function emptyState() {
    const samples = ['large language model, reasoning', 'graph neural network, recommendation', 'federated learning, privacy', '生成式对抗网络'];
    return `
      <div class="dir-empty">
        <b>先填检索条件，再点左上角「检索文献」</b>
        <ol class="dir-steps">
          <li>写 1~6 个主题；同一个主题里的词用逗号分隔 = 必须同时出现（AND），多个主题 = 分别检索后合并去重。</li>
          <li>结果按主题轮转排列，勾选你要拿去做分析的那几篇（建议 8~30 篇，太少看不出空白）。</li>
          <li>点「开始分析」，模型会按摘要找出研究空白并给出可执行的研究方向。</li>
        </ol>
        <div class="dir-samples">
          <span>试试：</span>
          ${samples.map((s) => `<button class="dir-sample" data-dir="sample" data-sample="${esc(s)}">${esc(s)}</button>`).join('')}
        </div>
      </div>`;
  }

  function applySample(text) {
    if (!S.topics.length) S.topics = [blankTopic()];
    S.topics[0].keywords = text;
    S.topics[0].name = text.split(',')[0];
    renderTopics();
  }

  function renderReport() {
    const pane = $('[data-dirpane="report"]');
    if (!pane) return;
    const analyses = S.session?.analyses || [];
    const record = analyses.find((r) => r.id === S.reportId) || analyses[0] || null;
    const live = S.job?.sessionId === S.session?.id && S.job?.status === 'done' ? S.job.analysis : null;
    const active = record || (live ? { analysis: live, mode: S.job.mode, createdAt: new Date().toISOString(), model: S.job.model, paperCount: S.job.paperCount, paperIds: S.job.paperIds } : null);

    if (!active) {
      pane.innerHTML = `
        <div class="dir-empty">
          <b>还没有分析报告</b>
          <p>在「候选文献」里勾选若干篇，点右上角「开始分析」。模型会读这些文献的摘要，产出：研究空白（哪一步没人做、差在哪）+ 研究方向（研究问题、技术路线、数据、预期贡献、风险）。</p>
          ${analyses.length ? '<p class="dir-muted">历史报告：' + analyses.map((r) => `<button class="dir-link" data-dir="switch-report" data-record-id="${esc(r.id)}">${esc(new Date(r.createdAt).toLocaleString('zh-CN'))}</button>`).join('　') + '</p>' : ''}
        </div>`;
      return;
    }

    const a = active.analysis || {};
    const order = active.paperIds || [];
    const paperAt = (n) => S.session?.papers.find((p) => p.id === order[n - 1]) || null;
    const evidence = (list) => (list || []).map((n) => {
      const p = paperAt(n);
      return `<button class="dir-ev" data-dir="open-paper" data-index="${n}" title="${esc(p ? p.title : '文献已不在候选列表')}">${n}</button>`;
    }).join('');

    const gaps = (a.gaps || []).map((gap, i) => `
      <article class="dir-card dir-gap">
        <header><span class="dir-no">G${i + 1}</span><h4>${esc(gap.title)}</h4><span class="dir-conf is-${esc(gap.confidence)}">${gap.confidence === 'high' ? '较可靠' : gap.confidence === 'low' ? '待验证' : '中等'}</span></header>
        ${gap.statement ? `<p>${esc(gap.statement)}</p>` : ''}
        ${gap.why ? `<p class="dir-why"><b>为什么仍是空白</b>${esc(gap.why)}</p>` : ''}
        <dl class="dir-kv">
          ${gap.type ? `<dt>类型</dt><dd>${esc(gap.type)}</dd>` : ''}
          ${gap.rootCause ? `<dt>成因</dt><dd>${esc(gap.rootCause)}</dd>` : ''}
          ${gap.impact ? `<dt>价值</dt><dd>${esc(gap.impact)}</dd>` : ''}
          ${gap.check ? `<dt>如何核查</dt><dd>${esc(gap.check)}</dd>` : ''}
        </dl>
        ${(gap.openQuestions || []).length ? `<ul class="dir-sublist">${gap.openQuestions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
        ${gap.evidence.length ? `<div class="dir-evrow">依据 ${evidence(gap.evidence)}</div>` : ''}
      </article>`).join('');

    const directions = (a.directions || []).map((d, i) => `
      <article class="dir-card dir-dir">
        <header><span class="dir-no">D${i + 1}</span><h4>${esc(d.title)}</h4><span class="dir-diff">难度 ${esc(d.difficulty)}</span></header>
        ${d.question ? `<p class="dir-q">${esc(d.question)}</p>` : ''}
        ${d.hypothesis ? `<p class="dir-hyp"><b>可检验假设</b>${esc(d.hypothesis)}</p>` : ''}
        <dl class="dir-kv">
          ${d.approach ? `<dt>技术路线</dt><dd>${esc(d.approach)}</dd>` : ''}
          ${d.data ? `<dt>数据 / 条件</dt><dd>${esc(d.data)}</dd>` : ''}
          ${d.evaluation ? `<dt>评价方式</dt><dd>${esc(d.evaluation)}</dd>` : ''}
          ${d.contribution ? `<dt>预期贡献</dt><dd>${esc(d.contribution)}</dd>` : ''}
          ${d.novelty ? `<dt>新在哪里</dt><dd>${esc(d.novelty)}</dd>` : ''}
          ${d.resources ? `<dt>必要条件</dt><dd>${esc(d.resources)}</dd>` : ''}
          ${d.timeline ? `<dt>阶段安排</dt><dd>${esc(d.timeline)}</dd>` : ''}
          ${d.risks ? `<dt>风险</dt><dd>${esc(d.risks)}</dd>` : ''}
        </dl>
        ${(d.steps || []).length ? `<ol class="dir-sublist dir-steps">${d.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
        ${d.evidence.length ? `<div class="dir-evrow">依据 ${evidence(d.evidence)}</div>` : ''}
      </article>`).join('');

    const clusters = (a.clusters || []).length ? `
      <section class="dir-block">
        <h3>主题簇</h3>
        <div class="dir-clusters">${a.clusters.map((c) => `
          <div class="dir-cluster"><b>${esc(c.name)}</b><span>${esc(c.summary || '')}</span>${c.papers.length ? `<em>文献 ${c.papers.join('、')}</em>` : ''}</div>`).join('')}
        </div>
      </section>` : '';

    const land = a.landscape || {};
    const landscape = (land.evolution || land.consensus || land.debates || land.methodTrends) ? `
      <section class="dir-block">
        <h3>研究格局</h3>
        <dl class="dir-kv dir-kv-wide">
          ${land.evolution ? `<dt>脉络</dt><dd>${esc(land.evolution)}</dd>` : ''}
          ${land.consensus ? `<dt>共识</dt><dd>${esc(land.consensus)}</dd>` : ''}
          ${land.debates ? `<dt>分歧</dt><dd>${esc(land.debates)}</dd>` : ''}
          ${land.methodTrends ? `<dt>方法趋势</dt><dd>${esc(land.methodTrends)}</dd>` : ''}
        </dl>
      </section>` : '';

    const agenda = (a.agenda || []).length ? `
      <section class="dir-block">
        <h3>执行路线图</h3>
        <div class="dir-agenda">${a.agenda.map((item, i) => `
          <div class="dir-phase"><b>${i + 1}. ${esc(item.phase)}</b>
            ${item.goal ? `<p>${esc(item.goal)}</p>` : ''}
            ${(item.tasks || []).length ? `<ul>${item.tasks.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
            ${item.deliverable ? `<em>交付：${esc(item.deliverable)}</em>` : ''}
          </div>`).join('')}</div>
      </section>` : '';

    const reading = (a.readingOrder || []).length ? `
      <section class="dir-block">
        <h3>建议阅读顺序</h3>
        <ol class="dir-reading">${a.readingOrder.map((r) => {
          const p = paperAt(r.index);
          return `<li><button class="dir-link" data-dir="open-paper" data-index="${r.index}">${esc(p ? p.title : `文献 ${r.index}`)}</button>${r.reason ? ` —— ${esc(r.reason)}` : ''}${r.focus ? `<span class="dir-focus">重点看：${esc(r.focus)}</span>` : ''}</li>`;
        }).join('')}</ol>
      </section>` : '';

    const cautions = (a.cautions || []).length ? `
      <section class="dir-block">
        <h3>使用边界</h3>
        <ul class="dir-cautions">${a.cautions.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      </section>` : '';

    const history = analyses.length > 1 ? `
      <div class="dir-report-history">
        <span>历史报告：</span>
        ${analyses.map((r) => `<button class="dir-link${r.id === active.id ? ' is-active' : ''}" data-dir="switch-report" data-record-id="${esc(r.id)}">${esc(new Date(r.createdAt).toLocaleString('zh-CN'))} · ${r.paperCount} 篇</button>`).join('')}
      </div>` : '';

    // 词云 / 关系图只读大模型基于摘要生成的英文数据，不再从中文标题或报告文字里提词
    const viz = window.DirectionViz ? `
      <section class="dir-block dir-viz">
        <h3>报告可视化
          <span class="dir-viz-tabs">
            <button class="dir-viz-tab${S.vizTab === 'wordcloud' ? ' active' : ''}" data-dir="viz-tab" data-viz-tab="wordcloud">词云</button>
            <button class="dir-viz-tab${S.vizTab === 'graph' ? ' active' : ''}" data-dir="viz-tab" data-viz-tab="graph">主题关系图</button>
          </span>
          <span class="tb-spacer"></span>
          <button class="dir-link" data-dir="download-svg" title="把当前图另存为 SVG">下载 SVG</button>
        </h3>
        <div class="dir-viz-body">${S.vizTab === 'graph'
          ? window.DirectionViz.graphSvg(a)
          : window.DirectionViz.wordCloudSvg(a)}</div>
        <p class="dir-viz-note">${S.vizTab === 'graph'
          ? '节点与连线全部由大模型依据所选英文摘要生成，标签为英文；线越粗表示关系越强。'
          : '关键词全部由大模型依据所选英文摘要生成（英文）；字号代表模型给出的重要程度。'}</p>
      </section>` : '';

    pane.innerHTML = `
      <div class="dir-report tools">
        <div class="dir-report-meta">
          ${esc((active.mode === 'gap' ? '只找空白' : active.mode === 'direction' ? '只给方向' : '空白 + 方向'))}
          · ${active.paperCount || order.length} 篇 · ${esc(active.model || '模型未记录')}
          · ${esc(new Date(active.createdAt).toLocaleString('zh-CN'))}
          ${esc(active.major || S.session?.major || '') ? ` · 专业：${esc(active.major || S.session.major)}` : ''}
        </div>
        <div class="dir-report-actions">
          <button class="btn btn-sm" data-dir="copy-md">复制 Markdown</button>
          <button class="btn btn-sm" data-dir="export-md">存进 Markdown 笔记</button>
        </div>
      </div>
      ${history}
      ${a.overview ? `<section class="dir-block dir-overview"><h3>这批文献在做什么</h3><p>${esc(a.overview)}</p></section>` : ''}
      ${landscape}
      ${viz}
      ${gaps ? `<section class="dir-block"><h3>研究空白 <span class="dir-n">${(a.gaps || []).length}</span></h3><div class="dir-cards">${gaps}</div></section>` : ''}
      ${directions ? `<section class="dir-block"><h3>研究方向 <span class="dir-n">${(a.directions || []).length}</span></h3><div class="dir-cards">${directions}</div></section>` : ''}
      ${clusters}${agenda}${reading}${cautions}
      <p class="dir-foot">本报告只依据所选文献的摘要生成，未阅读全文；引用前请核对原文，尤其是涉及具体数字与结论的部分。</p>`;
  }

  // ==================== 交互动作 ====================

  function selectTop50() {
    const cap = S.meta?.limits?.maxAnalyzePapers || MAX_SELECT;
    const papers = visiblePapers();
    if (!papers.length) { toast('先检索出候选文献', 'error'); return; }
    S.selection = new Set(papers.slice(0, cap).map((p) => p.id));
    S.page = 1;
    renderPapers();
    renderHead();
    saveSelection();
    toast(papers.length > cap ? `已勾选前 ${cap} 篇（单次分析上限）` : `已勾选全部 ${papers.length} 篇`, 'ok');
  }

  function togglePaper(id, checked) {
    if (!id) return;
    const cap = S.meta?.limits?.maxAnalyzePapers || MAX_SELECT;
    if (checked && !S.selection.has(id) && S.selection.size >= cap) {
      toast(`单次最多分析 ${cap} 篇，请先取消一些勾选`, 'error');
      const row = S.root.querySelector(`[data-paper-id="${CSS.escape(id)}"]`);
      if (row) { const box = row.querySelector('input[type="checkbox"]'); if (box) box.checked = false; }
      return;
    }
    if (checked) S.selection.add(id); else S.selection.delete(id);
    const row = S.root.querySelector(`[data-paper-id="${CSS.escape(id)}"]`);
    if (row) row.classList.toggle('is-checked', checked);
    renderHead();
    saveSelection();
  }

  function saveSelection() {
    const id = S.session?.id;
    if (!id) return;
    const payload = { selected: [...S.selection] };
    api(`/api/direction/session/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }).catch(() => {});
  }

  function toggleAbstract(id) {
    if (S.expanded.has(id)) S.expanded.delete(id); else S.expanded.add(id);
    const paper = visiblePapers().find((p) => p.id === id);
    const row = S.root.querySelector(`[data-paper-id="${CSS.escape(id)}"]`);
    if (!row || !paper) return;
    const open = S.expanded.has(id);
    row.classList.toggle('is-open', open);
    const text = row.querySelector('.dir-abs-text');
    const abstract = abstractOf(paper);
    if (text) text.textContent = `${abstract.slice(0, open ? 1400 : 180)}${!open && abstract.length > 180 ? '…' : ''}`;
    const btn = row.querySelector('.dir-abs-toggle');
    if (btn) btn.textContent = open ? '收起' : '展开摘要';
  }

  function applyTranslation(byId) {
    let ok = 0, errors = 0;
    for (const paper of visiblePapers()) {
      const out = byId?.[paper.id];
      if (!out) continue;
      if (out.titleZh) paper.titleZh = out.titleZh;
      if (out.abstractZh) paper.abstractZh = out.abstractZh;
      if (out.error) errors += 1; else if (out.titleZh || out.abstractZh) ok += 1;
    }
    renderPapers();
    return { ok, errors };
  }

  async function translatePapers(ids) {
    if (S.translating) return;
    const cap = S.meta?.limits?.maxTranslatePapers || MAX_SELECT;
    const valid = [...new Set(ids.filter(Boolean))]
      .filter((id) => visiblePapers().some((p) => p.id === id))
      .slice(0, cap);
    if (!valid.length) { toast('请先勾选要翻译的文献', 'error'); return; }
    if (!window.confirm(`将 ${valid.length} 篇文献的标题和可用摘要发送至翻译服务？遇到失败时可能改用其他已配置或免费翻译服务。`)) return;
    S.translateSessionId = S.session?.id || '';
    S.translating = true;
    S.tab = 'trace';
    renderPane();
    renderHead();
    banner(`正在用翻译引擎翻译 ${valid.length} 篇文献的标题与摘要…（不走大模型）`, { spin: true });
    try {
      const data = await api('/api/direction/translate', {
        method: 'POST',
        body: { sessionId: S.translateSessionId, paperIds: valid, engine: S.translateEngine || undefined },
      });
      if (data.skipped) { toast(data.hint || '所选文献都已翻译过'); S.translating = false; renderHead(); banner(''); return; }
      S.translateJobId = data.jobId;
      pollTranslate(data.jobId);
    } catch (e) {
      S.translating = false;
      S.translateJobId = '';
      renderHead();
      banner(e.message, { tone: 'error' });
    }
  }

  function pollTranslate(jobId) {
    clearTimeout(S.translateTimer);
    const tick = async () => {
      try {
        const job = await api(`/api/direction/translate/job/${encodeURIComponent(jobId)}`);
        if (S.translateJobId !== jobId) return;
        const inSession = (S.session?.id || '') === S.translateSessionId;
        updateSideTrace(jobId, '标题与摘要翻译', job.events || [], S.translateSessionId);
        if (inSession && job.byId && Object.keys(job.byId).length) applyTranslation(job.byId);
        if (job.status === 'running') {
          const pct = job.total ? Math.round(job.done / job.total * 100) : 0;
          banner(`翻译引擎处理中：${job.done} / ${job.total} 段（${pct}%）。免费接口有频率限制，批量会慢一些…`, { spin: true });
          S.translateTimer = setTimeout(tick, 1000);
          return;
        }
        clearTimeout(S.translateTimer);
        S.translating = false;
        S.translateJobId = '';
        renderHead();
        if (job.status === 'done') {
          const { ok, errors } = inSession ? applyTranslation(job.byId) : { ok: 0, errors: 0 };
          if (!inSession) { banner(''); return; }
          toast(ok ? `已翻译 ${ok} 篇${errors ? `，${errors} 篇失败（可改用已配密钥的翻译引擎重试）` : ''}` : '没有译出内容，请换一个翻译引擎重试', ok ? 'ok' : 'error');
          banner('', {});
        } else {
          banner(job.error || '翻译失败', { tone: 'error' });
        }
      } catch (e) {
        clearTimeout(S.translateTimer);
        S.translating = false;
        S.translateJobId = '';
        renderHead();
        banner(e.message, { tone: 'error' });
      }
    };
    tick();
  }

  async function cancelTranslate() {
    const jobId = S.translateJobId;
    if (!jobId) return;
    try {
      await api(`/api/direction/translate/job/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} });
      if (S.translateJobId === jobId) pollTranslate(jobId);
    } catch (error) { banner(error.message, { tone: 'error' }); }
  }

  // 展开摘要走委托（paperRow 里的按钮没有独立 handler）
  document.addEventListener('click', (event) => {
    if (!S.mounted) return;
    if (!event.target.closest('.dir-abs-toggle')) return;
    const row = event.target.closest('[data-paper-id]');
    if (row) { event.stopPropagation(); toggleAbstract(row.dataset.paperId); }
  }, true);

  async function doSearch() {
    if (S.busy) return;
    const topics = currentTopics();
    if (!topics.length) { toast('请先填一个主题关键词', 'error'); $('[data-topic-kw]')?.focus(); return; }
    S.busy = 'search';
    const traceId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : null;
    const trace = { kind: 'search', label: '本次检索', events: [] };
    S.liveTrace = trace;
    S.tab = 'trace';
    renderPane();
    let waiting = true;
    let timer;
    const pollTrace = async () => {
      try {
        const snapshot = await api(`/api/direction/search-trace/${encodeURIComponent(traceId)}`);
        if ((waiting || snapshot.status !== 'running') && S.liveTrace === trace) {
          trace.events = snapshot.events || [];
          if (S.tab === 'trace') renderTrace();
        }
      } catch { /* Search POST carries the final result or error. */ }
      if (waiting) timer = setTimeout(pollTrace, 800);
    };
    if (traceId) timer = setTimeout(pollTrace, 200);
    banner('正在检索…（每个主题一次请求，命中多时最多翻两页）', { spin: true });
    renderHead();
    try {
      // 已经在看某次检索时，重新检索覆盖这一次；否则新建
      const data = await api('/api/direction/search', {
        method: 'POST',
        body: { sessionId: S.session?.id || '', topics, filters: S.filters, traceId },
      });
      trace.events = data.session.searchTrace || [];
      S.session = data.session;
      S.meta = data.meta || S.meta;
      S.topics = (data.session.topics || []).map((t, i) => ({ id: t.id || `t${i + 1}`, name: t.name || `主题 ${i + 1}`, keywords: t.keywords || '', exclude: t.exclude || '', field: t.field || 'default' }));
      S.filters = { ...DEFAULT_FILTERS, ...(data.session.filters || {}) };
      // 重新检索后默认全选前 12 篇：用户通常就是想「先看看这批」的空白
      const keep = new Set((data.session.selected || []).filter((id) => (data.session.papers || []).some((p) => p.id === id)));
      S.selection = keep.size ? keep : new Set((data.session.papers || []).slice(0, 12).map((p) => p.id));
      S.reportId = data.session.analyses?.[0]?.id || '';
      S.page = 1;
      S.ranks = {};
      S.rankNote = '';
      S.error = '';
      await loadSessions();
      render();
      if (data.partial) banner(`检索部分完成，已保留 ${data.session.papers.length} 篇候选。`, { tone: 'warn' });
      else if (data.empty) banner(data.hint || '没有命中', { tone: 'warn' });
      else banner(`检索完成：${data.session.papers.length} 篇候选（${data.wosStrict ? '已按 WoS 收录核对' : '核心来源：CWTS Core 近似'}）`, { tone: 'ok' });
      if (!keep.size && S.selection.size) saveSelection();
      setTimeout(() => { if (S.job?.status !== 'running') banner(''); }, 4000);
    } catch (error) {
      S.error = '';
      banner(error.message, { tone: 'error' });
    } finally {
      waiting = false;
      clearTimeout(timer);
      if (traceId && S.tab === 'trace') await pollTrace();
      S.busy = '';
      renderHead();
    }
  }

  async function loadSessions() {
    try {
      const data = await api('/api/direction');
      S.sessions = data.sessions || [];
      renderHistory();
    } catch { /* 历史加载失败不影响主流程 */ }
  }

  async function doAnalyze() {
    if (S.busy) return;
    if (!S.session) { toast('先检索一次，再选文献分析', 'error'); return; }
    if (!S.selection.size) { toast('请先勾选至少 1 篇文献', 'error'); S.tab = 'papers'; renderPane(); return; }
    const cap = S.meta?.limits?.maxAnalyzePapers || MAX_SELECT;
    const picked = [...S.selection].slice(0, cap);
    if (S.selection.size > cap) toast(`单次最多分析 ${cap} 篇，已取前 ${cap} 篇`, 'warn');
    const profileId = window.Worlex?.readModelPick?.('direction') || localStorage.getItem('aiModel:direction') || '';
    if (!window.confirm(`向所选模型提交 ${picked.length} 篇文献的标题、可用摘要和研究问题？本次不会切换到其他模型供应商。`)) return;
    S.busy = 'analyze';
    const sessionId = S.session.id;
    S.liveTrace = { kind: 'analysis', label: '本次分析', events: [] };
    S.tab = 'trace';
    renderPane();
    renderHead();
    banner('正在提交分析任务…', { spin: true });
    try {
      const data = await api('/api/direction/analyze', {
        method: 'POST',
        body: {
          sessionId,
          paperIds: picked,
          mode: $('[data-dir="mode"]')?.value || 'both',
          major: $('[data-dir="major"]')?.value?.trim()?.slice(0, 160) || '',
          profileId,
          allowAbstractTransfer: true,
        },
      });
      S.job = { id: data.jobId, sessionId, status: 'running', chars: 0, analysis: null, paperIds: picked, mode: data.mode, model: data.model, paperCount: data.paperCount };
      startPoll(data.jobId);
    } catch (error) {
      S.busy = '';
      banner(error.message, { tone: 'error' });
      renderHead();
    }
  }

  function startPoll(jobId) {
    stopPoll();
    S.pollStartedAt = Date.now();
    const tick = async () => {
      try {
        const job = await api(`/api/direction/job/${encodeURIComponent(jobId)}`);
        S.job = { ...S.job, ...job };
        S.liveTrace = { kind: 'analysis', label: '本次分析', events: job.events || [], recordId: job.recordId };
        if (S.tab === 'trace') renderTrace();
        if (job.status === 'running') {
          const secs = Math.round((Date.now() - S.pollStartedAt) / 1000);
          banner(`模型正在读摘要并组织结论…已生成 ${job.chars} 字 / ${secs}s${job.paperCount ? `（${job.paperCount} 篇）` : ''}`, { spin: true });
          renderHead();
          S.pollTimer = setTimeout(tick, 1500);
          return;
        }
        stopPoll();
        S.busy = '';
        if (job.status === 'done' && job.analysis) {
          banner(job.recordId ? '分析完成' : '分析完成，但报告未保存', { tone: job.recordId ? 'ok' : 'warn' });
          // 报告已由后端落库，重新拉一次会话拿到 recordId 与历史列表
          if (job.recordId && S.session?.id === S.job.sessionId) await loadSession(S.job.sessionId, { silent: true });
          render();
          setTimeout(() => banner(''), 3000);
        } else {
          banner(job.error || '分析失败，请重试', { tone: job.status === 'cancelled' ? 'warn' : 'error' });
          renderHead();
        }
      } catch (error) {
        stopPoll();
        S.busy = '';
        banner(error.message, { tone: 'error' });
        renderHead();
      }
    };
    tick();
  }

  function stopPoll() {
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
  }

  async function cancelAnalyze() {
    const jobId = S.job?.id;
    if (!jobId) return;
    try {
      await api(`/api/direction/job/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} });
      banner('已请求取消，等待执行端确认', { tone: 'warn' });
    } catch (error) {
      banner(error.message, { tone: 'error' });
    }
  }

  function currentRecordId() {
    return S.session?.analyses?.find((r) => r.id === S.reportId)?.id || S.session?.analyses?.[0]?.id || '';
  }

  function downloadSvg(svg) {
    if (!svg) { toast('当前没有可下载的图', 'error'); return; }
    try {
      const clone = svg.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', '1440');
      clone.setAttribute('height', String(Math.round(1440 * (svg.viewBox.baseVal.height || 320) / (svg.viewBox.baseVal.width || 720))));
      const xml = new XMLSerializer().serializeToString(clone);
      const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = `方向分析-${S.vizTab === 'graph' ? '主题关系图' : '词云'}.svg`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast('SVG 已下载', 'ok');
    } catch (e) { toast(`下载失败：${e.message}`, 'error'); }
  }

  async function exportMarkdown() {
    if (!S.session) return;
    try {
      const data = await api('/api/direction/export-markdown', {
        method: 'POST',
        body: { sessionId: S.session.id, recordId: currentRecordId() },
      });
      toast(`已存进 Markdown 笔记：${data.title}`, 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function copyMarkdown() {
    if (!S.session) return;
    try {
      const data = await api(`/api/direction/markdown/${encodeURIComponent(S.session.id)}?recordId=${encodeURIComponent(currentRecordId())}`);
      await navigator.clipboard.writeText(data.markdown || '');
      toast('报告已复制为 Markdown', 'ok');
    } catch (error) {
      toast(`复制失败：${error.message}`, 'error');
    }
  }

  function focusPaper(index) {
    S.tab = 'papers';
    render();
    const id = (S.session?.analyses?.find((r) => r.id === S.reportId)?.paperIds || S.job?.paperIds || [])[index - 1];
    if (!id) { toast(`文献 ${index} 已不在候选列表里`, 'error'); return; }
    const row = S.root.querySelector(`[data-paper-id="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.add('is-flash');
    S.selection.add(id);
    row.classList.add('is-checked');
    const box = row.querySelector('input[type="checkbox"]');
    if (box) box.checked = true;
    renderHead();
    setTimeout(() => row.classList.remove('is-flash'), 1400);
  }

  window.DirectionView = { mount, close };
})();
