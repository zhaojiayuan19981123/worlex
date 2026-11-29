// paper-note-mind-edit.test.mjs —— 笔记模式思维导图「能加节点、不能改文字」的回归护栏
//
// 反馈：在阅读器的笔记模式里，思维导图只能新增节点，双击 / F2 改不了已有文字。
//
// 两个根因（都在真实 Chromium 里复现确认）：
//   1) 库默认把文本编辑框 appendChild 到 document.body。阅读器在 public/interface.js 里
//      是一个「模态层」，打开时会把 .pdf-reader 之外的兄弟节点统一标成 inert ——
//      编辑框于是成了 inert 元素：双击能弹出来，但 focus() 无效、敲键盘全无反应。
//      → 必须用 customInnerElsAppendTo 把编辑框挂进导图容器。
//   2) 库的快捷键默认只在「事件目标 === document.body」或它自己的编辑框里响应。
//      阅读器把焦点收进 .pdf-reader，事件目标既不是 body 也不在库的 editNodeClassList，
//      于是 Tab / Enter / F2 / Delete 全部被静默丢弃。
//      → 用 customCheckEnableShortcut 放行「事件发生在导图容器内」，同时不抢输入框。
//
// 另外：编辑结束时库只把编辑框 display:none，焦点掉回 body，interface.js 的守卫会把它
// 拽到阅读器返回按钮上，再按一次 Enter 就把阅读器关了 —— 由 focusout 里收回焦点解决。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const interfaceJs = fs.readFileSync(new URL('../public/interface.js', import.meta.url), 'utf8');

const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));

test('阅读器确实是 inert 模态层（这条前提变了，下面的修法就要重看）', () => {
  assert.match(interfaceJs, /root: '\.pdf-reader'/, 'interface.js 把 .pdf-reader 当作对话框层');
  assert.match(interfaceJs, /function syncInert/, '它用 inert 隔离层外元素');
  assert.match(interfaceJs, /element\.inert = true/);
});

test('思维导图的编辑框挂进导图容器，而不是 document.body', () => {
  const opt = slice('new lib.default({', 'pn.mmReady = true');
  assert.match(opt, /customInnerElsAppendTo:\s*host/, '要用 customInnerElsAppendTo 指定挂载点，否则编辑框在阅读器外 → 被 inert');
  assert.doesNotMatch(opt, /customInnerElsAppendTo:\s*document\.body/);
});

test('快捷键放行规则：容器内放行，输入控件不抢', () => {
  const opt = slice('new lib.default({', 'pn.mmReady = true');
  assert.match(opt, /customCheckEnableShortcut/, '要自定义启用条件，否则 F2 / Tab / Enter 全被默认判否');
  const fn = opt.slice(opt.indexOf('customCheckEnableShortcut'), opt.indexOf('rainbowLinesConfig'));
  assert.match(fn, /host\.contains\(target\)/, '导图容器内的事件要放行');
  assert.match(fn, /input, textarea, select, \[contenteditable="true"\]/, '输入框 / 编辑区不能被抢键');
  assert.match(fn, /smm-richtext-node-edit-wrap/, '库自己的编辑框要放行');
});

test('导图容器可聚焦，并在画布上按下鼠标时接管焦点', () => {
  const fn = slice('function ensurePnMindFocusable(host)', 'function renderPnMind()');
  assert.match(fn, /setAttribute\('tabindex', '-1'\)/, '普通 div 不加 tabindex 根本接不住焦点');
  assert.match(fn, /pointerdown/);
  assert.match(fn, /host\.focus\(\{ preventScroll: true \}\)/);
  // 编辑结束后的焦点回收：否则 interface.js 会把它拽到阅读器返回按钮上
  assert.match(fn, /focusout/);
  assert.match(fn, /queueMicrotask/, '要早于 interface.js 的 requestAnimationFrame');
  assert.match(app, /ensurePnMindFocusable\(host\)/, 'renderPnMind 里要调用');
});

test('容器隐藏时不再调 resize（库会抛「宽高不能为0」）', () => {
  assert.match(app, /function resizePnMindIfVisible\(\)/);
  assert.match(app, /if \(!pn\.mm \|\| !host\?\.clientWidth \|\| !host\?\.clientHeight\) return;/);
  // 只剩 waitPnMindHost 里那一次：它在前面已经判过 clientWidth / clientHeight
  const rawResize = app.match(/pn\.mm\?\.resize\?\.\(\)/g) || [];
  assert.equal(rawResize.length, 1, '除 waitPnMindHost（已判尺寸）外，不要再裸调 resize');
  const waitFn = app.slice(app.indexOf('function waitPnMindHost'), app.indexOf('function pnMindActiveNode'));
  assert.match(waitFn, /host\.clientWidth && host\.clientHeight/);
  assert.equal((app.match(/resizePnMindIfVisible\(\)/g) || []).length >= 4, true, '定义 1 处 + 至少 3 处调用');
});

test('导图容器与工具栏仍然是原来那套 DOM（编辑器顶部按钮不变）', () => {
  assert.match(html, /id="pnMindHost"/);
  assert.match(html, /id="pnMindAddChild"/);
  assert.match(html, /id="pnMindAddSib"/);
  assert.match(html, /id="pnMindDelete"/);
  assert.match(css, /\.pn-mind-host\s*\{[^}]*overflow:\s*hidden/);
});
