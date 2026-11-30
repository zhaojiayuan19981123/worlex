// split-paragraph.test.mjs —— 「一句话被版面切成两段」的回归护栏
//
// 用户反馈：Springer 首页的 Abstract 横跨左右两栏，版面识别给出的是两个块
// （左栏末行 "…through cost re-"、右栏首行 "duction and revenue…"），整篇翻译按块
// 分别送引擎，于是两个半句各自变成一段读不通的译文，连 "reduction" 都被劈开了。
//
// 修法：翻译前把「同一段话的两截」合成一个翻译单元（整段送引擎，连字符接合），
// 拿到译文再按原文长度比例分回各个块 —— 版面、块 id、坐标一个都不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isSplitPair, isColumnBreak, splitGroups, joinGroup, createGroupStream, splitTranslation,
  distributeUnitTranslations,
} from '../src/readingSegments.js';
import { buildMarkdownFromManifest } from '../src/layoutTranslate.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// 真实版面：左栏整段摘要（末行断在 "cost re-"）+ 右栏续写的下半句
const ABSTRACT_HEAD = {
  id: 'p1-b3', page: 1, kind: 'body', x: 0.07, width: 0.40,
  text: 'Providing high quality service to all users is a difficult and inefficient strategy for e-commerce'
    + ' providers, especially when Web servers experience overload conditions that cause increased response'
    + ' time and request rejections, leading to user frustration and reduced revenue. Experimental results show'
    + ' that the proposed model improves total profits through cost re-',
};
const ABSTRACT_TAIL = {
  id: 'p1-b4', page: 1, kind: 'body', x: 0.53, width: 0.40,
  text: 'duction and revenue enhancement simultaneously and encourages customers to purchase from the Website'
    + ' through service quality adaptation.',
};

test('跨栏续段：左栏末行没说完 + 右栏小写起头 → 认定是同一段话', () => {
  assert.equal(isSplitPair(ABSTRACT_HEAD, ABSTRACT_TAIL), true);
  assert.equal(isColumnBreak(ABSTRACT_HEAD, ABSTRACT_TAIL), true);
  const groups = splitGroups([ABSTRACT_HEAD, ABSTRACT_TAIL]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((b) => b.id), ['p1-b3', 'p1-b4']);
});

test('拼成整句时把断词连字符接回去：cost re- + duction → cost reduction', () => {
  const joined = joinGroup([ABSTRACT_HEAD, ABSTRACT_TAIL]);
  assert.match(joined.text, /through cost reduction and revenue enhancement/);
  assert.doesNotMatch(joined.text, /re-\s*duction/);
  // 权重按原文长度：左栏占绝大多数，右栏只有结尾那句
  assert.equal(joined.weights.length, 2);
  assert.ok(Math.abs(joined.weights.reduce((a, b) => a + b, 0) - 1) < 0.001);
  assert.ok(joined.weights[0] > 0.7 && joined.weights[1] < 0.3);
});

test('话已说完 / 大写起头 / 同栏相邻 的块都不合并', () => {
  // 上一块以句号收尾 → 两段，不合并
  assert.equal(isSplitPair({ ...ABSTRACT_HEAD, text: 'This paper ends here.' }, ABSTRACT_TAIL), false);
  // 下一块大写起头（Keywords / Introduction / Figure …）→ 另起板块
  assert.equal(isSplitPair(ABSTRACT_HEAD, { ...ABSTRACT_TAIL, text: 'Keywords e-commerce · service quality' }), false);
  // 同栏相邻：即使文字上像续写，位置不对也不合（段内本来就该在一块里）
  const sameCol = { ...ABSTRACT_TAIL, x: 0.07, id: 'p1-b9' };
  assert.equal(isColumnBreak(ABSTRACT_HEAD, sameCol), false);
  assert.equal(splitGroups([ABSTRACT_HEAD, sameCol]).length, 2);
});

test('跨页续段能接上，但不能跨两页以上乱接', () => {
  const head = { ...ABSTRACT_HEAD, page: 3 };
  assert.equal(isColumnBreak(head, { ...ABSTRACT_TAIL, page: 4 }), true);
  assert.equal(isColumnBreak(head, { ...ABSTRACT_TAIL, page: 5 }), false);
});

test('视觉识别没有坐标时，靠文字规则仍然能合（扫描件摘要也会跨栏）', () => {
  const head = { id: 'v1:3', page: 1, kind: 'body', text: ABSTRACT_HEAD.text };
  const tail = { id: 'v1:4', page: 1, kind: 'body', text: ABSTRACT_TAIL.text };
  assert.equal(isSplitPair(head, tail), true);
  assert.equal(isColumnBreak(head, tail), true);
  assert.equal(splitGroups([head, tail]).length, 1);
});

test('逐块流式分组：尾巴那一组要等下一块才能定，最后 flush 收尾', () => {
  const stream = createGroupStream();
  // 第一块单独喂进来时还不能发（它可能是半句，要等下一块）
  assert.equal(stream.push([ABSTRACT_HEAD]).length, 0);
  // 第二块是它的下半截 → 两块合成一组，此时上一组（半句）仍然压着
  assert.equal(stream.push([ABSTRACT_TAIL]).length, 0);
  // 第三块是 Keywords（大写起头）：前一组合法收尾，可以投递了
  const out = stream.push([{ id: 'p1-b5', page: 1, kind: 'body', x: 0.53, width: 0.40, text: 'Keywords e-commerce' }]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].map((b) => b.id), ['p1-b3', 'p1-b4']);
  const tail = stream.flush();
  assert.equal(tail.length, 1);
  assert.deepEqual(tail[0].map((b) => b.id), ['p1-b5']);
});

test('整段译文按原文比例分回两处：中文按字切、不丢字', () => {
  const joined = joinGroup([ABSTRACT_HEAD, ABSTRACT_TAIL]);
  const full = '为所有用户提供高质量服务对电商平台而言既困难又不经济，尤其当 Web 服务器过载时会延长响应时间并拒绝请求，'
    + '进而降低收入。实验结果表明，该模型通过降低成本并提升收入，同时借助服务质量自适应鼓励顾客下单。';
  const pieces = splitTranslation(full, joined.weights);
  assert.equal(pieces.length, 2);
  assert.ok(pieces[0].length > pieces[1].length, '上半截应当分到更多字');
  // 回分会在切点处吃掉一个空白（英文词边界所致），字不能少
  assert.equal((pieces[0] + pieces[1]).replace(/\s+/g, ''), full.replace(/\s+/g, ''));
  assert.ok(pieces[0].startsWith('为所有用户'));
});

test('回分写回同一个 map：成员块各拿一截，失败单元整组不动', () => {
  const results = new Map([['p1-b3', '这是整段译文的上半截，讲的是背景与问题。下半截讲结果是成本降低与收入提升。']]);
  const units = [
    { id: 'p1-b3', members: ['p1-b3', 'p1-b4'], weights: [0.6, 0.4] },
    { id: 'p9-b1', members: ['p9-b1', 'p9-b2'], weights: [0.5, 0.5] },   // 翻译失败：map 里没有
  ];
  const done = distributeUnitTranslations(units, results);
  assert.equal(done, 1);
  assert.ok(results.get('p1-b3').length > 0 && results.get('p1-b4').length > 0);
  // 合起来不能丢内容（切点吃掉的空白不算）
  assert.equal((results.get('p1-b3') + results.get('p1-b4')).replace(/\s+/g, '').length,
    '这是整段译文的上半截，讲的是背景与问题。下半截讲结果是成本降低与收入提升。'.length);
  assert.equal(results.has('p9-b1'), false, '失败单元不该塞半截译文');
});

test('翻译管线的接线：整篇翻译走同一套分组，而不是按块各发一次', () => {
  const js = read('src/pdfTranslate/index.js');
  assert.match(js, /import \{[^}]*createGroupStream[^}]*\} from '\.\.\/readingSegments\.js'/);
  assert.match(js, /const unitStream = createGroupStream\(\)/);
  // 两个投递点（视觉逐页 / 文本层整篇）都必须经过 feedBlocks，不能直接 feedTranslate 原始块
  assert.match(js, /for \(const page of \(layout\?\.pages \|\| \[\]\)\) feedBlocks\(page\.blocks, page\)/);
  assert.match(js, /for \(const page of missingLayoutPages\) feedBlocks\(page\.blocks, page\)/);
  // 尾巴组要在收尾时 flush，否则最后一段永远发不出去
  assert.match(js, /unitStream\.flush\(\)/);
  // 文本层的块是「同高从左到右」排的，双栏会左右交错，分组前要按栏序重排
  assert.match(js, /list\.sort\(\(a, b\) => \(Number\(a\?\.column\) - Number\(b\?\.column\)\)/);
  // 译文回分：整段译文按 unit.weights 切开再写回同一个 map
  assert.match(js, /distributeUnitTranslations\(units, map\)/);
});

test('Markdown 译文里续段接回同一段，不另起一段', () => {
  const pages = [{
    index: 1,
    blocks: [
      { kind: 'title', text: 'An adaptive e-commerce model' },
      { kind: 'body', text: '自动摘要上半截。', unitTail: false },
      { kind: 'body', text: '下半截接着写完。', unitTail: true },
      { kind: 'body', text: '这是下一段。', unitTail: false },
    ],
  }];
  const { markdown } = buildMarkdownFromManifest(pages);
  assert.match(markdown, /自动摘要上半截。 下半截接着写完。/);
  assert.doesNotMatch(markdown, /上半截。\n\n下半截/);
  assert.match(markdown, /这是下一段。/);
});

test('前端与后端用同一套判据（点段按需翻译不能给出另一种分组）', () => {
  const cu = read('public/compare-utils.js');
  for (const key of ['isColumnBreak', 'BLOCK_STARTER', 'NO_CONTINUE']) {
    assert.ok(cu.includes(key), `compare-utils.js 缺少 ${key}，两边判据会漂移`);
  }
  assert.match(cu, /bx >= ax \+ aw \* 0\.6/, '同栏不合的几何判据要一致');
});
