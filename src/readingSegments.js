/**
 * 对照精读的「断句 / 回分」工具。
 *
 * 版面分析会把一句话在栏底或页尾切断（"…view the demonstration together," +
 * "or demonstrators might invite…"），翻译引擎若分别收到这两截，译文自然是两段
 * 前言不搭后语。正确做法是：先把被截断的片段拼成完整句子（连字符自动接合）
 * 一次送翻译，再按各片段的原文长度比例把译文分回原处。
 *
 * 这里只做纯文本处理，不依赖 DOM / 网络，方便单测覆盖。
 */

// ==================== 谁和谁是「同一段话的两截」 ====================
//
// 这一段判据与前端 public/compare-utils.js 的 isSplitPair 是**同一套规则**：
// 「整篇翻译」（后端批量）和「点段按需翻译」（前端单段）必须给出同样的分组，
// 否则同一篇论文会有两套译文。改一边务必同步另一边。

/** 句末（含引号 / 括号收尾）：出现就不该再接下一块 */
const SENT_END = /[.!?。！？；;]["'”’）)\]]?\s*$/;
/** 行尾断词连字符：`con-` 这类，接合时要把它去掉 */
const HYPHEN_END = /[A-Za-z][-‐]$/;
/** 可以「话没说完」的结尾：字、逗号、冒号、左括号、连字符 */
const SOFT_END = /[A-Za-z\u3000-\u9fff,，、:：(（\-‐]$/;
/** 下一块的起首若是这些词，说明它另起了一个板块，不是续段 */
const BLOCK_STARTER = /^(?:abstract|key\s?words?|introduction|conclusions?|references|acknowledg|appendix|figure|fig\.|table|doi|https?:|www\.|©)/i;
const CJK_CHAR = /[\u3000-\u9fff\uff00-\uffef]/;
/** 不参与「跨栏续段」的块类型 */
const NO_CONTINUE_KIND = new Set([
  'title', 'heading', 'caption', 'reference', 'footnote', 'figure', 'table', 'formula', 'furniture',
]);

/**
 * 两块文字是不是「同一段话被分栏 / 换页切断」。
 *
 * 只看文字，不看位置（位置交给 isColumnBreak）：
 *   · 上一块话没说完（结尾不是句末标点，且落在字 / 逗号 / 连字符上）
 *   · 下一块以小写字母或中文起头（大写 / 数字起头 = 另起一段或新板块）
 *   · 下一块不能是 Abstract / Keywords / References 这类板块起首
 */
export function isSplitPair(a, b) {
  const ta = String(a?.text ?? '').trim();
  const tb = String(b?.text ?? '').trim();
  if (ta.length < 24 || tb.length < 8) return false;
  if (SENT_END.test(ta) && !HYPHEN_END.test(ta)) return false;
  if (!HYPHEN_END.test(ta) && !SOFT_END.test(ta)) return false;
  if (!CJK_CHAR.test(tb[0]) && !/^[a-z]/.test(tb[0])) return false;
  if (BLOCK_STARTER.test(tb)) return false;
  return true;
}

/**
 * 位置上看，这两块之间是不是真的隔着一道栏缝 / 页缝。
 *
 * 同栏相邻的两块本来就该是两段（段内是同一块），所以**能看出同栏就不合** —— 这是
 * 「宁可少合，不要错合」的底线。跨页允许，但只允许「下一页」。
 * 拿不到坐标时（视觉识别的段落只有文字）只能信文字规则，返回 true：
 * 扫描件的摘要同样会横跨两栏，这条链路不能因为「没有坐标」就完全失效。
 */
export function isColumnBreak(a, b) {
  const pa = Number(a?.page) || 0;
  const pb = Number(b?.page) || 0;
  if (pa && pb && pb !== pa) return pb === pa + 1;
  const ca = a?.col;
  const cb = b?.col;
  if (Number.isInteger(ca) && Number.isInteger(cb) && ca >= 0 && cb >= 0) return ca !== cb;
  const ax = Number(a?.x);
  const aw = Number(a?.width);
  const bx = Number(b?.x);
  if (!Number.isFinite(ax) || !Number.isFinite(aw) || !Number.isFinite(bx) || aw <= 0) return true;
  // 下一块从上一块右边起排 → 换了一栏（同栏续行不会整体右移 0.6 个块宽）
  return bx >= ax + aw * 0.6;
}

/** 按顺序把块分成「同一段话」的组；单块也成组（长度 1）。 */
export function splitGroups(blocks, { maxParts = 4 } = {}) {
  const stream = createGroupStream({ maxParts });
  const groups = stream.push(blocks);
  groups.push(...stream.flush());
  return groups;
}

/**
 * 逐块喂入、成组吐出。跨页续段需要「等下一块的第一个字」才能决定合不合，
 * 所以尾巴那一组会压着不发 —— 调用方在页末 / 全文末调 flush()。
 */
export function createGroupStream({ maxParts = 4 } = {}) {
  let tail = [];
  const emit = (out) => { if (tail.length) { out.push(tail); tail = []; } };
  return {
    push(list) {
      const out = [];
      for (const b of Array.isArray(list) ? list : []) {
        if (!b || b.translatable === false || NO_CONTINUE_KIND.has(b.kind)) { emit(out); continue; }
        const prev = tail[tail.length - 1];
        if (prev && tail.length < maxParts && isSplitPair(prev, b) && isColumnBreak(prev, b)) {
          tail.push(b);
          continue;
        }
        emit(out);
        tail = [b];
      }
      return out;
    },
    flush() {
      const out = [];
      emit(out);
      return out;
    },
  };
}

/**
 * 把「整段翻译」的结果按权重分回各个成员块，直接写进 results（Map<id, 译文>）。
 *
 * 为什么写回同一个 Map 而不是逐块回填：下游「按块 id 取译文」的代码一行都不用改，
 * 渲染 / 对照 / 导出全都无感。翻译失败的单元整组跳过 —— 宁可这几块显示原文，
 * 也不要把半截译文塞进版面上。
 *
 * @returns {number} 实际回分的单元数
 */
export function distributeUnitTranslations(units, results) {
  let done = 0;
  for (const unit of Array.isArray(units) ? units : []) {
    const members = Array.isArray(unit?.members) ? unit.members : [];
    if (members.length < 2) continue;
    const full = results?.get?.(unit.id);
    if (!full) continue;
    const pieces = splitTranslation(full, unit.weights);
    members.forEach((id, i) => results.set(id, pieces[i] || ''));
    done += 1;
  }
  return done;
}

/** 把一组块拼成完整句子，并给出每块的回分权重（复用 joinSplitSentence）。 */
export function joinGroup(blocks) {
  return joinSplitSentence((Array.isArray(blocks) ? blocks : [])
    .map((b) => ({ text: b?.text, page: b?.page, col: b?.col })));
}

/** 把被分栏 / 换页截断的片段拼成完整句子，并返回每截的回分权重。 */
export function joinSplitSentence(parts) {
  const list = (Array.isArray(parts) ? parts : [])
    .map((p) => ({ text: String(p?.text ?? ''), page: p?.page ?? 0, col: p?.col ?? -1 }))
    .filter((p) => p.text.trim());
  if (!list.length) return { text: '', parts: [], weights: [] };

  let joined = '';
  for (const p of list) {
    if (!joined) { joined = p.text.trim(); continue; }
    const tail = joined.slice(-24);
    const head = p.text.trimStart();
    // 英文断词连字符：`con-` + `stantly` → `constantly`（U+2010 也是连字符）
    if (/[A-Za-z][-‐]$/.test(tail) && /^[a-z]/.test(head)) {
      joined = joined.slice(0, -1) + head;
    } else if (/[\u3000-\u9fff\uff00-\uffef]$/.test(tail) || /^[\u3000-\u9fff\uff00-\uffef,.;:!?）)\]】》」』]/.test(head)) {
      // 中文或行首标点：直接接，不补空格
      joined += head;
    } else {
      joined += ' ' + head;
    }
  }

  // 权重按「接合前」各片段的字符数算，连字符少的那 1 个字符忽略不计
  const chars = list.map((p) => p.text.trim().replace(/\s+/g, ' ').length);
  const total = chars.reduce((a, b) => a + b, 0) || 1;
  const out = list.map((p, i) => ({
    page: p.page,
    col: p.col,
    chars: chars[i],
    ratio: Math.round((chars[i] / total) * 10000) / 10000,
  }));
  return { text: joined, parts: out, weights: out.map((p) => p.ratio) };
}

/** 把 token 序列按累计长度切成 n 段，切点尽量落在词边界 / 标点后。 */
function tokensOf(text) {
  const hasCjk = /[\u3000-\u9fff]/.test(text);
  if (hasCjk) {
    // 中文按字切，但把连续的 ASCII 单词当作一个 token，避免把英文术语劈开
    return String(text).match(/[\u3000-\u9fff\uff00-\uffef]|[A-Za-z0-9]+|[^\s]/g) || [];
  }
  return String(text).match(/\S+\s*|\s+/g) || [];
}

/**
 * 按权重把整段译文分回 n 处。
 * 中文按字符比例、英文按词边界切；切点优先落在句读后面，绝不切破一个单词。
 * 返回长度恒等于 weights.length 的数组，空权重段也返回空串而不是 undefined。
 */
export function splitTranslation(text, weights) {
  const w = (Array.isArray(weights) ? weights : []).map((x) => Math.max(0, Number(x) || 0));
  const src = String(text ?? '');
  if (!w.length) return [];
  if (w.length === 1) return [src];
  const sum = w.reduce((a, b) => a + b, 0);
  if (!sum) return w.map(() => '');
  const norm = w.map((x) => x / sum);
  const tokens = tokensOf(src);
  if (!tokens.length) return w.map(() => '');

  const lengths = tokens.map((t) => t.length);
  const out = [];
  let at = 0;
  for (let i = 0; i < norm.length; i++) {
    if (i === norm.length - 1) { out.push(tokens.slice(at).join('').trim()); break; }
    if (norm[i] <= 0) { out.push(''); continue; }   // 零权重段不吞掉译文

    // 当前段应分到「剩余译文 × 本段权重 / 剩余权重」个字符
    const restWeight = norm.slice(i).reduce((a, b) => a + b, 0) || 1;
    const restChars = lengths.slice(at).reduce((a, b) => a + b, 0);
    const target = restChars * (norm[i] / restWeight);
    let used = 0;
    let end = at;
    while (end < tokens.length && used < target) { used += lengths[end]; end++; }
    // 切点若落在句子中间，尽量退到最近的句读后
    if (end < tokens.length) {
      for (let k = end - 1; k > at && end - k <= 6; k--) {
        if (/[.!?。！？；;]$/.test(tokens[k].trim())) { end = k + 1; break; }
      }
    }
    out.push(tokens.slice(at, Math.max(end, at + (i < norm.length - 1 ? 1 : 0))).join('').trim());
    at = end;
    if (at >= tokens.length) { out.push(...w.slice(i + 1).map(() => '')); break; }
  }
  while (out.length < w.length) out.push('');
  return out;
}

/** 中英文混排的句子切分：用于「逐句配对」的显示，不用于发请求。 */
export function splitSentences(text) {
  const src = String(text ?? '').trim();
  if (!src) return [];
  const chunks = src.split(/(?<=[.!?。！？；;])\s+|(?<=[。！？])\s*/).filter((s) => s.trim());
  return chunks.length ? chunks.map((s) => s.trim()) : [src];
}

/**
 * 逐句配对：原文句与译文句按顺序一一对应。
 * 译文句数少于原文时，按字符比例把译文句分配到最近的原文句；多出来的原文句
 * 拿到空串，前端照常显示原文（不会因为免费引擎少翻一句就整段错位）。
 */
export function pairSentences(source, translation) {
  const src = splitSentences(source);
  const tr = splitSentences(translation);
  if (!src.length) return [];
  if (tr.length === src.length) return src.map((s, i) => ({ source: s, translation: tr[i] }));
  if (!tr.length) return src.map((s) => ({ source: s, translation: '' }));
  const weights = src.map((s) => s.length || 1);
  const spread = splitTranslation(tr.join(' '), weights);
  return src.map((s, i) => ({ source: s, translation: spread[i] || '' }));
}
