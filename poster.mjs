// 手机长图：1080 宽的竖向「瀑布流」海报，专为手机屏阅读/分享排版。
//
//   node poster.mjs               出 out/mobile-poster.png
//   node poster.mjs --theme jubeat 按主题重绘 → out/mobile-poster-jubeat.png
//   node poster.mjs --all-themes  14 套主题各出一遍
//   node poster.mjs --svg-only    只出 SVG
//   node poster.mjs --out <目录>   换输出目录
//   node poster.mjs --data <快照>  换一份快照
//
// 与 chart.mjs 的分工：chart.mjs 是横版「看板」（适合电脑上看全貌），
// 这张是竖版「一屏一屏往下滑」——字号按手机调过，信息按重要性从上往下排。
// 有判定延迟数据时，会多出一段「每日平均判定延迟」和最近几天的逐日数字。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DIFF_NAME, LV_BANDS, loadMeta, buildSnapshotModel } from './lib/model.mjs';
import { shoot } from './lib/render.mjs';
import { FONT_STACK_ATTR, svgFontStyle, fontSummary, hasJapaneseKana } from './lib/fonts.mjs';
import { loadPlayer } from './lib/player.mjs';
import { themeList, themePaint } from './lib/report-themes.mjs';
import { loadThumbs } from './lib/covers.mjs';
import {
  GRID_CELL, GRID_COLS, GRID_GAP,
  bandStats, cellLayout, groupByBand, hasScore, mergeCatalog, rateText,
} from './lib/level-grid.mjs';

const HERE = import.meta.dirname;
const STATE_DIR = process.env.YYJ_STATE_DIR || path.join(HERE, 'data');
const DATA = path.join(STATE_DIR, 'records.json');
const OUT_DIR = path.join(HERE, 'out');

// ---------- 版式 ----------
const W = 1080;
const PAD = 64;

// ---------- 定数一览（10 级谱面网格） ----------
// 一行 8 格、格子 96 见方、间距 8：8×96 + 7×8 = 824，在 952 的内容宽里居中。
// 左右各留 (952-824)/2 = 64，所以网格左边是 128，不会顶到边。
const GRID_W = GRID_COLS * GRID_CELL + (GRID_COLS - 1) * GRID_GAP;
const GRID_X = PAD + Math.round((W - PAD * 2 - GRID_W) / 2);
const BAND_HEAD_H = 32;   // 段头（18px 粗体 + 右侧小字）占的高度
const BAND_GAP = 22;      // 段与段之间的留白
const DIFF_ABBR = { 1: 'BSC', 2: 'ADV', 3: 'EXT' };

// 不带 --theme 时用这套浅色：数值与改造前逐字一致（README 里的长图不会变）。
// 带 --theme 时由 lib/report-themes.mjs 的 themePaint(id) 给出同名字段（见 applyPens）。
const LIGHT_PENS = {
  ink: '#15223c', ink2: '#40506b', ink3: '#5c6d86',
  rule: '#d8e2f0', grid: '#e8eef8', paper: '#ffffff', bg: '#edf2fa',
  accent: '#2855d9', rust: '#a65317', green: '#007963',
  // 封面：深藏青底 + 近白字（主题化后依然强制深色，见 themePaint 里的 hero*）
  heroStart: '#101d38', heroEnd: '#233e77', heroInk: '#ffffff',
  heroSub: '#b7c8ea', heroSub2: '#cbd9f3', heroRule: '#627aa8', heroPos: '#a0f5dd', heroPool: '#b7c8ff',
  avatarBg: '#2b4a86', avatarRing: '#8fa8d6',
  trendA: '#adc4ff', trendB: '#edf3ff',
};

// 画笔是模块级 let：渲染函数在调用时才读，换主题只要 applyPens() 再 render() 一遍。
let INK, INK2, INK3, RULE, GRID, PAPER, BG, BLUE, RUST, GREEN, NAVY, DIFF_COLOR;
let HERO_END, HERO_INK, HERO_SUB, HERO_SUB2, HERO_RULE, HERO_POS, HERO_POOL;
let AVATAR_BG, AVATAR_RING, TREND_A, TREND_B;

function applyPens(p) {
  INK = p.ink; INK2 = p.ink2; INK3 = p.ink3;
  RULE = p.rule; GRID = p.grid; PAPER = p.paper; BG = p.bg;
  BLUE = p.accent; RUST = p.rust; GREEN = p.green;
  NAVY = p.heroStart; HERO_END = p.heroEnd;
  HERO_INK = p.heroInk; HERO_SUB = p.heroSub; HERO_SUB2 = p.heroSub2;
  HERO_RULE = p.heroRule; HERO_POS = p.heroPos; HERO_POOL = p.heroPool;
  AVATAR_BG = p.avatarBg; AVATAR_RING = p.avatarRing;
  TREND_A = p.trendA; TREND_B = p.trendB;
  DIFF_COLOR = { 1: GREEN, 2: RUST, 3: BLUE };
}
// 与 chart.mjs 同一套：内嵌 "YYJ Sans"，缺字体时回落系统字体（见 lib/fonts.mjs）。
const SANS = FONT_STACK_ATTR;

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const f2 = (v) => (Math.round(v * 100) / 100).toFixed(2);
const f0 = (v) => String(Math.round(v));

function textW(s, size) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c >= 0x2e80) w += 1.0;
    else if (/[0-9]/.test(ch)) w += 0.56;
    else if (/[A-Z]/.test(ch)) w += 0.64;
    else w += 0.52;
  }
  return w * size;
}

const T = (x, y, s, o = {}) => {
  const a = ['x="' + x.toFixed(1) + '"', 'y="' + y.toFixed(1) + '"'];
  if (hasJapaneseKana(s)) a.push('xml:lang="ja"');
  if (o.size) a.push('font-size="' + o.size + '"');
  if (o.weight) a.push('font-weight="' + o.weight + '"');
  if (o.fill) a.push('fill="' + o.fill + '"');
  if (o.anchor) a.push('text-anchor="' + o.anchor + '"');
  if (o.ls) a.push('letter-spacing="' + o.ls + '"');
  if (o.family) a.push('font-family="' + o.family + '"');
  if (o.opacity != null) a.push('fill-opacity="' + o.opacity + '"');
  if (o.halo) a.push('stroke="' + PAPER + '" stroke-width="' + o.halo + '" paint-order="stroke"');
  return '<text ' + a.join(' ') + '>' + esc(s) + '</text>';
};
const LINE = (x1, y1, x2, y2, o = {}) => '<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '"'
  + ' stroke="' + (o.stroke || RULE) + '" stroke-width="' + (o.w || 1) + '"'
  + (o.dash ? ' stroke-dasharray="' + o.dash + '"' : '')
  + (o.opacity != null ? ' stroke-opacity="' + o.opacity + '"' : '') + '/>';
const RECT = (x, y, w, h, o = {}) => '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(0, w).toFixed(1) + '" height="' + Math.max(0, h).toFixed(1) + '"'
  + (o.rx != null ? ' rx="' + o.rx + '"' : '')
  + ' fill="' + (o.fill || 'none') + '"'
  + (o.opacity != null ? ' fill-opacity="' + o.opacity + '"' : '')
  + (o.stroke ? ' stroke="' + o.stroke + '" stroke-width="' + (o.sw || 1) + '"' : '') + '/>';
const CIRCLE = (x, y, r, o = {}) => '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + r + '" fill="' + (o.fill || BLUE) + '"'
  + (o.opacity != null ? ' fill-opacity="' + o.opacity + '"' : '')
  + (o.stroke ? ' stroke="' + o.stroke + '" stroke-width="' + (o.sw || 2) + '"' : '') + '/>';
const PATH = (d, o = {}) => '<path d="' + d + '" fill="' + (o.fill || 'none') + '"'
  + (o.opacity != null ? ' fill-opacity="' + o.opacity + '"' : '')
  + (o.stroke ? ' stroke="' + o.stroke + '" stroke-width="' + (o.sw || 2) + '" stroke-linejoin="round" stroke-linecap="round"' : '')
  + (o.dash ? ' stroke-dasharray="' + o.dash + '"' : '') + '/>';

// 按可用宽度截断（中文按 1em 估宽），超出补省略号
function clip(str, maxW, size) {
  const text = String(str || '');
  if (textW(text, size) <= maxW) return text;
  let out = '';
  for (const ch of text) {
    if (textW(out + ch + '…', size) > maxW) break;
    out += ch;
  }
  return out + '…';
}

function sectionTitle(parts, y, text, note) {
  parts.push(T(PAD, y, text, { size: 26, weight: 700, fill: INK }));
  if (note) parts.push(T(W - PAD, y, note, { size: 19, fill: INK3, anchor: 'end' }));
}

// ---------- 定数一览：一格一张谱面 ----------
// 一格 96×96：曲绘铺满 + 底部深色半透明条上的达成率大字 + 左上角难度角标。
// 未游玩 / 0 分的格子整体降饱和（opacity .55）+ 虚线边框，数值写「—」。
// 深色条用 NAVY/HERO_INK（每套主题的英雄区都是「深底浅字」），所以压在任意曲绘上都读得清；
// 难度角标的底色/字色沿用 report.css 的搭配（难度色底 + 主题纸色字）。
function gridCell(parts, c, x, y, thumb) {
  const scored = hasScore(c);
  parts.push('<g class="' + (scored ? 'gc' : 'gc gc-none') + '" transform="translate('
    + x.toFixed(1) + ',' + y.toFixed(1) + ')"' + (scored ? '' : ' opacity=".55"') + '>');
  // 曲绘 + 底条一起过共享的圆角 clipPath（坐标在 <g> 的局部坐标系里），四角才是圆的
  parts.push('<g clip-path="url(#grid-cover)">');
  if (thumb) {
    parts.push('<image x="0" y="0" width="' + GRID_CELL + '" height="' + GRID_CELL
      + '" preserveAspectRatio="xMidYMid slice" href="' + thumb + '"'
      + (scored ? '' : ' filter="url(#grid-mute)"') + '/>');
  } else {
    // 没有曲绘（老数据 / 新曲还没下封面）：曲名首字方块，绝不出现空白格
    parts.push(RECT(0, 0, GRID_CELL, GRID_CELL, { fill: GRID }));
    const initial = Array.from(String(c.title || '♪'))[0] || '♪';
    parts.push(T(GRID_CELL / 2, 58, initial, { size: 32, weight: 700, fill: INK3, anchor: 'middle' }));
  }
  // 达成率底条：深色 + 近白字。未游玩的格子整组降到 .55，底条就压满不透明，
  // 否则「—」会被降饱和冲成浅灰、看不清。
  parts.push(RECT(0, GRID_CELL - 30, GRID_CELL, 30, { fill: NAVY, opacity: scored ? 0.74 : 1 }));
  parts.push('</g>');
  const big = rateText(c);
  if (big === '—') {
    parts.push(T(GRID_CELL / 2, GRID_CELL - 9, '—',
      { size: 22, weight: 700, fill: HERO_INK, anchor: 'middle' }));
  } else {
    // 22px 粗体数字 + 小一号的百分号：同一条 <text> 里用 tspan，text-anchor 才数得准，
    // 不必靠字宽估算去凑居中（估宽偏一点就看着歪）。
    parts.push('<text x="' + (GRID_CELL / 2) + '" y="' + (GRID_CELL - 9) + '" text-anchor="middle"'
      + ' font-size="22" font-weight="700" fill="' + HERO_INK + '">' + esc(big)
      + '<tspan font-size="12" fill-opacity=".85">%</tspan></text>');
  }
  parts.push(RECT(5, 5, 32, 17, { fill: DIFF_COLOR[c.d] || INK3, rx: 4, opacity: 0.95 }));
  parts.push(T(21, 17.5, DIFF_ABBR[c.d] || '?',
    { size: 12, weight: 700, fill: PAPER, anchor: 'middle', ls: 0.3 }));
  if (!scored) {
    parts.push('<rect x="0.5" y="0.5" width="' + (GRID_CELL - 1) + '" height="' + (GRID_CELL - 1)
      + '" rx="10" fill="none" stroke="' + INK3 + '" stroke-width="1.2" stroke-dasharray="6 4"/>');
  }
  parts.push('</g>');
}

// 每段：一行标题（定数 · 张数 ………… 平均 xx.x%（有效 n/ m））+ 网格。返回画完后的 y。
function renderLevelGrid(parts, yTop, groups, thumbs) {
  let y = yTop;
  for (const g of groups) {
    parts.push(T(GRID_X, y + 16, g.band, { size: 18, weight: 700, fill: INK }));
    parts.push(T(GRID_X + textW(g.band, 18) + 12, y + 16, g.n + ' 张', { size: 15, fill: INK3 }));
    const avg = g.avg == null ? '—' : f1(g.avg) + '%';
    parts.push(T(GRID_X + GRID_W, y + 16, '平均 ' + avg + '（有效 ' + g.valid + ' / ' + g.n + '）',
      { size: 15, fill: INK3, anchor: 'end' }));
    const lay = cellLayout(g.charts.length);
    const rowsY = y + BAND_HEAD_H;
    g.charts.forEach((c, i) => {
      const p = lay.cells[i];
      const thumb = (thumbs && thumbs.get && thumbs.get(c.sid)) || '';
      gridCell(parts, c, GRID_X + p.x, rowsY + p.y, thumb);
    });
    y = rowsY + lay.height + BAND_GAP;
  }
  return groups.length ? y - BAND_GAP + 12 : yTop;
}

// ---------- 各段 ----------
export function renderPoster(model, paint = LIGHT_PENS) {
  applyPens(paint);
  const parts = [];
  const daily = model.dayModel.daily;
  const last = daily[daily.length - 1];
  const first = daily[0];
  const meta = model.meta || {};
  const peak = model.chartTable.filter((c) => c.valid).sort((a, b) => b.bestRating - a.bestRating)[0];
  const hasDelay = model.delay.n > 0;
  let y = 0;

  // 封面与两个榜池
  parts.push(RECT(28, 28, W - 56, 422, { fill: 'url(#cover)', rx: 32 }));
  const player = model.player || {};
  parts.push(CIRCLE(94, 96, 34, { fill: AVATAR_BG, stroke: AVATAR_RING, sw: 1.5 }));
  if (player.avatar) {
    parts.push('<image x="60" y="62" width="68" height="68" preserveAspectRatio="xMidYMid slice"'
      + ' href="' + player.avatar + '" clip-path="url(#cover-avatar)"/>');
    parts.push('<circle cx="94" cy="96" r="34" fill="none" stroke="' + AVATAR_RING + '" stroke-width="1.5"/>');
  } else {
    parts.push(T(94, 106, player.initials || '街', { size: 26, weight: 700, fill: HERO_INK, anchor: 'middle' }));
  }
  parts.push(T(PAD + 82, 78, '音游街 / 音乐魔方', { size: 17, fill: HERO_SUB }));
  parts.push(T(PAD + 82, 110, player.name || '音游街玩家', { size: 24, weight: 700, fill: HERO_INK }));
  parts.push(T(PAD, 160, 'jubility 游玩报告', { size: 53, weight: 700, fill: HERO_INK }));
  parts.push(T(PAD, 207, first.date + ' — ' + last.date, { size: 23, fill: HERO_SUB2 }));
  parts.push(T(PAD, 275, '当前 best60', { size: 21, fill: HERO_SUB2 }));
  parts.push(T(PAD - 2, 369, f1(last.total), { size: 102, weight: 700, fill: HERO_INK }));
  const change = last.total - first.total;
  parts.push(T(PAD, 409, '较首日 ' + (change >= 0 ? '+' : '') + f1(change), { size: 24, fill: HERO_POS }));
  const rx = W - PAD;
  [
    ['COMMON', last.commonTotal, model.best60Common.length],
    ['PICK UP', last.pickTotal, model.best60Pick.length],
  ].forEach(([label, total, count], index) => {
    const py = 285 + index * 61;
    parts.push(T(rx - 350, py, label, { size: 20, weight: 700, fill: index ? HERO_POS : HERO_POOL }));
    parts.push(T(rx - 124, py, count + ' / 30', { size: 19, fill: HERO_SUB2, anchor: 'end' }));
    parts.push(T(rx, py, f1(total), { size: 27, weight: 700, fill: HERO_INK, anchor: 'end' }));
    parts.push(LINE(rx - 350, py + 15, rx, py + 15, { stroke: HERO_RULE }));
  });

  y = 508;
  // 曲线
  sectionTitle(parts, y, 'best60 曲线', '');
  const cx0 = PAD + 75, cx1 = W - PAD, cy0 = y + 30, cy1 = y + 250;
  const totals = daily.map((d) => d.total);
  const lo = Math.min(...totals) - 40, hi = Math.max(...totals) + 40;
  const n = daily.length;
  const xAt = (i) => cx0 + (n === 1 ? 0.5 : i / (n - 1)) * (cx1 - cx0);
  const yAt = (v) => cy1 - ((v - lo) / (hi - lo)) * (cy1 - cy0);
  const rawStep = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((m) => m >= rawStep);
  for (let v = Math.ceil(Math.max(0, lo) / step) * step; v <= hi; v += step) {
    parts.push(LINE(cx0, yAt(v), cx1, yAt(v), { stroke: GRID }));
    parts.push(T(cx0 - 6, yAt(v) + 6, String(v), { size: 16, fill: INK3, anchor: 'end' }));
  }
  // 面积（很淡）+ 线
  if (n > 1) parts.push(PATH('M' + cx0 + ' ' + cy1 + ' ' + daily.map((d, i) => 'L' + xAt(i).toFixed(1) + ' ' + yAt(d.total).toFixed(1)).join(' ')
    + ' L' + cx1 + ' ' + cy1 + ' Z', { fill: 'url(#trend-fill)' }));
  parts.push(PATH(daily.map((d, i) => (i ? 'L' : 'M') + xAt(i).toFixed(1) + ' ' + yAt(d.total).toFixed(1)).join(' '), { stroke: BLUE, sw: 5 }));
  parts.push(CIRCLE(xAt(n - 1), yAt(totals[n - 1]), 6, { fill: BLUE, stroke: PAPER, sw: 2 }));

  parts.push(T(cx0, cy1 + 30, first.date, { size: 17, fill: INK3 }));
  if (n > 1) parts.push(T(cx1, cy1 + 30, last.date, { size: 17, fill: INK3, anchor: 'end' }));

  // KPI 2×3
  y = cy1 + 76;
  const kpis = [
    ['游玩次数', f0(meta.records || 0), '次'],
    ['游玩日', f0(daily.length), '天'],
    ['最高谱面', peak ? f1(peak.bestRating) : '—', ''],
    ['best60 平均达成率', f2(last.avgRate), '%'],
    ['上机次数', f0(model.habits.sessions), '次'],
    hasDelay ? ['平均判定延迟', f1(model.delay.avg), 'ms'] : ['最长一次', f0(model.habits.maxSessionSongs), '首'],
  ];
  const cw = (W - PAD * 2) / 2;
  kpis.forEach((k, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const bx = PAD + col * cw, by = y + row * 132;
    parts.push(RECT(bx, by, cw - 17, 111, { fill: BG, rx: 14 }));
    parts.push(T(bx + 18, by + 32, k[0], { size: 20, fill: INK3 }));
    parts.push(T(bx + 18, by + 87, k[1], { size: 52, weight: 700, fill: INK }));
    if (k[2]) parts.push(T(bx + textW(k[1], 52) + 29, by + 87, k[2], { size: 22, fill: INK3 }));
  });
  y += 132 * Math.ceil(kpis.length / 2);
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // 每日活跃
  y += 44;
  sectionTitle(parts, y, '每日游玩量', '峰值 ' + Math.max(...daily.map((d) => d.plays)) + ' 局');
  const bx0 = PAD + 40, bx1 = W - PAD, by0 = y + 26, by1 = y + 176;
  const maxPlays = Math.max(...daily.map((d) => d.plays));
  const bw = (bx1 - bx0) / n;
  daily.forEach((d, i) => {
    const h = (d.plays / maxPlays) * (by1 - by0);
    parts.push(RECT(bx0 + i * bw + bw * 0.15, by1 - h, bw * 0.7, h, { fill: d.plays === maxPlays ? RUST : BLUE, opacity: d.plays === maxPlays ? 0.9 : 0.32 }));
  });
  parts.push(T(bx0 - 8, by0 + 14, String(maxPlays), { size: 16, fill: INK3, anchor: 'end' }));
  parts.push(LINE(bx0, by1, bx1, by1, { stroke: RULE }));
  parts.push(T(bx0, by1 + 24, first.date.slice(5), { size: 16, fill: INK3 }));
  parts.push(T(bx1, by1 + 24, last.date.slice(5), { size: 16, fill: INK3, anchor: 'end' }));
  y = by1 + 56;
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // best60 Top 10
  y += 44;
  sectionTitle(parts, y, 'best60 前十', '单曲值');
  const top = model.best60.slice(0, 10);
  const maxRating = Math.max(1, ...top.map((c) => c.rating));
  if (!top.length) parts.push(T(PAD, y + 48, '当前快照还没有有效成绩', { size: 23, fill: INK3 }));
  top.forEach((c, i) => {
    const ry = y + 44 + i * 62;
    if (i % 2 === 0) parts.push(RECT(PAD - 8, ry - 34, W - PAD * 2 + 16, 52, { fill: BG, rx: 9 }));
    parts.push(T(PAD, ry, String(i + 1).padStart(2, '0'), { size: 19, fill: BLUE, weight: 700 }));
    parts.push(T(PAD + 40, ry, clip(c.title, 360, 26), { size: 26, fill: INK }));
    parts.push(T(PAD + 430, ry, DIFF_NAME[c.d], { size: 16, fill: DIFF_COLOR[c.d] }));
    parts.push(T(PAD + 540, ry, 'Lv.' + c.lv, { size: 17, fill: INK3 }));
    parts.push(T(W - PAD, ry, f2(c.rate) + '%', { size: 17, fill: INK3, anchor: 'end' }));
    parts.push(T(W - PAD - 96, ry, f1(c.rating), { size: 24, weight: 700, fill: INK, anchor: 'end' }));
    parts.push(RECT(PAD, ry + 14, (c.rating / maxRating) * (W - PAD * 2), 3, { fill: DIFF_COLOR[c.d], opacity: 0.55 }));
  });
  y += 44 + Math.max(1, top.length) * 62 + 10;
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // 结构
  y += 44;
  sectionTitle(parts, y, 'jubility 构成', '按单曲值合计');
  const bar = (bx, by, bw2, frac, color) => RECT(bx, by, Math.max(2, bw2 * frac), 10, { fill: color, opacity: 0.8 });
  const group = (title, list, by) => {
    parts.push(T(PAD, by, title, { size: 20, fill: INK3 }));
    const max = Math.max(...list.map((x) => x.sum));
    list.forEach((x, i) => {
      const ry = by + 30 + i * 44;
      parts.push(T(PAD, ry, String(x.label), { size: 19, fill: INK2 }));
      parts.push(bar(PAD + 150, ry - 12, W - PAD * 2 - 380, x.sum / max, BLUE));
      parts.push(T(W - PAD, ry, f1(x.sum) + ' · ' + x.n + ' 张', { size: 18, fill: INK2, anchor: 'end' }));
    });
    return by + 30 + list.length * 44;
  };
  let gy = y + 26;
  gy = group('难度', model.breakdowns.diff, gy);
  gy = group('定数段', model.breakdowns.lvBand, gy + 10);
  y = gy + 6;
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // 定数一览：10 级谱面一格一张（曲绘 + 达成率），按定数从高到低分段。
  // 放在「jubility 构成」之后、「判定延迟」之前：构成是几行小结，看完正好用这张总表对细节；
  // 网格很高（约 2800px），放在延迟曲线和「最近刷新」这些短段之前，滑到底时不至于被长图切断。
  y += 44;
  const grid = model.grid || [];
  const gridStats = model.gridStats || { n: 0, valid: 0, avg: null };
  sectionTitle(parts, y, '定数一览', grid.length
    ? '10 级 ' + gridStats.n + ' 张 · 平均 ' + (gridStats.avg == null ? '—' : f1(gridStats.avg) + '%')
      + '（有效 ' + gridStats.valid + '）'
    : '');
  if (!grid.length) {
    parts.push(T(PAD, y + 48, '这份快照里没有 10 级谱面', { size: 22, fill: INK3 }));
    y += 44 + 46;
  } else {
    y = renderLevelGrid(parts, y + 40, grid, model.gridThumbs);
  }
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // 判定延迟（有数据才画）：三条难度线，负值＝抢拍
  if (hasDelay) {
    y += 44;
    sectionTitle(parts, y, '每日判定延迟', '负=抢拍');
    const days = daily.filter((d) => d.delayN > 0);
    const series = [1, 2, 3].map((d) => days.map((day) => (day.delayByDiff && day.delayByDiff[d] ? day.delayByDiff[d].avg : null)));
    const all = series.flat().filter((v) => v != null).sort((a, b) => a - b);
    const qp = (q) => all[Math.min(all.length - 1, Math.max(0, Math.round((all.length - 1) * q)))];
    const lo = Math.min(-8, Math.floor(qp(0.05) / 5) * 5 - 2);
    const hi = Math.max(5, Math.ceil(qp(0.97) / 5) * 5 + 2);
    const dx0 = PAD + 44, dx1 = W - PAD - 8, dy0 = y + 34, dy1 = y + 200;
    const dx = (i) => dx0 + (i / Math.max(1, days.length - 1)) * (dx1 - dx0);
    const dy = (v) => dy1 - ((v - lo) / (hi - lo)) * (dy1 - dy0);

    // 0 线 + 中性带
    parts.push(RECT(dx0, dy(3), dx1 - dx0, dy(-3) - dy(3), { fill: GREEN, opacity: 0.07 }));
    parts.push(LINE(dx0, dy(0), dx1, dy(0), { stroke: INK3, w: 1.2, opacity: 0.7 }));
    parts.push(T(dx0 - 8, dy(0) + 6, '0', { size: 15, fill: INK3, anchor: 'end' }));
    parts.push(T(dx0 - 8, dy(hi) + 6, '+' + hi, { size: 15, fill: INK3, anchor: 'end' }));
    parts.push(T(dx0 - 8, dy(lo) + 6, String(lo), { size: 15, fill: INK3, anchor: 'end' }));

    const ends = [];
    [1, 2, 3].forEach((d) => {
      const pts = series[d - 1];
      let seg = [];
      const flush = () => {
        if (seg.length > 1) parts.push(PATH(seg.map((p2, i) => (i ? 'L' : 'M') + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1)).join(' '), { stroke: DIFF_COLOR[d], sw: 2.6 }));
        seg = [];
      };
      pts.forEach((v, i) => {
        if (v == null) { flush(); return; }
        const px = dx(i), py = Math.min(dy1, Math.max(dy0, dy(v)));
        seg.push([px, py]);
        if (v < lo || v > hi) {
          // 越界的极端单日：贴边小三角 + 数值
          const up = v > hi;
          const ty = up ? dy0 + 10 : dy1 - 10;
          parts.push(PATH('M' + (px - 5) + ' ' + (ty + (up ? 10 : -10)) + ' L' + (px + 5) + ' ' + (ty + (up ? 10 : -10)) + ' L' + px + ' ' + ty + ' Z',
            { fill: DIFF_COLOR[d], opacity: 0.9 }));
          parts.push(T(px, up ? ty - 4 : ty + 18, f1(v), { size: 13, fill: DIFF_COLOR[d], anchor: 'middle', halo: 3 }));
        } else {
          parts.push(CIRCLE(px, py, 3.6, { fill: DIFF_COLOR[d] }));
        }
      });
      flush();
      for (let i = pts.length - 1; i >= 0; i--) {
        if (pts[i] == null) continue;
        ends.push({ y: Math.min(dy1, Math.max(dy0, dy(pts[i]))), text: ['', 'BSC', 'ADV', 'EXT'][d], color: DIFF_COLOR[d] });
        break;
      }
    });
    // 末端标签排开（长图右侧空间够，标在轴上）
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 18) ends[i].y = ends[i - 1].y + 18;
    ends.forEach((e) => parts.push(T(dx1 + 4, e.y + 5, e.text, { size: 14, weight: 700, fill: e.color, anchor: 'start' })));

    // 首末日期
    parts.push(T(dx0, dy1 + 26, days[0].date.slice(5), { size: 15, fill: INK3 }));
    parts.push(T(dx1, dy1 + 26, days[days.length - 1].date.slice(5), { size: 15, fill: INK3, anchor: 'end' }));
    parts.push(T(PAD, dy0 - 8, 'BASIC ' + f1(model.delay.byDiff[1] ? model.delay.byDiff[1].avg : 0)
      + '　ADVANCED ' + f1(model.delay.byDiff[2] ? model.delay.byDiff[2].avg : 0)
      + '　EXTREME ' + f1(model.delay.byDiff[3] ? model.delay.byDiff[3].avg : 0) + ' ms', { size: 16, fill: INK2 }));

    // 最近 6 个有数据的游玩日：按难度逐日列数字（手机上一眼核对）
    const recent = days.slice(-6);
    const colW = (W - PAD * 2) / 2;
    // 列头（BSC/ADV/EXT）放在逐日数字上方
    parts.push(T(PAD + 92, dy1 + 46, 'BSC', { size: 13, fill: INK3 }));
    parts.push(T(PAD + 168, dy1 + 46, 'ADV', { size: 13, fill: INK3 }));
    parts.push(T(PAD + 258, dy1 + 46, 'EXT', { size: 13, fill: INK3 }));
    recent.forEach((d, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const ry = dy1 + 74 + row * 34;
      const bx = PAD + col * (colW + 20);
      parts.push(T(bx, ry, d.date.slice(5), { size: 16, fill: INK3 }));
      const cellText = (x) => (x ? (x.avg >= 0 ? '+' : '') + f1(x.avg) : '—');
      parts.push(T(bx + 92, ry, cellText(d.delayByDiff && d.delayByDiff[1]), { size: 15, fill: DIFF_COLOR[1] }));
      parts.push(T(bx + 168, ry, cellText(d.delayByDiff && d.delayByDiff[2]), { size: 15, fill: DIFF_COLOR[2] }));
      parts.push(T(bx + 258, ry, cellText(d.delayByDiff && d.delayByDiff[3]), { size: 15, fill: DIFF_COLOR[3] }));
    });
    const legendY = dy1 + 74 + Math.ceil(recent.length / 2) * 34;
    y = legendY + 6;
    parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));
  }

  // 最近的刷新
  y += 44;
  sectionTitle(parts, y, '最近刷新的个人最佳', '');
  const pbs = [...model.dayModel.best.values()].sort((a, b) => b.t - a.t).slice(0, 5);
  pbs.forEach((r, i) => {
    const ry = y + 44 + i * 44;
    parts.push(T(PAD, ry, r.date.slice(5), { size: 18, fill: INK3 }));
    parts.push(T(PAD + 90, ry, r.title.slice(0, 16), { size: 21, fill: INK }));
    parts.push(T(W - PAD, ry, f1(r.rating), { size: 21, weight: 700, fill: INK, anchor: 'end' }));
    parts.push(T(W - PAD - 80, ry, f2(r.rate) + '%', { size: 17, fill: INK3, anchor: 'end' }));
  });
  if (!pbs.length) parts.push(T(PAD, y + 44, '当前快照还没有个人最佳', { size: 22, fill: INK3 }));
  y += 44 + Math.max(1, pbs.length) * 44 + 10;
  parts.push(LINE(PAD, y, W - PAD, y, { stroke: RULE }));

  // 页脚
  y += 52;
  parts.push(T(PAD, y, '数据源：音游街游玩记录快照 ' + String(meta.fetchedAt || '').slice(0, 10)
    + ' · 生成 ' + new Date().toLocaleString('zh-CN', { hour12: false })
    + ' · 最后游玩 ' + last.date, { size: 16, fill: INK3 }));
  parts.push(T(PAD, y + 26, '单曲 jubility 取服务端 rating · COMMON / PICK UP 各取 30 张历史最佳 · E '
    + model.ePlays + ' 局另计', { size: 16, fill: INK3 }));
  const H = Math.round(y + 62);

  const drawing = parts.join('\n');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" xml:lang="zh-CN" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H
    + '" font-family="' + SANS + '">' + svgFontStyle(drawing)
    + '<defs><linearGradient id="cover"><stop stop-color="' + NAVY + '"/><stop offset="1" stop-color="' + HERO_END + '"/></linearGradient>'
    + '<linearGradient id="trend-fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="' + TREND_A + '" stop-opacity=".68"/><stop offset="1" stop-color="' + TREND_B + '" stop-opacity=".3"/></linearGradient>'
    + '<clipPath id="cover-avatar"><circle cx="94" cy="96" r="34"/></clipPath>'
    + '<clipPath id="grid-cover"><rect x="0" y="0" width="' + GRID_CELL + '" height="' + GRID_CELL + '" rx="10"/></clipPath>'
    // 没有成绩的格子把曲绘抽成灰（再叠 .55 的组透明度），一眼能和有分的区分开
    + '<filter id="grid-mute" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values=".2"/></filter></defs>'
    + RECT(0, 0, W, H, { fill: PAPER }) + drawing + '</svg>';
  return { svg, width: W, height: H };
}

function loadModel(dataFile) {
  if (!fs.existsSync(dataFile)) {
    console.error('找不到数据快照：' + dataFile);
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const meta = loadMeta(HERE, { fs, path });
  const m = buildSnapshotModel(raw, meta);
  if (!m.rows.length && !m.ePlays) { console.error('数据快照里没有可用记录'); process.exit(1); }
  m.player = loadPlayer(STATE_DIR);
  let fetchedAt = '';
  try { fetchedAt = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'fetch-meta.json'), 'utf8')).fetchedAt || ''; } catch {}
  m.meta = { fetchedAt, records: m.rows.length, charts: m.chartTable.length, days: m.dayModel.daily.length };
  let thumbs;
  try {
    thumbs = loadThumbs().bySid;
  } catch { /* 没下载过曲绘：退回首字方块 */ }
  return withPosterGrid(m, loadGridCatalog(), thumbs);
}

export function withPosterGrid(model, catalog, thumbs = new Map()) {
  const charts = mergeCatalog(model.chartTable, catalog).filter((c) => c.lv >= 10);
  const gridThumbs = new Map();
  for (const [sid, thumb] of thumbs) {
    if (thumb && typeof thumb.uri === 'string' && thumb.uri) gridThumbs.set(String(sid), thumb.uri);
  }
  return { ...model, grid: groupByBand(charts), gridStats: bandStats(charts), gridThumbs };
}

// 曲库（fetch.mjs --library 的产物）里定数 >= 10 的谱面。没有这个文件就返回空数组，
// 网格只剩 records 里打过的那些——旧快照照样能出图。
function loadGridCatalog() {
  const out = [];
  let auto;
  try { auto = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'songs-meta.auto.json'), 'utf8')); } catch { return out; }
  const items = auto && auto.items;
  if (!items || typeof items !== 'object') return out;
  for (const [sid, item] of Object.entries(items)) {
    if (!item || !item.lv || typeof item.lv !== 'object') continue;
    for (const d of [1, 2, 3]) {
      const lv = Number(item.lv[d]);
      if (!Number.isFinite(lv) || lv < 10) continue;
      out.push({ sid, d, lv, title: item.title || '' });
    }
  }
  return out;
}

const THEME_IDS = themeList().map((t) => t.id);
const USAGE = [
  '用法：node poster.mjs [--theme <id> | --all-themes] [--out <目录>] [--data <快照>] [--svg-only]',
  '',
  '  --theme <id>    按主题重绘，输出 out/mobile-poster-<id>.png|svg',
  '  --all-themes    ' + THEME_IDS.length + ' 套主题各出一遍，文件名同上',
  '  --out <目录>    输出目录（默认 out/）',
  '  --data <快照>   换一份数据快照',
  '  --svg-only      只出 SVG，不截 PNG',
  '',
  '不带 --theme 时输出 out/mobile-poster.png|svg，配色是原来的浅色。',
  '可选主题：' + THEME_IDS.join(' / '),
].join('\n');

function failTheme(id) {
  console.error('未知主题：' + (id || '（空）'));
  console.error('可选主题：' + THEME_IDS.join(' / '));
  process.exit(2);
}

function parseArgs(argv) {
  const o = { data: DATA, out: OUT_DIR, theme: '', allThemes: false, svgOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') o.data = argv[++i] || o.data;
    else if (a.startsWith('--data=')) o.data = a.slice(7);
    else if (a === '--out') o.out = argv[++i] || o.out;
    else if (a.startsWith('--out=')) o.out = a.slice(6);
    else if (a === '--theme') { o.theme = argv[++i] || ''; if (!o.theme) failTheme(''); }
    else if (a.startsWith('--theme=')) { o.theme = a.slice(8); if (!o.theme) failTheme(''); }
    else if (a === '--all-themes') o.allThemes = true;
    else if (a === '--svg-only') o.svgOnly = true;
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else { console.error('未知参数：' + a + '\n\n' + USAGE); process.exit(2); }
  }
  if (o.theme && !THEME_IDS.includes(o.theme)) failTheme(o.theme);
  if (o.theme && o.allThemes) { console.error('--theme 和 --all-themes 只能用其中一个。'); process.exit(2); }
  return o;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const model = loadModel(opts.data);
  if (!model.rows.length) { console.log('E ' + model.ePlays + ' 局，暂无 D 及以上成绩可绘制'); return; }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  // 一条渲染管线跑 N 遍：'' = 不带主题（原来的浅色），其余是 themePaint 出来的画笔。
  const targets = opts.allThemes ? THEME_IDS : [opts.theme];
  let failures = 0;
  for (const id of targets) {
    const { svg, width, height } = renderPoster(model, id ? themePaint(id) : LIGHT_PENS);
    const base = path.join(outDir, id ? 'mobile-poster-' + id : 'mobile-poster');
    const svgPath = base + '.svg';
    const pngPath = base + '.png';
    fs.writeFileSync(svgPath, svg);
    console.log('SVG：' + svgPath + '（' + width + '×' + height + '）' + (id ? '　主题 ' + id : ''));
    if (opts.svgOnly) continue;

    const r = shoot(svg, { width, height, pngPath, scale: 2, fontFamily: SANS });
    if (!r.ok) {
      console.error('长图没生成。装个 Chrome/Edge 再跑，或 node poster.mjs --svg-only 只出 SVG。');
      failures++;
      continue;
    }
    console.log('已生成：' + pngPath + '（' + r.via + '，' + (r.size ? r.size.width + '×' + r.size.height : '?') + '）');
  }
  if (failures) process.exit(1);
  if (opts.svgOnly) return;
  const f = fontSummary();
  console.log('字体：' + (f.ok
    ? '内嵌 YYJ Sans（' + f.faces + ' 个 WOFF2，' + (f.bytes / 1024).toFixed(0) + ' KB）'
    : '系统字体（' + f.reason + '）'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
