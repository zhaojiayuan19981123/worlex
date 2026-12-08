// store.js —— 轻量 JSON 文件持久化存储（无需数据库，零配置开箱即用）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { migrateSettings, syncLegacyFields } from './modelCatalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 数据目录可在启动时通过 configure() 重设（Electron 打包后指向 userData）
let DATA_DIR = path.join(__dirname, '..', 'data');
let DATA_FILE = path.join(DATA_DIR, 'literature.json');
let SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
let COLLECTIONS_FILE = path.join(DATA_DIR, 'collections.json');
let PROFILE_FILE = path.join(DATA_DIR, 'profile.json');
let PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
let TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
let NOTES_FILE = path.join(DATA_DIR, 'notes.json');
let CHAT_FILE = path.join(DATA_DIR, 'chat.json');
let PAPERS_FILE = path.join(DATA_DIR, 'papers.json');
let MAIL_FILE = path.join(DATA_DIR, 'mail.json');
let IDEAS_FILE = path.join(DATA_DIR, 'ideas.json');
let REVIEWS_FILE = path.join(DATA_DIR, 'reviews.json');
let MARKDOWN_NOTES_FILE = path.join(DATA_DIR, 'markdown-notes.json');
let CALENDAR_FILE = path.join(DATA_DIR, 'calendar.json');
let TOP_JOURNALS_FILE = path.join(DATA_DIR, 'top-journals.json');
let TOP_JOURNAL_ANALYSES_FILE = path.join(DATA_DIR, 'top-journal-analyses.json');
let SPECIAL_ISSUES_FILE = path.join(DATA_DIR, 'special-issues.json');
let PAPER_NOTES_FILE = path.join(DATA_DIR, 'paper-notes.json');
let PAPER_CHATS_FILE = path.join(DATA_DIR, 'paper-chats.json');
let DIRECTION_FILE = path.join(DATA_DIR, 'direction-analysis.json');

export function configure({ dataDir }) {
  if (dataDir) {
    fileCache.clear(); // 换了数据目录，旧缓存一律作废
    DATA_DIR = dataDir;
    DATA_FILE = path.join(DATA_DIR, 'literature.json');
    SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
    COLLECTIONS_FILE = path.join(DATA_DIR, 'collections.json');
    PROFILE_FILE = path.join(DATA_DIR, 'profile.json');
    PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
    TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
    NOTES_FILE = path.join(DATA_DIR, 'notes.json');
    CHAT_FILE = path.join(DATA_DIR, 'chat.json');
    PAPERS_FILE = path.join(DATA_DIR, 'papers.json');
    CONVERSATIONS_FILE = path.join(DATA_DIR, 'conversations.json');
    MAIL_FILE = path.join(DATA_DIR, 'mail.json');
    IDEAS_FILE = path.join(DATA_DIR, 'ideas.json');
    REVIEWS_FILE = path.join(DATA_DIR, 'reviews.json');
    MARKDOWN_NOTES_FILE = path.join(DATA_DIR, 'markdown-notes.json');
    CALENDAR_FILE = path.join(DATA_DIR, 'calendar.json');
    TOP_JOURNALS_FILE = path.join(DATA_DIR, 'top-journals.json');
    TOP_JOURNAL_ANALYSES_FILE = path.join(DATA_DIR, 'top-journal-analyses.json');
    SPECIAL_ISSUES_FILE = path.join(DATA_DIR, 'special-issues.json');
    PAPER_NOTES_FILE = path.join(DATA_DIR, 'paper-notes.json');
    PAPER_CHATS_FILE = path.join(DATA_DIR, 'paper-chats.json');
    DIRECTION_FILE = path.join(DATA_DIR, 'direction-analysis.json');
  }
}

export function getDataDir() {
  return DATA_DIR;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * 解析结果缓存（按 文件路径 + mtime + 大小 判定是否还有效）。
 * literature.json 已有 4MB，一次 JSON.parse 约 20ms；一个请求里
 * store.listLiterature() 会被调用好几次，逐次重读就是上百毫秒的卡顿来源。
 * 文件每次都是「写 tmp → rename」，mtime 一定变化，所以缓存不会读到旧数据。
 */
const fileCache = new Map();

function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch { return ''; }
}

function loadFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) {
      fileCache.delete(file);
      return fallback;
    }
    const stamp = fileStamp(file);
    const hit = fileCache.get(file);
    if (hit && hit.stamp === stamp) return Array.isArray(hit.data) ? hit.data.slice() : hit.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fileCache.set(file, { stamp, data });
    // 数组浅拷贝：调用方偶尔会就地 sort / splice，别让它改到缓存本身
    return Array.isArray(data) ? data.slice() : data;
  } catch (e) {
    console.error(`[store] 读取 ${file} 失败：`, e.message);
  }
  return fallback;
}

function saveFile(file, data) {
  ensureDir();
  const tmp = file + '.tmp';
  const text = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
  // 刚写下去的内容就是最新版，直接回填缓存，省掉下一次读盘 + 解析
  fileCache.set(file, { stamp: fileStamp(file), data: Array.isArray(data) ? data.slice() : data });
}

// ==================== 数据备份（防止重装/升级/误操作丢数据） ====================
// 策略：每次应用启动时做一份快照（zip 不便依赖，改为把关键 JSON 复制到一个带时间戳
// 的子目录），并滚动保留最近 KEEP 份。用户也可在设置里手动导出整包数据。
const BACKUP_DIRNAME = 'backups';
const BACKUP_KEEP = 10; // 最多保留的自动备份份数

/**
 * 所有「用户数据文件」的文件名清单（唯一数据源）。
 * 备份、恢复、导出、数据目录迁移都从这里取，避免各处手写清单而漏文件
 * —— 历史上就出现过漏搬 mail.json/tasks.json/projects.json 导致重装后配置消失。
 * 新增数据文件时只需要加到 ALL_DATA_FILES，其他功能自动跟上。
 */
const ALL_DATA_FILES = [
  'literature.json',    // 文献
  'settings.json',      // 全部设置（含多模型配置、主题、字体、数据目录）
  'collections.json',   // 文献分类
  'profile.json',       // 个人资料
  'projects.json',      // 项目管理
  'tasks.json',         // 任务安排 / 待办
  'notes.json',         // 研究记录
  'chat.json',          // AI 助手会话数据
  'papers.json',        // 论文进度
  'mail.json',          // 邮箱账户与设置
  'ideas.json',         // 灵感孵化
  'reviews.json',       // 模拟审稿
  'markdown-notes.json', // Markdown 笔记
  'conversations.json', // AI 助手会话列表
  'calendar.json',      // 科研日历
  'worldlib.json',      // 世图下载助手历史
  'pdf-translations.json', // 全文翻译作业历史
  'top-journals.json', // UTD
  'top-journal-analyses.json', // 顶刊 AI 分析记录 顶刊追踪：订阅、元数据、打卡与投递记录
  'special-issues.json', // SI 征稿：订阅、抓取结果、等级缓存、译文与主题热点历史
  'paper-notes.json',   // 阅读器笔记模式的笔记（按文献 id，含 Markdown 与思维导图两种视图）
  'paper-chats.json',   // 阅读器 AI 对话记录（按文献 id 持久化，退出不丢）
  'theses.json',        // 学位论文阅读：论文记录（含 AI 字段、分类、阅读进度）
  'thesis-collections.json', // 学位论文阅读：分类
  'thesis-quotes.json', // 学位论文阅读：摘录素材库
  'thesis-bigpaper.json', // 学位论文阅读：关联的「我的大论文」框架与阶段
  'knowledge-base.json', // v2.1.0 本地知识库索引 + 主题聚类 + 文献关系图
  'direction-analysis.json', // v2.8.0 方向分析：检索会话（主题 / 候选文献 / 分析报告）
  'journal-favorites.json', // v3.2.0 期刊收藏：收藏的刊 + 等级缓存 + 我的评价 + 投稿经历
];

export function dataFileNames() {
  // store.js 内的路径变量是权威来源；ALL_DATA_FILES 兜底覆盖「表里有但变量还没建」的情况
  const known = new Set(ALL_DATA_FILES);
  for (const f of [DATA_FILE, SETTINGS_FILE, COLLECTIONS_FILE, PROFILE_FILE, PROJECTS_FILE,
    TASKS_FILE, NOTES_FILE, CHAT_FILE, PAPERS_FILE, MAIL_FILE, IDEAS_FILE, REVIEWS_FILE, MARKDOWN_NOTES_FILE,
    CALENDAR_FILE, TOP_JOURNALS_FILE, TOP_JOURNAL_ANALYSES_FILE, SPECIAL_ISSUES_FILE, CONVERSATIONS_FILE]) {
    if (f) known.add(path.basename(f));
  }
  return [...known];
}

// 数据目录下「除备份外」的全部数据文件绝对路径（存在 + 不存在都给，交由调用方判断）
export function dataFilePaths() {
  return dataFileNames().map((f) => path.join(DATA_DIR, f));
}

export function getBackupDir() {
  return path.join(DATA_DIR, BACKUP_DIRNAME);
}

// 需要纳入备份的文件（存在才复制）
function backupFileList() {
  return dataFilePaths().filter((f) => f && fs.existsSync(f));
}

/**
 * 递归「复制」目录，优先用硬链接：跨盘 / 文件系统不支持时退回真实复制。
 * 备份目录与数据目录通常在同一块盘上，链接失败只是慢一点，不会丢数据。
 */
function linkTreeSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const d of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, d.name);
    const to = path.join(dst, d.name);
    if (d.isDirectory()) { linkTreeSync(from, to); continue; }
    if (!d.isFile()) continue;
    if (fs.existsSync(to)) continue; // 重复备份时保留已有链接
    try {
      fs.linkSync(from, to);
    } catch (_) {
      try { fs.copyFileSync(from, to); } catch (_) { /* 单个失败跳过 */ }
    }
  }
}

// 生成一份时间戳备份目录，返回目录路径（无数据可备份时返回 null）
export function createBackup(label = 'auto') {
  try {
    const files = backupFileList();
    if (!files.length) return null;
    ensureDir();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dir = path.join(getBackupDir(), `${stamp}_${label}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) {
      try { fs.copyFileSync(f, path.join(dir, path.basename(f))); } catch (_) { /* 单个失败不影响其他 */ }
    }
    // 同时把上传的 PDF 目录备份一份（附件丢失同样很致命）。
    // 用硬链接而不是复制：uploads 有 600MB+，复制一份要几秒并多占 600MB，
    // 而附件写入后从不修改，硬链接既不占空间也几乎不耗时（同一磁盘内）。
    const uploads = path.join(DATA_DIR, 'uploads');
    if (fs.existsSync(uploads)) {
      try { linkTreeSync(uploads, path.join(dir, 'uploads')); } catch (_) { /* 忽略 */ }
    }
    pruneBackups();
    return dir;
  } catch (e) {
    console.error('[store] 创建备份失败：', e.message);
    return null;
  }
}

// 只保留最近 BACKUP_KEEP 份自动备份
function pruneBackups() {
  try {
    const root = getBackupDir();
    if (!fs.existsSync(root)) return;
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort(); // 时间戳前缀，字典序即时间序
    while (dirs.length > BACKUP_KEEP) {
      const victim = dirs.shift();
      try { fs.rmSync(path.join(root, victim), { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
    }
  } catch (e) {
    console.error('[store] 清理旧备份失败：', e.message);
  }
}

/** 目录实际占用（含 uploads 子目录）；硬链接按一次计，避免把共享附件重复算账。 */
function dirUsage(full) {
  const seen = new Set();
  let total = 0;
  const walk = (dir) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { walk(p); continue; }
      if (!d.isFile()) continue;
      try {
        const st = fs.statSync(p);
        // 硬链接指向同一份数据，只算一次；某些文件系统不给 inode（恒为 0），那就别去重
        if (st.ino) {
          const id = `${st.dev}:${st.ino}`;
          if (seen.has(id)) continue;
          seen.add(id);
        }
        total += st.size;
      } catch { /* 忽略 */ }
    }
  };
  walk(full);
  return total;
}

export function listBackups() {
  try {
    const root = getBackupDir();
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(root, d.name);
        return { name: d.name, path: full, size: dirUsage(full) };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch (_) { return []; }
}

/** 删除指定备份目录（用户主动清理旧备份用）。 */
export function deleteBackup(name) {
  const safe = String(name || '').trim();
  if (!safe || /[\\/]|\.\./.test(safe)) throw new Error('备份名不合法');
  const dir = path.join(getBackupDir(), safe);
  if (!fs.existsSync(dir)) throw new Error('备份不存在');
  fs.rmSync(dir, { recursive: true, force: true });
  return safe;
}

// 从指定备份目录恢复：把其中的 JSON 覆写回数据目录（恢复前会先备份当前状态）
export function restoreBackup(name) {
  const dir = path.join(getBackupDir(), String(name || ''));
  if (!name || !fs.existsSync(dir)) throw new Error('备份不存在');
  createBackup('before-restore'); // 恢复前先留一手，避免恢复错版本无法回退
  let n = 0;
  // 恢复备份里出现的所有 .json（而不是固定清单），这样老备份里的新文件也能还原
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try { fs.copyFileSync(path.join(dir, f), path.join(DATA_DIR, f)); n++; } catch (_) { /* 忽略 */ }
  }
  const up = path.join(dir, 'uploads');
  if (fs.existsSync(up)) {
    try { fs.cpSync(up, path.join(DATA_DIR, 'uploads'), { recursive: true }); } catch (_) { /* 忽略 */ }
  }
  fileCache.clear(); // 覆盖写回的 mtime 可能与被覆盖文件同秒，直接清缓存最稳
  return n;
}

// 导出整包数据为单个对象（便于用户自己另存 / 迁移到别的电脑）
// 按文件名自动收集，新增数据文件不必再改这里。
export function exportAll() {
  const out = {
    exportedAt: new Date().toISOString(),
    version: 2,
    dataDir: DATA_DIR,
    files: {},
  };
  for (const name of dataFileNames()) {
    const p = path.join(DATA_DIR, name);
    try {
      if (fs.existsSync(p)) out.files[name] = JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch (_) { /* 单个文件坏了不影响整包导出 */ }
  }
  // 兼容旧结构：同时把常用字段平铺一份，老版本导入逻辑仍能识别
  const alias = {
    literature: 'literature.json', settings: 'settings.json', collections: 'collections.json',
    profile: 'profile.json', projects: 'projects.json', tasks: 'tasks.json', notes: 'notes.json',
    chat: 'chat.json', papers: 'papers.json', conversations: 'conversations.json', mail: 'mail.json',
    ideas: 'ideas.json', reviews: 'reviews.json', markdownNotes: 'markdown-notes.json', calendar: 'calendar.json',
  };
  for (const [k, f] of Object.entries(alias)) out[k] = out.files[f] ?? null;
  return out;
}

// ---------- 文献记录 ----------
export function listLiterature() {
  const db = loadFile(DATA_FILE, { items: [] });
  return db.items || [];
}

export function getLiterature(id) {
  return listLiterature().find((it) => it.id === id) || null;
}

/**
 * 文献库版本戳（v3.1.1）。
 *
 * 前端只在启动时拉一次列表，之后任何「服务端直接写入」（arXiv 导入、另一个窗口的
 * 改动）它都不知道，用户必须重启应用才能看到新文献。这里给一个极轻量的版本号：
 * 文件 mtime + 大小。任何一次 upsert 都会「写 tmp → rename」，戳一定变化。
 * 前端切换视图时比对它，变了才重新拉列表，没变就只花一次 stat。
 */
export function literatureVersion() {
  try {
    const st = fs.statSync(DATA_FILE);
    return { stamp: `${st.mtimeMs}:${st.size}`, count: listLiterature().length };
  } catch {
    return { stamp: '', count: 0 };
  }
}

export function upsertLiterature(record) {
  const db = loadFile(DATA_FILE, { items: [] });
  const idx = db.items.findIndex((it) => it.id === record.id);
  if (idx >= 0) {
    db.items[idx] = { ...db.items[idx], ...record };
  } else {
    db.items.unshift(record); // 新纪录放最前
  }
  saveFile(DATA_FILE, db);
  return record;
}

export function deleteLiterature(id) {
  const db = loadFile(DATA_FILE, { items: [] });
  const before = db.items.length;
  db.items = db.items.filter((it) => it.id !== id);
  saveFile(DATA_FILE, db);
  return before !== db.items.length;
}

export function newId() {
  return crypto.randomUUID();
}

// ---------- 文献分类（collections） ----------
export function listCollections() {
  return loadFile(COLLECTIONS_FILE, []);
}

export function saveCollections(list) {
  saveFile(COLLECTIONS_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 设置 ----------
export function getSettings() {
  const raw = loadFile(SETTINGS_FILE, {
    aiProvider: 'siliconflow', // 'siliconflow' | 'openai' | 'none'
    baseURL: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'deepseek-ai/DeepSeek-V4-Flash',
    // ---- 多模型配置：可保存多条（供应商 / Base URL / Key / 模型名），任选其一为激活 ----
    modelProfiles: [],
    activeProfileId: '',
    // 「两段式看图」：当前模型不支持图片时，先用这条（视觉模型）把图描述成文字再回答。
    // 留空则自动挑一个已配置且支持视觉的模型兜底。
    visionProfileId: '',
    language: 'zh',
    easyScholarKey: '', // easyScholar 期刊等级查询 SecretKey
    // 划词翻译
    translateProvider: 'siliconflow', // 'siliconflow' | 'deepl' | 'volcweb' | 'youdaoweb' | 'volcapi' | 'youdaoapi' | 'baidu' | 'tencent' | 'free'
    deeplKey: '', // DeepL API Key
    deeplEndpoint: '', // 自建 DeepLX 端点（留空则按 Key 后缀自动选官方 Free/Pro 端点）
    volcKey: '', // 火山引擎机器翻译：AccessKeyId#SecretAccessKey
    volcRegion: '', // 火山引擎地域，留空 = cn-north-1
    youdaoKey: '', // 有道智云：应用ID#应用密钥
    youdaoVocabId: '', // 有道智云词汇表 ID（可选）
    baiduKey: '', // 百度翻译开放平台：AppID#密钥
    tencentKey: '', // 腾讯云机器翻译：SecretId#SecretKey
    tencentRegion: '', // 腾讯云地域，留空 = ap-shanghai
    // 文献全文翻译（PDF）：默认参数。字段说明见 src/pdfTranslate/index.js
    // 这里只落「用户改过的部分」，渲染/版面相关的默认值由 DEFAULT_PDF_TRANSLATE_OPTIONS 兜底，
    // 以后调默认参数不需要迁移已存的 settings.json。
    pdfTranslate: {
      engine: 'auto',        // auto(跟随划词翻译的引擎设置) | llm | deepl | volcweb | youdaoweb | volcapi | youdaoapi | baidu | tencent | free
      targetLang: 'zh',
      sourceLang: 'auto',
      // mono(单语译文版) | dual(双语对照版) | reflow(重排版) | both(单语+双语) | all(三种全出)
      mode: 'both',
      pageRange: '',
      keepFormulas: true,    // 公式保留原文
      keepTables: true,      // 表格保留原文
      translateReferences: false, // 参考文献默认不翻
      glossary: [],          // [{source, target}]
      concurrency: 8,        // 并发上限（自适应池会从更低起步、顺利时逐步逼近它）
      // ---- 译文观感 ----
      fontWeight: 'medium',  // regular(常规) | medium(偏清晰，默认) | bold(加粗)
      fontFamily: 'auto',    // auto(跟随原文正文是衬线还是无衬线) | sans | serif
      fontSize: 0,           // 0 = 跟随原文自动；>0 = 全篇统一到该 pt
      respectBold: true,     // 原文加粗处（标题/强调）自动用更重的档位
      fontPath: '',          // 自定义中文字体（.ttf/.ttc/.otf）
      // ---- 重排版 ----
      reflowKeepFigures: true, // 公式/表格/插图裁下来贴回重排文档
      reflowIndent: true,      // 正文段落首行缩进两字
    },
    // 界面主题模式：light(浅色) | dark(深色) | sepia(护眼)。三套主题的完整色值在
    // public/style.css 的 [data-theme] 块里，这里只存用户选择，供跨设备/跨启动恢复。
    themeMode: 'light',
    // 数据保存目录（空 = 使用默认用户数据目录）
    dataDir: '',
    // 新手引导是否已看过（持久化到数据目录，跨启动/跨版本稳定保留）
    onboarded: false,
    onboardingVersion: 0,
    // 用户调节的表格列宽 { 列key: 像素 }（持久化到数据目录，跨启动保留）
    colWidths: {},
    // v3.6.0 Agent RAG：检索增强配置。
    // embedding 复用已配置的模型（OpenAI 兼容 /embeddings），拿不到向量就自动退化为纯词法检索；
    // agent 控制「几轮检索 / 每轮几个检索式 / 是否让模型重排」。
    rag: {
      embedding: { enabled: false, profileId: '', model: '', batchSize: 16, maxChars: 4000, timeoutSeconds: 60, cacheLimit: 60000 },
      agent: { maxRounds: 2, queriesPerRound: 3, localTopK: 40, remoteLimit: 5, maxDocs: 6, maxPerDoc: 2, minEvidence: 3, minTopScore: 0, rerank: true, expand: true, budgetMs: 12000 },
    },
    // 业务系统连接器（通用 REST 检索）。token 明文只存在本地 settings.json，不出现在任何接口返回里
    ragConnectors: [],
  });
  // 老版本的 settings.json 里没有 modelProfiles。这里做一次就地迁移，
  // 迁移结果只返回给调用方，落盘交给 saveSettings（避免读接口产生副作用）。
  const migrated = migrateSettings(raw);
  return migrated;
}

export function saveSettings(settings) {
  const next = syncLegacyFields(migrateSettings(settings));
  // 1.7.2 起已移除外文文献检索；保存时清除旧的服务选择与 SerpAPI Key。
  delete next.literatureSearchProvider;
  delete next.serpApiKey;
  saveFile(SETTINGS_FILE, next);
  return next;
}

// ---------- 个人资料（用户名等） ----------
export function getProfile() {
  return loadFile(PROFILE_FILE, {
    name: '研究生',   // 用户名（可修改）
    field: '',        // 专业方向
    grade: '',        // 年级（如 硕士二年级）
    school: '',       // 学校/院系
    avatar: '',        // 头像：留空则前端显示姓名首字（不再默认 emoji）
    progress: 0,      // 学业进度 0-100（手动设定）
  });
}

export function saveProfile(profile) {
  const merged = { ...getProfile(), ...profile };
  saveFile(PROFILE_FILE, merged);
  return merged;
}

// ---------- 科研项目 ----------
export function listProjects() {
  return loadFile(PROJECTS_FILE, []);
}

export function saveProjects(list) {
  saveFile(PROJECTS_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 任务 ----------
export function listTasks() {
  return loadFile(TASKS_FILE, []);
}

export function saveTasks(list) {
  saveFile(TASKS_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 实验记录 ----------
export function listNotes() {
  return loadFile(NOTES_FILE, []);
}

export function saveNotes(list) {
  saveFile(NOTES_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 灵感孵化 ----------
export function listIdeas() {
  return loadFile(IDEAS_FILE, []);
}

export function getIdea(id) {
  return listIdeas().find((idea) => idea.id === id) || null;
}

export function saveIdeas(list) {
  saveFile(IDEAS_FILE, Array.isArray(list) ? list : []);
  return list;
}

export function upsertIdea(idea) {
  const list = listIdeas();
  const idx = list.findIndex((item) => item.id === idea.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...idea };
  else list.unshift(idea);
  saveIdeas(list);
  return idx >= 0 ? list[idx] : idea;
}

export function deleteIdea(id) {
  const list = listIdeas();
  const next = list.filter((idea) => idea.id !== id);
  if (next.length === list.length) return false;
  saveIdeas(next);
  return true;
}

// ---------- 模拟审稿 ----------
export function listReviews() {
  return loadFile(REVIEWS_FILE, []);
}

export function getReview(id) {
  return listReviews().find((review) => review.id === id) || null;
}

export function saveReviews(list) {
  saveFile(REVIEWS_FILE, Array.isArray(list) ? list : []);
  return list;
}

export function upsertReview(review) {
  const list = listReviews();
  const idx = list.findIndex((item) => item.id === review.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...review };
  else list.unshift(review);
  saveReviews(list);
  return idx >= 0 ? list[idx] : review;
}

export function deleteReview(id) {
  const list = listReviews();
  const next = list.filter((review) => review.id !== id);
  if (next.length === list.length) return false;
  saveReviews(next);
  return true;
}

// ---------- Markdown 笔记 ----------
export function listMarkdownNotes() {
  return loadFile(MARKDOWN_NOTES_FILE, []);
}

export function getMarkdownNote(id) {
  return listMarkdownNotes().find((note) => note.id === id) || null;
}

export function saveMarkdownNotes(list) {
  saveFile(MARKDOWN_NOTES_FILE, Array.isArray(list) ? list : []);
  return list;
}

export function upsertMarkdownNote(note) {
  const list = listMarkdownNotes();
  const idx = list.findIndex((item) => item.id === note.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...note };
  else list.unshift(note);
  saveMarkdownNotes(list);
  return idx >= 0 ? list[idx] : note;
}

export function deleteMarkdownNote(id) {
  const list = listMarkdownNotes();
  const next = list.filter((note) => note.id !== id);
  if (next.length === list.length) return false;
  saveMarkdownNotes(next);
  return true;
}

// ---------- 自定义日历事件 / 历法显示设置 / 订阅日历 ----------
export function getCalendar() {
  const value = loadFile(CALENDAR_FILE, { events: [], subscriptions: [], preferences: { lunar: true, solarTerms: true, festivals: true } });
  return {
    events: Array.isArray(value?.events) ? value.events : [],
    subscriptions: Array.isArray(value?.subscriptions) ? value.subscriptions : [],
    preferences: { lunar: true, solarTerms: true, festivals: true, ...(value?.preferences || {}) },
  };
}

export function saveCalendar(value) {
  const next = {
    events: Array.isArray(value?.events) ? value.events : [],
    subscriptions: Array.isArray(value?.subscriptions) ? value.subscriptions : [],
    preferences: { lunar: true, solarTerms: true, festivals: true, ...(value?.preferences || {}) },
  };
  saveFile(CALENDAR_FILE, next);
  return next;
}

// ---------- UTD 顶刊追踪 ----------
// 与其它个人数据一起存入当前数据目录，支持备份、迁移和离线查看已同步内容。
export function getTopJournals() {
  return loadFile(TOP_JOURNALS_FILE, {
    version: 2,
    selectedJournalIds: [],
    articles: [],
    checkins: {},
    deliveries: {},
    sync: {},
    favorites: {},
    deletedHistoryArticleIds: {},
    preferences: { fillWithRecentUnseen: true },
  });
}

export function saveTopJournals(value) {
  saveFile(TOP_JOURNALS_FILE, value && typeof value === 'object' ? value : getTopJournals());
  return value;
}

// ---------- SI 征稿追踪 ----------
// v2：数据由「公众号文章」驱动——sources 是文章源配置，articles 是抓到的文章队列，
// issues 是从文章里抽取出的专刊卡片。字段规范化由 src/specialIssues.js 的
// createSpecialIssueState() 负责，这里只提供首次运行的默认值并落盘。
export function getSpecialIssues() {
  return loadFile(SPECIAL_ISSUES_FILE, {
    version: 2,
    sources: [],
    articles: [],
    issues: [],
    ranks: {},
    translations: {},
    sync: {},
    dismissedIds: [],
    favoriteIds: [],
    preferences: {
      autoSync: true, syncHour: 9, backfillDays: 90, includeExpired: false,
      showRuleExtracted: true, autoRank: true, autoTranslate: false, sort: 'deadline',
    },
    lastSyncAt: '',
    lastAttemptAt: '',
  });
}

export function saveSpecialIssues(value) {
  saveFile(SPECIAL_ISSUES_FILE, value && typeof value === 'object' ? value : getSpecialIssues());
  return value;
}

// ---------- 顶刊 AI 分析记录 ----------
export function listTopJournalAnalyses() { return loadFile(TOP_JOURNAL_ANALYSES_FILE, []); }
export function getTopJournalAnalysis(id) { return listTopJournalAnalyses().find((item) => item.id === id) || null; }
export function upsertTopJournalAnalysis(record) {
  const list = listTopJournalAnalyses(); const index = list.findIndex((item) => item.id === record.id);
  if (index >= 0) list[index] = { ...list[index], ...record }; else list.unshift(record);
  saveFile(TOP_JOURNAL_ANALYSES_FILE, list.slice(0, 200)); return index >= 0 ? list[index] : record;
}
export function deleteTopJournalAnalysis(id) {
  const list = listTopJournalAnalyses(); const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) return false; saveFile(TOP_JOURNAL_ANALYSES_FILE, next); return true;
}

// ---------- 方向分析（v2.8.0） ----------
// 一次「检索 → 选文献 → 让模型找空白」的全过程存成一个 session：
// topics 是检索条件，papers 是候选文献（含摘要，供二次分析用），
// analyses 是历次分析报告。整个文件跟着数据目录一起备份 / 迁移。
export function getDirectionState() {
  return loadFile(DIRECTION_FILE, {
    version: 1,
    sessions: [],
    activeSessionId: '',
    preferences: { model: '', abstractChars: 1100, maxPapers: 30, language: 'zh' },
  });
}

export function saveDirectionState(value) {
  saveFile(DIRECTION_FILE, value && typeof value === 'object' ? value : getDirectionState());
  return value;
}

// ---------- 阅读器笔记（按文献 id，一份笔记两种视图：Markdown / 思维导图） ----------
// 结构：[{ litId, md, mindmap, updatedAt, createdAt }]
// md 存 Markdown 原文；mindmap 存 simple-mind-map 的 getData() 结果（{data,children}）。
// 两者是「同一份笔记的两种视图」，各自独立保存，切换视图不会互相覆盖。
export function listPaperNotes() {
  return loadFile(PAPER_NOTES_FILE, []);
}

export function getPaperNote(litId) {
  const key = String(litId || '').trim();
  if (!key) return null;
  return listPaperNotes().find((item) => item.litId === key) || null;
}

export function savePaperNote(record) {
  const key = String(record?.litId || '').trim();
  if (!key) throw new Error('缺少文献标识');
  const list = listPaperNotes();
  const index = list.findIndex((item) => item.litId === key);
  const now = new Date().toISOString();
  if (index >= 0) {
    const prev = list[index];
    list[index] = {
      ...prev,
      ...record,
      litId: key,
      createdAt: prev.createdAt || now,
      updatedAt: now,
    };
  } else {
    list.unshift({ ...record, litId: key, createdAt: now, updatedAt: now });
  }
  saveFile(PAPER_NOTES_FILE, list);
  return list.find((item) => item.litId === key);
}

export function deletePaperNote(litId) {
  const key = String(litId || '').trim();
  const list = listPaperNotes();
  const next = list.filter((item) => item.litId !== key);
  if (next.length === list.length) return false;
  saveFile(PAPER_NOTES_FILE, next);
  return true;
}

// ---------- 阅读器 AI 对话记录（按文献 id 持久化，退出应用不丢） ----------
// 结构：[{ litId, messages:[{role,content,images}], updatedAt, createdAt }]
export function listPaperChats() {
  return loadFile(PAPER_CHATS_FILE, []);
}

export function getPaperChat(litId) {
  const key = String(litId || '').trim();
  if (!key) return null;
  return listPaperChats().find((item) => item.litId === key) || null;
}

export function savePaperChat(litId, messages) {
  const key = String(litId || '').trim();
  if (!key) throw new Error('缺少文献标识');
  const list = listPaperChats();
  const index = list.findIndex((item) => item.litId === key);
  const now = new Date().toISOString();
  const payload = Array.isArray(messages) ? messages : [];
  if (index >= 0) {
    list[index] = { ...list[index], litId: key, messages: payload, updatedAt: now };
  } else {
    list.unshift({ litId: key, messages: payload, createdAt: now, updatedAt: now });
  }
  saveFile(PAPER_CHATS_FILE, list);
  return list.find((item) => item.litId === key);
}

export function deletePaperChat(litId) {
  const key = String(litId || '').trim();
  const list = listPaperChats();
  const next = list.filter((item) => item.litId !== key);
  if (next.length === list.length) return false;
  saveFile(PAPER_CHATS_FILE, next);
  return true;
}

// ---------- AI 助手多会话 ----------
let CONVERSATIONS_FILE = path.join(DATA_DIR, 'conversations.json');

export function listConversations() {
  let list = loadFile(CONVERSATIONS_FILE, null);
  if (list === null) {
    // 迁移：旧版 chat.json（扁平消息数组）转为单个历史会话
    const legacy = loadFile(CHAT_FILE, null);
    list = [];
    if (Array.isArray(legacy) && legacy.length) {
      list.push({
        id: newId(),
        title: '历史对话',
        summary: '',
        messages: legacy,
        createdAt: legacy[0]?.ts || new Date().toISOString(),
        updatedAt: legacy[legacy.length - 1]?.ts || new Date().toISOString(),
      });
    }
    saveFile(CONVERSATIONS_FILE, list);
  }
  if (!Array.isArray(list)) list = [];
  return list;
}

export function saveConversations(list) {
  saveFile(CONVERSATIONS_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 论文管理（小论文 / 大论文） ----------
export function listPapers() {
  return loadFile(PAPERS_FILE, []);
}

export function savePapers(list) {
  saveFile(PAPERS_FILE, Array.isArray(list) ? list : []);
  return list;
}

// ---------- 邮箱账户 ----------
// 结构：{ accounts: [ { id, label, email, password, provider, imapHost, imapPort, imapSecure,
//                     smtpHost, smtpPort, smtpSecure, allowSelfSigned, createdAt, lastSyncAt } ] }
export function listMailAccounts() {
  const db = loadFile(MAIL_FILE, { accounts: [] });
  return Array.isArray(db?.accounts) ? db.accounts : [];
}

export function saveMailAccounts(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  saveFile(MAIL_FILE, { accounts: list });
  return list;
}

export function getMailAccount(id) {
  return listMailAccounts().find((a) => a.id === id) || null;
}

export function upsertMailAccount(acc) {
  const list = listMailAccounts();
  const idx = list.findIndex((a) => a.id === acc.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...acc };
  else list.push(acc);
  saveMailAccounts(list);
  return acc;
}

export function deleteMailAccount(id) {
  const list = listMailAccounts();
  const next = list.filter((a) => a.id !== id);
  saveMailAccounts(next);
  return next.length !== list.length;
}
