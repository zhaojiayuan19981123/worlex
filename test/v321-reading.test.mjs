// v321-reading.test.mjs —— v3.2.1：两种排版都同步缩放 + 文本重排可高亮
//
// 这些逻辑全在 app.js 的闭包与真实 DOM 里，单元测试只钉住契约，
// 像素与交互由 .debug/e2e-batch.mjs 在浏览器里验证。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const app = read('public/app.js');
const css = read('public/style.css');

const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to));

test('译文缩放：两种排版都能缩，且是整版缩放而不是改字号', () => {
  const state = slice('const cmp = {', 'function cmpEl(id)');
  assert.match(state, /flowZoom: 1,/, '文本重排要有自己的缩放状态');
  assert.match(state, /zoomPane: 'pdf'/, '要有「当前缩放作用于哪一栏」的状态');
  const zoom = slice('function zoomTransBy(step)', 'function zoomActiveBy(delta)');
  assert.match(zoom, /if \(cmp\.style === 'page'\)/, '版面还原继续走 CmpPages.setZoom');
  assert.match(zoom, /window\.CmpPages\?\.setZoom\?\.\(z \* step\)/, '版面还原按倍数乘');
  assert.match(zoom, /setFlowZoom/, '文本重排走自己的整版缩放');
  assert.doesNotMatch(zoom, /applyCmpFlowFontScale/, '缩放不该退化成改字号');
  const apply = slice('function applyCmpFlowZoom()', 'function flowWrap()');
  assert.match(apply, /wrap\.style\.transform = `scale\(/, '文本重排必须整版等比缩放（布局与元素尺寸一起变）');
  assert.doesNotMatch(apply, /style\.zoom =|font-size|fontSize/, '不能退回 CSS zoom 或改字号');
  assert.match(apply, /marginRight/, 'transform 不参与布局，要手动用外边距把滚动区域撑开');
  assert.doesNotMatch(apply, /style\.paddingRight/, '不能用 padding 补偿：border-box 下会把内容压窄、重新折行');
});

test('文本重排：字号偏好与整版缩放分开落地', () => {
  const fsFn = slice('function applyCmpFlowFontScale(k)', 'function applyCmpFlowZoom()');
  assert.doesNotMatch(fsFn, /cmp\.flowZoom|fs \* zoom/, '字号只写字号，不能再乘缩放倍数');
  assert.match(fsFn, /setProperty\('--ctp-fs'/, '仍然写回原来的 CSS 变量');
  assert.match(css, /\.cmp-block-text \{ font-size: calc\(13\.5px \* var\(--ctp-fs, 1\)\);/, '流式正文仍按变量定字号');
  assert.match(css, /\.cmp-flow\.cmp-flow-html \{ padding: 0/, '滚动容器不能自带内边距，否则缩放只放大内容不放大留白');
  assert.match(css, /\.cmp-flow-zoom \{ width: 100%; padding:/, '内边距跟着包裹层一起缩放；宽度必须固定 100% 才不会被缩放补偿压窄');
});

test('文本重排选区能产出 blockId + tr，走同一条标注链路', () => {
  assert.match(app, /function cmpFlowSelection\(sel\)/, '缺少文本重排选区入口');
  const fn = slice('function cmpFlowSelection(sel)', 'function captureSelection()');
  assert.match(fn, /box\.contains\(sel\.anchorNode\)/, '只处理文本重排容器里的选区');
  assert.match(fn, /holder !== endEl\?\.closest\?\.\('\.cmp-block'\)/, '跨块选区不能硬凑成一条标注');
  assert.match(fn, /pre\.setEnd\(range\.startContainer, range\.startOffset\)/, '起点要用 Range 精确计算');
  assert.match(fn, /kind: 'trans'/, '与版面译文共用同一类型');
  assert.match(fn, /blockId: id/, '没有块 id 就无法与原文互推');
  assert.match(fn, /tr: \{ from, to \}/, '没有字符区间就无法画标记');
  assert.match(fn, /rects: cmpTransRects/, '原文侧矩形同样按块内比例反推');
  const capture = slice('function captureSelection()', 'function findPageWrap(node)');
  assert.match(capture, /const fs = cmpFlowSelection\(sel\);[\s\S]{0,80}if \(fs\) return fs;/, '捕获选区时先认文本重排');
});

test('文本重排上的标注画法与原文同步', () => {
  const fn = slice('function applyCmpFlowMarks(anns)', 'function cmpBlockAtRect(page, rect)');
  assert.match(fn, /mark\.ctp-hl, span\.ctp-ul, span\.ctp-cm-range/, '重画前先清干净旧标记');
  assert.match(fn, /window\.CmpPages\?\.markRange/, '两套排版共用同一个区间包裹器');
  assert.match(fn, /ctp-cm-inline/, '批注在流式段落里也有可点小标');
});
