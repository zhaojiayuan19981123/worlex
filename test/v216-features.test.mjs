// 文献用固定黑点表示；布局、点击区域与相关性保留原有语义。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const norm = (s) => s.replace(/\r\n/g, '\n');
const read = (p) => norm(readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8'));

test('图谱节点：可见圆点固定，布局与点击范围保持原行为', () => {
  const g = read('knowledge-graph.js');
  assert.match(g, /nodes\.forEach\(\(n\) => \{ n\.r = 4\.6 \+ 8\.4 \* \(n\.deg \/ maxDeg\); \}\);/);
  assert.match(g, /const PAPER_DOT_RADIUS = 3;/);
  assert.match(g, /class: 'kg-disc', r: PAPER_DOT_RADIUS/);
  assert.match(g, /class: 'kg-hit', r: \(n\.r \+ 7\)\.toFixed\(1\)/);
  // 旧的「按度数排名算浓淡」必须已经拆掉，否则颜色会和半径抢同一个含义
  assert.doesNotMatch(g, /n\.shade/);
  assert.doesNotMatch(g, /rankOf\(/);
});

test('图谱节点：平涂，没有任何高光 / 渐变', () => {
  const g = read('knowledge-graph.js');
  const css = read('knowledge-graph.css');
  assert.doesNotMatch(g, /kgGloss/);
  assert.doesNotMatch(g, /radialGradient/);
  assert.doesNotMatch(css, /kg-gloss/);
  assert.doesNotMatch(css, /url\(#kgGloss\)/);
  assert.match(css, /--kg-paper-fill: #101010/);
  assert.match(css, /\.kg-disc \{\n  fill: var\(--kg-paper-fill\);\n  stroke: var\(--kg-paper-outline\);/);
});

test('图谱节点：只有选中时按相关度上深浅，越深越相关', () => {
  const g = read('knowledge-graph.js');
  const css = read('knowledge-graph.css');
  // 相关度 = 两篇之间所有边权重之和（同关键词 + 同方法 + 同对象 可以叠加）
  assert.match(g, /strength\.set\(other\.id, \(strength\.get\(other\.id\) \|\| 0\) \+ e\.w\);/);
  // 按档位铺开到 52%~100%，同分并列同色
  assert.match(g, /const t = lastLevel > 0 \? levels\.indexOf\(s\) \/ lastLevel : 0\.75;/);
  assert.match(g, /Math\.round\(52 \+ 48 \* t\) \+ '%'/);
  assert.match(g, /if \(on\) x\.g\.style\.setProperty\('--kg-fill', fill\);/);
  // 取消选中要把深浅清掉，否则下次点开还带着上一轮的颜色
  assert.match(g, /x\.g\.style\.removeProperty\('--kg-fill'\);/);
  // 选择后只用描边表示相关性，不改变黑色圆心。
  assert.match(css, /\.kg-node\.is-near[^\n]+\.kg-disc \{\n  stroke: color-mix[^\n]+--kg-fill/);
});

test('图谱配色：三套主题各有一份马卡龙色板', () => {
  const css = read('knowledge-graph.css');
  assert.match(css, /\[data-theme="dark"\] \{[^}]+--kg-c0:/);
  const sepia = css.split('[data-theme="sepia"]');
  assert.equal(sepia.length, 2, '应有一块护眼主题');
  for (let i = 0; i < 8; i += 1) {
    const re = new RegExp(`--kg-c${i}: #[0-9a-f]{6};`);
    const hits = css.match(new RegExp(re.source, 'g')) || [];
    assert.equal(hits.length, 3, `--kg-c${i} 应在浅色 / 深色 / 护眼各声明一次`);
  }
  // 主题簇的底色也跟着各自的色相走，不再是统一灰
  assert.match(css, /\.kg-hull \{\n  fill: color-mix\(in srgb, var\(--kg-hue, var\(--ink-3\)\) 9%, transparent\);/);
  assert.match(css, /\.kg-root \.t7 \{ --kg-hue: var\(--kg-c7\); \}/);
});

test('图谱界面：图例说明每个黑点是一篇文献', () => {
  const g = read('knowledge-graph.js');
  assert.match(g, /el\('span', 'kg-legend-text', '每个黑点代表一篇文献'\)/);
  assert.match(g, /每个小黑点代表一篇文献，色块区分主题/);
  // 主题色卡：把「哪个主题是哪种糖色」摆到统计行
  assert.match(g, /const dot = el\('span', `kg-swatch t\$\{c\.color\}`\);/);
});
