// 音游街 best60 jubility 横版看板
//
//   01 累计 best60        主曲线 + 入榜门槛（右轴）+ 日均游玩量条带
//   02 定数 × 达成率      每点一张谱面，按难度着色 + 边际分布
//   03 练琴量 vs 涨幅     每个游玩日一个点，标相关系数
//   04 月度成绩构成       每月各成绩段占比（堆叠 100%）
//   05 时段 × 星期        7×24 热力，看作息
//   06 判定延迟           每天的平均判定延迟（快照里有 judgeErrors 才画）
//   07 逐日数据表         最近 8 个游玩日的原始数字
//
// 口径全部来自 lib/model.mjs，出图交给 lib/render.mjs（浏览器 → Quick Look 兜底）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOP_N, CUT_DATE, loadMeta, buildSnapshotModel, DIFF_NAME } from './lib/model.mjs';
import { shoot } from './lib/render.mjs';
import { FONT_STACK_ATTR, svgFontStyle, fontSummary, hasJapaneseKana } from './lib/fonts.mjs';
import { loadPlayer } from './lib/player.mjs';
import { themeList, themePaint } from './lib/report-themes.mjs';

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 11)) {
  console.error('需要 Node.js 20.11 或更新版本（现在跑的是 ' + process.versions.node + '）。');
  console.error('本目录带 runtime/ 的话，双击 run.command / run.bat 会自动用它。');
  process.exit(1);
}

const HERE = import.meta.dirname;
const STATE_DIR = process.env.YYJ_STATE_DIR || path.join(HERE, 'data');
const DATA = path.join(STATE_DIR, 'records.json');
const OUT_DIR = path.join(HERE, 'out');

// ---------- 版式令牌 ----------
const W = 2400;
const PAD = 64;

// 不带 --theme 时用这套浅色：数值与改造前逐字一致，README 里的图不会变。
// 带 --theme 时改由 lib/report-themes.mjs 的 themePaint(id) 给出同名字段（见 applyPens）。
const LIGHT_PENS = {
  ink: '#15223c', ink2: '#40506b', ink3: '#5c6d86',
  rule: '#d8e2f0', grid: '#e8eef8', paper: '#ffffff', bg: '#edf2fa',
  accent: '#2855d9', pick: '#008578', rust: '#a65317', green: '#007963', gold: '#86631d',
  // 顶部英雄区：深藏青底 + 近白字（主题化后依然强制深色，见 themePaint 里的 hero*）
  heroStart: '#101d38', heroEnd: '#233e77', heroInk: '#ffffff',
  heroSub: '#b7c8ea', heroSub2: '#cbd9f3', heroRule: '#627aa8', heroPos: '#a0f5dd',
  avatarBg: '#2b4a86', avatarRing: '#8fa8d6',
  trendA: '#a7c0ff', trendB: '#edf3ff', barMuted: '#b8cafa',
  grades: ['#203993', '#405dd0', '#708cf3', '#a7bafa', '#dce5fc'],
  heatEmpty: '#f0f3f9', heatRgb: '40,85,217', heatInk: '#ffffff',
};

// 画笔是模块级 let，渲染函数（T/LINE/RECT/PATH 和各 panel）在调用时才读它们，
// 所以 --all-themes 只要换一套画笔再 render() 一遍，不用复制渲染管线。
let INK, INK2, INK3, RULE, GRID, PAPER, BG, BLUE, PICK, RUST, GREEN, GOLD, NAVY;
let HERO_END, HERO_INK, HERO_SUB, HERO_SUB2, HERO_RULE, HERO_POS, AVATAR_BG, AVATAR_RING;
let TREND_A, TREND_B, BAR_MUTED, GRADES, HEAT_EMPTY, HEAT_RGB, HEAT_INK, DIFF_COLOR;

function applyPens(p) {
  INK = p.ink; INK2 = p.ink2; INK3 = p.ink3;
  RULE = p.rule; GRID = p.grid; PAPER = p.paper; BG = p.bg;
  BLUE = p.accent; PICK = p.pick; RUST = p.rust; GREEN = p.green; GOLD = p.gold;
  NAVY = p.heroStart; HERO_END = p.heroEnd;
  HERO_INK = p.heroInk; HERO_SUB = p.heroSub; HERO_SUB2 = p.heroSub2;
  HERO_RULE = p.heroRule; HERO_POS = p.heroPos;
  AVATAR_BG = p.avatarBg; AVATAR_RING = p.avatarRing;
  TREND_A = p.trendA; TREND_B = p.trendB; BAR_MUTED = p.barMuted;
  GRADES = p.grades; HEAT_EMPTY = p.heatEmpty; HEAT_RGB = p.heatRgb; HEAT_INK = p.heatInk;
  DIFF_COLOR = { 1: GREEN, 2: RUST, 3: BLUE };
}
const DIFF_SHORT = { 1: 'BASIC', 2: 'ADVANCED', 3: 'EXTREME' };
// 无衬线统一走 lib/fonts.mjs 的 "YYJ Sans"（内嵌 Noto Sans CJK）：
// 这样换机器、换系统版本，字形和字重都不变；assets/fonts/ 不在时自动回落系统字体。
// 塞进 SVG 属性用转义过的 FONT_STACK_ATTR，否则属性里的引号会把 font-family 截断。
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
  if (o.rotate) a.push('transform="rotate(' + o.rotate + ' ' + x.toFixed(1) + ' ' + y.toFixed(1) + ')"');
  if (o.opacity != null) a.push('fill-opacity="' + o.opacity + '"');
  if (o.halo) a.push('stroke="' + PAPER + '" stroke-width="' + o.halo + '" paint-order="stroke" stroke-linejoin="round"');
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
  + (o.stroke ? ' stroke="' + o.stroke + '" stroke-width="' + (o.sw || 1.5) + '"' : '') + '/>';
const PATH = (d, o = {}) => '<path d="' + d + '" fill="' + (o.fill || 'none') + '"'
  + (o.opacity != null ? ' fill-opacity="' + o.opacity + '"' : '')
  + (o.stroke ? ' stroke="' + o.stroke + '" stroke-width="' + (o.sw || 2) + '" stroke-linejoin="round" stroke-linecap="round"' : '')
  + (o.dash ? ' stroke-dasharray="' + o.dash + '"' : '') + '/>';

function niceTicks(lo, hi, count) {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000);
  return out;
}

function head(parts, x, y, title, note, rightX) {
  parts.push(T(x, y, title, { size: 27, weight: 700, fill: INK }));
  if (note) parts.push(T(rightX, y, note, { size: 15, fill: INK3, anchor: 'end' }));
}

// 注释：引线 + 文字
function note(parts, x, y, tx, ty, text, o = {}) {
  const anchor = tx >= x ? 'start' : 'end';
  parts.push(LINE(x, y, tx + (anchor === 'start' ? -6 : 6), ty - 4, { stroke: o.color || INK3, w: 1, dash: '2 3', opacity: 0.85 }));
  parts.push(T(tx, ty, text, { size: o.size || 13, fill: o.color || INK2, anchor, halo: 4 }));
}

// ---------- 头部 ----------
function header(parts, model) {
  const d = model.dayModel.daily;
  const last = d[d.length - 1];
  const first = d[0];
  const player = model.player || {};
  const x = PAD + 38 + 78;
  parts.push(RECT(PAD, 46, W - PAD * 2, 174, { fill: 'url(#masthead)', rx: 26 }));
  parts.push(CIRCLE(112, 116, 34, { fill: AVATAR_BG, stroke: AVATAR_RING, sw: 1.5 }));
  if (player.avatar) {
    parts.push('<image x="78" y="82" width="68" height="68" preserveAspectRatio="xMidYMid slice"'
      + ' href="' + player.avatar + '" clip-path="url(#avatar-clip)"/>');
    parts.push('<circle cx="112" cy="116" r="34" fill="none" stroke="' + AVATAR_RING + '" stroke-width="1.5"/>');
  } else {
    parts.push(T(112, 126, player.initials || '街', { size: 26, weight: 700, fill: HERO_INK, anchor: 'middle' }));
  }
  parts.push(T(x, 86, '音游街 / 音乐魔方', { size: 17, fill: HERO_SUB, ls: 1 }));
  if (player.name) parts.push(T(x, 124, player.name, { size: 27, weight: 700, fill: HERO_INK }));
  parts.push(T(x, 172, '游玩与 jubility', { size: 40, weight: 700, fill: HERO_INK }));
  parts.push(T(x, 206, first.date + ' — ' + last.date, { size: 17, fill: HERO_SUB2 }));

  const metrics = [
    ['当前 best60', f1(last.total), '较首日 ' + (last.total >= first.total ? '+' : '') + f1(last.total - first.total)],
    ['累计游玩', model.rows.length.toLocaleString('en-US'), d.length + ' 个游玩日 · ' + model.chartTable.length + ' 张谱面'],
    ['榜内平均达成率', last.members ? f2(last.avgRate) + '%' : '—', last.members + ' / 60 张谱面'],
  ];
  metrics.forEach((metric, i) => {
    const col = 1050 + i * 425;
    parts.push(LINE(col - 32, 84, col - 32, 182, { stroke: HERO_RULE, opacity: 0.65 }));
    parts.push(T(col, 97, metric[0], { size: 18, fill: HERO_SUB2 }));
    parts.push(T(col, 154, metric[1], { size: 45, weight: 700, fill: HERO_INK }));
    parts.push(T(col, 184, metric[2], { size: 17, fill: i === 0 ? HERO_POS : HERO_SUB2 }));
  });
}

function panelPools(parts, model, { x0, x1, y0 }) {
  const last = model.dayModel.daily.at(-1);
  head(parts, x0, y0, 'best60 榜池', last.members + ' / 60 张', x1);
  const pools = [
    { title: 'COMMON', rows: model.best60Common, total: last.commonTotal, cutoff: last.cutoffCommon, color: BLUE },
    { title: 'PICK UP', rows: model.best60Pick, total: last.pickTotal, cutoff: last.cutoffPick, color: PICK },
  ];
  pools.forEach((pool, i) => {
    const y = y0 + 64 + i * 118;
    parts.push(T(x0, y, pool.title, { size: 19, weight: 700, fill: pool.color }));
    parts.push(T(x1, y + 4, f1(pool.total), { size: 29, weight: 700, fill: INK, anchor: 'end' }));
    parts.push(RECT(x0, y + 21, x1 - x0, 10, { fill: GRID, rx: 5 }));
    parts.push(RECT(x0, y + 21, (pool.rows.length / TOP_N) * (x1 - x0), 10, { fill: pool.color, rx: 5 }));
    parts.push(T(x0, y + 60, pool.rows.length + ' / ' + TOP_N + ' 张', { size: 16, fill: INK3 }));
    parts.push(T(x1, y + 60, pool.rows.length === TOP_N ? '门槛 ' + f1(pool.cutoff) : '尚有空位', { size: 16, fill: INK3, anchor: 'end' }));
  });
  const peak = model.best60[0];
  if (peak) {
    const y = y0 + 309;
    parts.push(LINE(x0, y - 25, x1, y - 25, { stroke: RULE }));
    parts.push(T(x0, y + 2, '最高单曲值', { size: 16, fill: INK3 }));
    parts.push(T(x1, y + 2, f1(peak.rating), { size: 25, weight: 700, fill: BLUE, anchor: 'end' }));
    const chars = Array.from(peak.title);
    while (textW(chars.join(''), 18) > x1 - x0 - 130) chars.pop();
    parts.push(T(x0, y + 32, chars.join('') + (chars.join('') === peak.title ? '' : '…'), { size: 18, fill: INK2 }));
    parts.push(T(x1, y + 32, DIFF_NAME[peak.d], { size: 15, fill: DIFF_COLOR[peak.d], anchor: 'end' }));
  }
}

// ---------- 主曲线 ----------
function panelMain(parts, model, { x0, x1, y0, y1, stripY0, stripY1 }) {
  const daily = model.dayModel.daily;
  const n = daily.length;
  const xAt = (i) => x0 + (n === 1 ? 0.5 : i / (n - 1)) * (x1 - x0);
  const totals = daily.map((d) => d.total);
  const min = Math.min(...totals), max = Math.max(...totals);
  const padding = Math.max(1, (max - min) * 0.15, max * 0.015);
  const lo = Math.max(0, min - padding), hi = max + padding;
  const yAt = (v) => y1 - ((v - lo) / (hi - lo)) * (y1 - y0);
  head(parts, x0 - 54, y0 - 40, 'best60 趋势', '按游玩日', x1);
  for (const v of niceTicks(lo, hi, 5)) {
    parts.push(LINE(x0, yAt(v), x1, yAt(v), { stroke: GRID }));
    parts.push(T(x0 - 12, yAt(v) + 5, Number(v).toLocaleString('en-US'), { size: 14, fill: INK3, anchor: 'end' }));
  }

  const points = daily.map((d, i) => xAt(i).toFixed(1) + ' ' + yAt(d.total).toFixed(1));
  const curve = 'M' + points.join(' L');
  if (n > 1) parts.push(PATH(curve + ' L' + xAt(n - 1) + ' ' + y1 + ' L' + xAt(0) + ' ' + y1 + ' Z', { fill: 'url(#trend-fill)' }));
  parts.push(PATH(curve, { stroke: BLUE, sw: 4 }));
  const cut = daily.findIndex((d) => d.date >= CUT_DATE);
  if (cut > 0 && cut < n - 1) {
    const x = (xAt(cut - 1) + xAt(cut)) / 2;
    parts.push(LINE(x, y0, x, y1, { stroke: GOLD, dash: '4 5', opacity: 0.75 }));
    parts.push(T(x + (x > (x0 + x1) / 2 ? -8 : 8), y1 - 12, CUT_DATE.slice(5) + ' 分池切换', {
      size: 14, fill: GOLD, anchor: x > (x0 + x1) / 2 ? 'end' : 'start', halo: 4,
    }));
  }
  const lastX = xAt(n - 1), lastY = yAt(totals[n - 1]);
  parts.push(CIRCLE(lastX, lastY, 7, { fill: BLUE, stroke: PAPER, sw: 3 }));
  parts.push(T(lastX - 12, Math.max(y0 + 10, lastY - 12), f1(totals[n - 1]), { size: 21, weight: 700, fill: BLUE, anchor: 'end', halo: 4 }));

  const maxPlays = Math.max(...daily.map((d) => d.plays));
  const bw = Math.min(27, ((x1 - x0) / n) * 0.65);
  parts.push(T(x0, stripY0 - 4, '每日游玩量', { size: 13, fill: INK3 }));
  daily.forEach((d, i) => {
    const h = (d.plays / maxPlays) * (stripY1 - stripY0);
    parts.push(RECT(xAt(i) - bw / 2, stripY1 - h, bw, h, { fill: i === n - 1 ? BLUE : BAR_MUTED, rx: 2 }));
  });
  const labelCount = Math.min(n, 7);
  for (let i = 0; i < labelCount; i++) {
    const index = labelCount === 1 ? 0 : Math.round(i * (n - 1) / (labelCount - 1));
    parts.push(T(xAt(index), stripY1 + 21, daily[index].date.slice(5), { size: 14, fill: INK3, anchor: 'middle' }));
  }
}

// ---------- 02 能力面 + 边际分布 ----------
function panelScatter(parts, model, geo) {
  const { x0, x1, y0, y1, mx0, mx1 } = geo;
  const charts = model.chartTable.filter((c) => c.valid);
  const shown = charts.filter((c) => c.bestRate >= 45);
  head(parts, x0 - 60, y0 - 34, '定数与达成率', '', mx1);
  if (!shown.length) {
    parts.push(T(x0 - 60, y0 + 22, '当前快照还没有达到 45% 的有效谱面', { size: 19, fill: INK3 }));
    return;
  }
  const floor = Math.max(45, Math.floor(Math.min(...shown.map((c) => c.bestRate)) / 5) * 5 - 5);
  const lvLo = Math.max(0, Math.floor(Math.min(...shown.map((c) => c.lv))) - 1);
  const lvHi = Math.ceil(Math.max(...shown.map((c) => c.lv))) + 0.5;
  const rHi = Math.ceil((Math.max(...charts.map((c) => c.bestRate)) + 3) / 5) * 5;
  const xAt = (lv) => x0 + ((lv - lvLo) / (lvHi - lvLo)) * (x1 - x0);
  const yAt = (r) => y1 - ((r - floor) / (rHi - floor)) * (y1 - y0);

  parts.push(T(x0 - 60, y0 - 12, '横轴定数、纵轴本人最佳达成率（' + shown.length + ' 张）；虚线＝各难度自己的中位水平', { size: 12.5, fill: INK3 }));

  for (const r of niceTicks(floor, rHi, 4)) {
    if (r < floor) continue;
    parts.push(LINE(x0, yAt(r), x1, yAt(r), { stroke: GRID }));
    parts.push(T(x0 - 10, yAt(r) + 4, f0(r) + '%', { size: 11.5, fill: INK3, anchor: 'end' }));
  }
  for (let lv = lvLo; lv <= lvHi; lv++) parts.push(T(xAt(lv), y1 + 20, String(lv), { size: 14, fill: INK3, anchor: 'middle' }));
  parts.push(T(x1, y1 + 36, '定数', { size: 11.5, fill: INK3, anchor: 'end' }));
  parts.push(LINE(x0, y1, x1, y1, { stroke: RULE }));

  // 各难度中位线（同色细虚线）
  for (const d of [1, 2, 3]) {
    const cells = new Map();
    for (const c of charts) {
      if (c.d !== d) continue;
      if (!cells.has(c.lv)) cells.set(c.lv, []);
      cells.get(c.lv).push(c.bestRate);
    }
    const pts = [...cells.entries()].filter(([, l]) => l.length >= 3).map(([lv, l]) => {
      const s = l.slice().sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return [lv, s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2];
    }).filter(([lv, r]) => r >= floor && lv >= lvLo && lv <= lvHi).sort((a, b) => a[0] - b[0]);
    if (pts.length > 1) {
      parts.push(PATH(pts.map(([lv, r], i) => (i ? 'L' : 'M') + xAt(lv).toFixed(1) + ' ' + yAt(r).toFixed(1)).join(' '),
        { stroke: DIFF_COLOR[d], sw: 1.4, dash: '4 4' }));
    }
  }
  // 点：在榜的实心、其余半透明
  for (const c of shown) {
    const col = DIFF_COLOR[c.d];
    parts.push(CIRCLE(xAt(c.lv), yAt(c.bestRate), c.inBest60 ? 4.4 : 3.2, {
      fill: col, opacity: c.inBest60 ? 0.95 : 0.4,
    }));
  }
  // 最高分那张标注
  const peak = shown.slice().sort((a, b) => b.bestRate - a.bestRate)[0];
  if (peak) note(parts, xAt(peak.lv), yAt(peak.bestRate) - 5, xAt(peak.lv) + (xAt(peak.lv) > x1 - 180 ? -35 : 35), yAt(peak.bestRate) - 23,
    peak.title.slice(0, 16) + ' ' + DIFF_NAME[peak.d][0] + ' ' + f1(peak.bestRate) + '%', { size: 12 });

  // 难度图例：放在副标题同一行、靠右（不进绘图区）
  const legend = [[1, 'BASIC'], [2, 'ADVANCED'], [3, 'EXTREME']];
  {
    const items = legend.map(([d, name]) => ({ color: DIFF_COLOR[d], text: name }));
    items.push({ color: BLUE, text: '实心＝在榜' });
    const widths = items.map((it) => 10 + 6 + textW(it.text, 11.5));
    let lx = mx1 - (widths.reduce((s2, v) => s2 + v, 0) + 16 * (items.length - 1));
    items.forEach((it, i) => {
      parts.push(RECT(lx, y0 - 20, 9, 9, { fill: it.color, opacity: it.text.startsWith('实心') ? 0.9 : 0.75 }));
      parts.push(T(lx + 14, y0 - 12, it.text, { size: 11.5, fill: INK3 }));
      lx += widths[i] + 16;
    });
  }

  // 右侧边际分布：达成率直方（横向）
  const bins = 9, bh = (rHi - floor) / bins;
  const counts = new Array(bins).fill(0);
  for (const c of shown) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor((c.bestRate - floor) / bh)));
    counts[b]++;
  }
  const cmax = Math.max(...counts);
  parts.push(T(mx0 - 4, y0 - 12, '分布', { size: 11.5, fill: INK3 }));
  parts.push(LINE(mx0, y0, mx0, y1, { stroke: RULE }));
  counts.forEach((c, i) => {
    const yy = y1 - (i + 1) * ((y1 - y0) / bins);
    const len = (c / cmax) * (mx1 - mx0 - 6);
    parts.push(RECT(mx0 + 2, yy + 2, Math.max(1, len), (y1 - y0) / bins - 4, { fill: BLUE, opacity: 0.28 }));
    if (c === cmax) parts.push(T(mx0 + 6 + len, yy + (y1 - y0) / bins / 2 + 3, String(c), { size: 11, fill: BLUE }));
  });
}

// ---------- 03 练琴量 vs 涨幅 ----------
function panelEffort(parts, model, geo) {
  const { x0, x1, y0, y1 } = geo;
  const daily = model.dayModel.daily.filter((d) => d.delta !== 0 || d.plays > 0);
  const xs = daily.map((d) => d.plays);
  const ys = daily.map((d) => d.delta);
  const xHi = Math.ceil((Math.max(...xs) + 6) / 10) * 10;
  const min = Math.min(0, ...ys), max = Math.max(0, ...ys);
  const pad = Math.max(1, (max - min) * 0.16);
  const yLo = min - pad, yHi = max + pad;
  const xAt = (v) => x0 + (v / xHi) * (x1 - x0);
  const yAt = (v) => y1 - ((v - yLo) / (yHi - yLo)) * (y1 - y0);

  // 相关系数（皮尔逊）
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
  const cov = xs.reduce((s, v, i) => s + (v - mx) * (ys[i] - my), 0);
  const vx = xs.reduce((s, v) => s + (v - mx) ** 2, 0), vy = ys.reduce((s, v) => s + (v - my) ** 2, 0);
  const r = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;

  head(parts, x0 - 60, y0 - 34, '游玩量与单日涨幅', r == null ? '' : '相关系数 ' + f2(r), x1);
  parts.push(T(x0 - 60, y0 - 12, '每点一个游玩日 · 纵轴为 best60 增量', { size: 12.5, fill: INK3 }));

  for (const v of niceTicks(yLo, yHi, 3)) {
    parts.push(LINE(x0, yAt(v), x1, yAt(v), { stroke: GRID }));
    parts.push(T(x0 - 10, yAt(v) + 4, f0(v), { size: 11.5, fill: INK3, anchor: 'end' }));
  }
  parts.push(LINE(x0, yAt(0), x1, yAt(0), { stroke: RULE }));
  for (const v of niceTicks(0, xHi, 3)) {
    parts.push(T(xAt(v), y1 + 20, f0(v), { size: 11.5, fill: INK3, anchor: 'middle' }));
  }
  parts.push(T(x1, y1 + 36, '当日游玩次数', { size: 11.5, fill: INK3, anchor: 'end' }));

  daily.forEach((d) => {
    parts.push(CIRCLE(xAt(d.plays), yAt(d.delta), d.delta > 300 ? 4.2 : 3, {
      fill: d.delta > 300 ? RUST : BLUE, opacity: d.delta > 300 ? 0.9 : 0.45,
    }));
  });
  const gain = daily.reduce((best, day) => day.delta > best.delta ? day : best);
  if (gain.delta > 0) {
    const x = xAt(gain.plays), y = yAt(gain.delta);
    note(parts, x, y, x - 18, Math.max(y0 + 14, y - 15), gain.date.slice(5) + ' +' + f1(gain.delta), { size: 14 });
  }
}

// ---------- 04 月度成绩构成 ----------
function panelGrades(parts, model, geo) {
  const { x0, x1, y0, y1 } = geo;
  const buckets = [
    { key: 'EXC', label: 'EXC', test: (r) => r.sc >= 1000000, color: GRADES[0] },
    { key: 'SSS', label: 'SSS', test: (r) => r.sc >= 980000, color: GRADES[1] },
    { key: 'SS', label: 'SS', test: (r) => r.sc >= 950000, color: GRADES[2] },
    { key: 'S', label: 'S', test: (r) => r.sc >= 900000, color: GRADES[3] },
    { key: 'A-', label: 'A 及以下', test: () => true, color: GRADES[4] },
  ];
  const months = [...new Set(model.rows.map((r) => r.month))].sort();
  const stats = months.map((m) => {
    const rows = model.rows.filter((r) => r.month === m && r.valid);
    const counts = buckets.map((b) => 0);
    for (const r of rows) {
      const i = buckets.findIndex((b) => b.test(r));
      counts[i]++;
    }
    const total = rows.length;
    return { month: m, total, shares: counts.map((c) => total ? (c / total) * 100 : 0) };
  });

  head(parts, x0 - 60, y0 - 34, '月度成绩构成', '有效局占比', x1);
  parts.push(T(x0 - 60, y0 - 12, '每月有效游玩的成绩分布', { size: 12.5, fill: INK3 }));

  const bw = (x1 - x0) / months.length;
  parts.push(LINE(x0, y1, x1, y1, { stroke: RULE }));
  for (const p of [0, 50, 100]) {
    const yy = y1 - (p / 100) * (y1 - y0);
    parts.push(LINE(x0, yy, x1, yy, { stroke: GRID }));
    parts.push(T(x0 - 10, yy + 4, p + '%', { size: 11, fill: INK3, anchor: 'end' }));
  }
  stats.forEach((s, i) => {
    let acc = 0;
    const bx = x0 + i * bw + bw * 0.18;
    const bwd = bw * 0.64;
    // 从最差的一段往上堆，EXC 在最顶上
    for (let bi = buckets.length - 1; bi >= 0; bi--) {
      const h = (s.shares[bi] / 100) * (y1 - y0);
      parts.push(RECT(bx, y1 - acc - h, bwd, h, { fill: buckets[bi].color }));
      acc += h;
    }
    if (i % Math.ceil(months.length / 14) !== 0) return;
    parts.push(T(bx + bwd / 2, y1 + 20, s.month.slice(2).replace('-', '/'), { size: 11.5, fill: INK3, anchor: 'middle' }));
    parts.push(T(bx + bwd / 2, y1 + 34, s.total + ' 局', { size: 10.5, fill: INK3, anchor: 'middle' }));
  });

  // 图例：标题行右侧（从好到差）
  {
    const items = buckets.slice().reverse();
    const widths = items.map((b) => 9 + 5 + textW(b.label, 11));
    let lx = x1 - (widths.reduce((s2, v) => s2 + v, 0) + 14 * (items.length - 1));
    items.forEach((b, i) => {
      parts.push(RECT(lx, y0 - 20, 9, 9, { fill: b.color }));
      parts.push(T(lx + 13, y0 - 12, b.label, { size: 11, fill: INK3 }));
      lx += widths[i] + 14;
    });
  }
}

// ---------- 05 时段 × 星期 ----------
function panelHeat(parts, model, geo) {
  const { x0, x1, y0, y1 } = geo;
  const rows = model.rows;
  const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const r of rows) grid[r.dow][r.hour]++;
  const max = Math.max(...grid.flat());
  const cw = (x1 - x0) / 24;
  const ch = (y1 - y0) / 7;
  const dayNames = ['一', '二', '三', '四', '五', '六', '日'];

  head(parts, x0 - 60, y0 - 34, '时段 × 星期', '共 ' + rows.length + ' 局', x1);
  parts.push(T(x0 - 60, y0 - 12, '一格是一小时里打的局数，颜色越深越多', { size: 12.5, fill: INK3 }));

  const shade = (v) => {
    if (!v) return HEAT_EMPTY;
    const t = Math.pow(v / max, 0.65);
    const a = 0.12 + 0.78 * t;
    return 'rgba(' + HEAT_RGB + ',' + a.toFixed(3) + ')';
  };
  for (let d = 0; d < 7; d++) {
    // 用周一为一周之始（API 的 dow 是 0=周日）
    const dow = (d + 1) % 7;
    for (let h = 0; h < 24; h++) {
      const v = grid[dow][h];
      parts.push(RECT(x0 + h * cw, y0 + d * ch, cw - 3, ch - 3, { fill: shade(v), rx: 4 }));
      if (v === max) {
        parts.push(T(x0 + h * cw + cw / 2 - 1, y0 + d * ch + ch / 2 + 4, String(v), { size: 11, weight: 700, fill: HEAT_INK, anchor: 'middle' }));
      }
    }
    parts.push(T(x0 - 10, y0 + d * ch + ch / 2 + 4, '周' + dayNames[d], { size: 11.5, fill: INK3, anchor: 'end' }));
  }
  for (let h = 0; h <= 24; h += 4) {
    parts.push(T(x0 + h * cw, y1 + 18, String(h).padStart(2, '0') + ':00', { size: 11, fill: INK3, anchor: 'middle' }));
  }
  // 峰值标注
  let best = { v: 0, d: 0, h: 0 };
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) if (grid[(d + 1) % 7][h] > best.v) best = { v: grid[(d + 1) % 7][h], d, h };
  parts.push(T(x0, y1 + 36, '峰值：周' + dayNames[best.d] + ' ' + String(best.h).padStart(2, '0') + ':00 前后，' + best.v + ' 局', { size: 11.5, fill: INK2 }));
}

// ---------- 06 判定延迟（按难度拆） ----------
// 延迟是「每个音符的判定偏差」的平均：负=偏早（抢拍）、正=偏晚。
// 三条线分开画，是因为难度越高越容易抢拍 —— 合成一条会把这个结构糊掉。
function panelDelay(parts, model, geo) {
  const { x0, x1, y0, y1 } = geo;
  const days = model.dayModel.daily.filter((d) => d.delayN > 0);
  if (!days.length) return;
  const series = [1, 2, 3].map((d) => days.map((day) => (day.delayByDiff && day.delayByDiff[d] ? day.delayByDiff[d] : null)));
  const all = series.flat().filter(Boolean).map((x) => x.avg);
  const band = 3;                                  // ±3 ms 以内算「不早不晚」
  // 用分位裁剪坐标轴：单日一两局的极端值（比如只有 7 局的 10-15）会把整块压平，
  // 超出范围的点贴到边上并标数值，不丢信息。
  const sorted = all.slice().sort((a, b) => a - b);
  const q = (p2) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p2)))];
  const lo = Math.min(-band - 1, Math.floor(Math.min(q(0.05), 0) / 2) * 2 - 2);
  const hi = Math.max(band + 1, Math.ceil(Math.max(q(0.98), 0) / 2) * 2 + 2);
  const n = days.length;
  const xAt = (i) => x0 + (n === 1 ? (x1 - x0) / 2 : (i / (n - 1)) * (x1 - x0));
  const yAt = (v) => y1 - ((v - lo) / (hi - lo)) * (y1 - y0);
  const byDiff = model.delay.byDiff;

  head(parts, x0 - 60, y0 - 34, '每日判定延迟', '毫秒 · 负值为偏早', x1);
  parts.push(T(x0 - 60, y0 - 12, '按难度显示各日平均值 · 横轴下方为当天有延迟数据的局数', { size: 12.5, fill: INK3 }));

  // 中性带：-3 ~ +3 ms
  parts.push(RECT(x0, yAt(band), x1 - x0, yAt(-band) - yAt(band), { fill: GREEN, opacity: 0.06 }));
  parts.push(T(x0 + 6, yAt(band) - 4, '±3 ms 中性区', { size: 10.5, fill: GREEN, opacity: 0.85 }));

  for (const v of niceTicks(lo, hi, 4)) {
    parts.push(LINE(x0, yAt(v), x1, yAt(v), { stroke: v === 0 ? INK3 : GRID, w: v === 0 ? 1.2 : 1 }));
    parts.push(T(x0 - 10, yAt(v) + 4, (v > 0 ? '+' : '') + f1(v), { size: 11.5, fill: v === 0 ? INK2 : INK3, anchor: 'end' }));
  }

  parts.push(LINE(x0, y1, x1, y1, { stroke: RULE }));

  // 三条线 + 末端直标
  const endLabels = [];
  [1, 2, 3].forEach((d) => {
    const pts = series[d - 1];
    let seg = [];
    const flush = () => {
      if (seg.length > 1) {
        parts.push(PATH(seg.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' '), { stroke: DIFF_COLOR[d], sw: 2.2 }));
      }
      seg = [];
    };
    pts.forEach((v, i) => {
      if (!v) { flush(); return; }
      const px = xAt(i), py = Math.min(y1, Math.max(y0, yAt(v.avg)));
      const clipped = v.avg < lo || v.avg > hi;
      if (clipped) {
        // 越界点：贴边画个小三角 + 数值，别让它把整条线拉平
        const up = v.avg < lo;
        const ty = up ? y1 - 4 : y0 + 4;
        parts.push(PATH('M' + (px - 4) + ' ' + (ty + (up ? 8 : -8)) + ' L' + (px + 4) + ' ' + (ty + (up ? 8 : -8)) + ' L' + px + ' ' + ty + ' Z',
          { fill: DIFF_COLOR[d], opacity: 0.9 }));
        parts.push(T(px, up ? ty - 4 : ty + 14, f1(v.avg), { size: 10, fill: DIFF_COLOR[d], anchor: 'middle', halo: 3 }));
      }
      seg.push([px, py]);
      // n=1 的点画空心，提示样本单薄
      parts.push(v.n > 1
        ? CIRCLE(px, py, 3, { fill: DIFF_COLOR[d] })
        : CIRCLE(px, py, 3, { fill: PAPER, stroke: DIFF_COLOR[d], sw: 1.6 }));
    });
    flush();
    // 末端标签：只记录位置，最后统一排开（三条线右端常常挤在一起）
    for (let i = pts.length - 1; i >= 0; i--) {
      if (!pts[i]) continue;
      endLabels.push({
        x: xAt(i),
        y: Math.min(y1, Math.max(y0, yAt(pts[i].avg))),
        text: DIFF_SHORT[d],
        color: DIFF_COLOR[d],
      });
      break;
    }
  });

  // 末端标签统一排开：从上往下，至少隔 15px，避免三条线收敛时叠字
  endLabels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < endLabels.length; i++) {
    if (endLabels[i].y - endLabels[i - 1].y < 15) endLabels[i].y = endLabels[i - 1].y + 15;
  }
  // 往下顶出画布的话，整体往上推
  const overflow = endLabels.length ? endLabels[endLabels.length - 1].y - (y1 - 6) : 0;
  if (overflow > 0) endLabels.forEach((l) => { l.y -= overflow; });
  endLabels.forEach((l) => {
    const atRight = l.x > x1 - 80;
    parts.push(T(l.x + (atRight ? 6 : 8), l.y + 4, l.text, {
      size: 11.5, weight: 700, fill: l.color, anchor: atRight ? 'end' : 'start', halo: 4,
    }));
  });

  // 日期刻度（隔一个画）+ 局数
  days.forEach((d, i) => {
    if (i % Math.max(1, Math.ceil(days.length / 18)) === 0) {
      parts.push(T(xAt(i), y1 + 18, d.date.slice(5), { size: 10.5, fill: INK3, anchor: 'middle' }));
      parts.push(T(xAt(i), y1 + 32, String(d.delayN), { size: 9.5, fill: INK3, anchor: 'middle', opacity: 0.8 }));
    }
  });

  // 结论：谁在抢拍
  const worst = [1, 2, 3].filter((d) => byDiff[d]).sort((a, b) => byDiff[a].avg - byDiff[b].avg)[0];
  if (worst) {
    parts.push(T(x0, y0 + 6, '全期 ' + (model.delay.avg > 0 ? '+' : '') + f1(model.delay.avg) + ' ms　·　'
      + [1, 2, 3].filter((d) => byDiff[d]).map((d) => DIFF_SHORT[d] + ' ' + f1(byDiff[d].avg)).join(' / ')
      + '　·　抢拍最重的是 ' + DIFF_SHORT[worst] + '　·　明显抢拍 ' + f1(model.delay.earlyShare) + '% 的局', { size: 11.5, fill: INK3 }));
  }
}

// ---------- 07 逐日数据表 ----------
function panelTable(parts, model, geo) {
  const { y0, x0, x1 } = geo;
  const daily = model.dayModel.daily;
  const rows = daily.slice(-8);
  const hasDelay = model.delay.n > 0;
  const hasModes = model.modes.hasData && (model.modes.hard > 0 || model.modes.fc > 0 || model.modes.exc > 0);
  const cols = [
    { k: 'date', label: '游玩日', w: 128, anchor: 'start' },
    { k: 'plays', label: '局数', w: 64, num: true },
    { k: 'valid', label: '有效', w: 64, num: true },
    { k: 'newCharts', label: '新谱面', w: 76, num: true },
    { k: 'refreshed', label: '刷新 PB', w: 84, num: true },
    ...(hasModes ? [{ k: 'hard', label: 'HARD', w: 66, num: true }, { k: 'fc', label: 'FC', w: 54, num: true }] : []),
    { k: 'cutoff', label: '榜内最低', w: 76, num: true },
    { k: 'total', label: 'best60', w: 92, num: true },
    { k: 'delta', label: '增量', w: 84, num: true },
  ];
  if (hasDelay) cols.push({ k: 'delay', label: '判定延迟 ms', w: 104, num: true });

  head(parts, x0, y0 - 21, '最近游玩日', '最近 ' + rows.length + ' 日', x1);
  const rowH = 35;
  const scale = (x1 - x0) / (cols.reduce((sum, c) => sum + c.w, 0) - cols.at(-1).w);
  let cx = x0;
  parts.push(RECT(x0 - 8, y0, x1 - x0 + 16, 29, { fill: BG, rx: 6 }));
  cols.forEach((c) => {
    parts.push(T(cx, y0 + 20, c.label, { size: 15, fill: INK3, anchor: c.num ? 'end' : 'start' }));
    cx += c.w * scale;
  });
  parts.push(LINE(x0, y0 + 28, x1, y0 + 28, { stroke: GRID }));
  rows.forEach((d, i) => {
    const y = y0 + 28 + i * rowH;
    let px = x0;
    const vals = {
      date: d.date, plays: d.plays, valid: d.validPlays, newCharts: d.newCharts, refreshed: d.refreshed,
      cutoff: d.members ? f1(d.cutoff) : '—', total: f1(d.total), delta: (d.delta > 0 ? '+' : '') + f1(d.delta),
      delay: d.delayAvg == null ? '—' : f1(d.delayAvg),
      hard: d.hardPlays || '', fc: d.fcPlays || '',
    };
    cols.forEach((c) => {
      parts.push(T(px, y + 20, String(vals[c.k]), {
        size: 17, fill: c.k === 'date' ? INK2 : INK,
        anchor: c.num ? 'end' : 'start',
        weight: c.k === 'total' ? 700 : 400,
      }));
      px += c.w * scale;
    });
    parts.push(LINE(x0, y + rowH, x1, y + rowH, { stroke: GRID }));
  });
}

// ---------- 组装 ----------
export function renderChart(model, paint = LIGHT_PENS) {
  applyPens(paint);
  const delay = model.delay.n > 0;
  const tableTop = delay ? 1656 : 1376;
  const tableRows = Math.min(8, model.dayModel.daily.length);
  const H = tableTop + 110 + tableRows * 35 + 64;
  const parts = [
    '<defs><linearGradient id="masthead"><stop stop-color="' + NAVY + '"/><stop offset="1" stop-color="' + HERO_END + '"/></linearGradient>'
      + '<linearGradient id="trend-fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="' + TREND_A + '" stop-opacity=".66"/><stop offset="1" stop-color="' + TREND_B + '" stop-opacity=".3"/></linearGradient>'
      + '<clipPath id="avatar-clip"><circle cx="112" cy="116" r="34"/></clipPath></defs>',
    RECT(0, 0, W, H, { fill: BG }),
  ];
  const card = (x, y, w, h) => parts.push(RECT(x, y, w, h, { fill: PAPER, stroke: RULE, rx: 23 }));

  header(parts, model);
  card(PAD, 246, 1490, 433);
  panelMain(parts, model, { x0: 151, x1: 1488, y0: 339, y1: 559, stripY0: 596, stripY1: 629 });
  card(1580, 246, 756, 433);
  panelPools(parts, model, { x0: 1614, x1: 2302, y0: 303 });

  card(PAD, 705, 1370, 333);
  panelScatter(parts, model, { x0: 155, x1: 1254, y0: 796, y1: 976, mx0: 1274, mx1: 1364 });
  card(1460, 705, 876, 333);
  panelEffort(parts, model, { x0: 1551, x1: 2285, y0: 796, y1: 976 });

  card(PAD, 1064, 1123, 286);
  panelGrades(parts, model, { x0: 155, x1: 1140, y0: 1154, y1: 1286 });
  card(1213, 1064, 1123, 286);
  panelHeat(parts, model, { x0: 1304, x1: 2285, y0: 1154, y1: 1286 });

  if (delay) {
    card(PAD, 1376, 2272, 254);
    panelDelay(parts, model, { x0: 155, x1: 2285, y0: 1468, y1: 1572 });
  }
  card(PAD, tableTop, 2272, 110 + tableRows * 35);
  panelTable(parts, model, { x0: 100, x1: 2300, y0: tableTop + 76 });

  parts.push(T(PAD, H - 25, '音游街游玩记录快照 · 日期按 UTC+8 · 榜池各取前 30 张谱面 · 生成 '
    + new Date().toLocaleString('zh-CN', { hour12: false }) + ' · 最后游玩 '
    + model.dayModel.daily.at(-1).date, { size: 16, fill: INK3 }));
  const drawing = parts.join('\n');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" xml:lang="zh-CN" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H
    + '" font-family="' + SANS + '">' + svgFontStyle(drawing) + drawing + '</svg>';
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
  if (!m.rows.length && !m.ePlays && !m.zeroPlays) { console.error('数据快照里没有可用记录'); process.exit(1); }
  m.player = loadPlayer(STATE_DIR);
  let fetchedAt = '';
  try { fetchedAt = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'fetch-meta.json'), 'utf8')).fetchedAt || ''; } catch {}
  m.meta = { fetchedAt, records: m.rows.length, charts: m.chartTable.length, days: m.dayModel.daily.length };
  return m;
}

const THEME_IDS = themeList().map((t) => t.id);
const USAGE = [
  '用法：node chart.mjs [--theme <id> | --all-themes] [--out <目录>] [--data <快照>] [--svg-only]',
  '',
  '  --theme <id>    按主题重绘，输出 out/jubility-curve-<id>.png|svg',
  '  --all-themes    ' + THEME_IDS.length + ' 套主题各出一遍，文件名同上',
  '  --out <目录>    输出目录（默认 out/）',
  '  --data <快照>   换一份数据快照',
  '  --svg-only      只出 SVG，不截 PNG',
  '',
  '不带 --theme 时输出 out/jubility-curve.png|svg，配色是原来的浅色。',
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
  const { daily } = model.dayModel;
  if (!daily.length) { console.log('E ' + model.ePlays + ' 局 / 0 分 ' + (model.zeroPlays ?? 0) + ' 局，暂无 D 及以上成绩可绘制'); return; }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  // 一条渲染管线跑 N 遍：'' = 不带主题（原来的浅色），其余是 themePaint 出来的画笔。
  const targets = opts.allThemes ? THEME_IDS : [opts.theme];
  let brief = '';
  let failures = 0;
  for (const id of targets) {
    const { svg, width, height } = renderChart(model, id ? themePaint(id) : LIGHT_PENS);
    const base = path.join(outDir, id ? 'jubility-curve-' + id : 'jubility-curve');
    const svgPath = base + '.svg';
    const pngPath = base + '.png';
    fs.writeFileSync(svgPath, svg);
    const totals = daily.map((d) => d.total);
    brief = '天数 ' + daily.length + '，终值 ' + f1(totals[daily.length - 1]) + '，门槛 ' + f1(daily[daily.length - 1].cutoff)
      + (model.delay.n ? '，延迟 ' + f1(model.delay.avg) + 'ms（' + model.delay.n + ' 局）' : '，无延迟数据');
    console.log('SVG：' + svgPath + '（' + width + '×' + height + '）' + (id ? '　主题 ' + id : ''));
    if (opts.svgOnly) continue;

    const r = shoot(svg, { width, height, pngPath, scale: 2, fontFamily: SANS });
    if (!r.ok) {
      console.error('截图没生成。装个 Chrome/Edge 再跑，或 node chart.mjs --svg-only 只出 SVG。');
      failures++;
      continue;
    }
    console.log('已生成：' + pngPath + '（' + r.via + '，' + (r.size ? r.size.width + '×' + r.size.height : '?') + '）');
  }
  if (failures) process.exit(1);
  if (!opts.svgOnly) {
    const f = fontSummary();
    console.log('字体：' + (f.ok
      ? '内嵌 YYJ Sans（' + f.faces + ' 个 WOFF2，' + (f.bytes / 1024).toFixed(0) + ' KB）'
      : '系统字体（' + f.reason + '）'));
  }
  console.log(brief);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
