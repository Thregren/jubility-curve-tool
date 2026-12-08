// 玩家「综合能力图谱」（六维雷达）—— 小程序里那张「我的数据 vs 全服平均」的图。
//
// 数据来源：`player_info` 响应里的两个对象（fetch.mjs 会原样落到 data/player.json）：
//   radar              我的数据：{acc, peak, slide, handTrip, hold, chord, dimInfo, efficiency, totalSongs}
//   serverRadarAvg     全服平均：{acc, peak, slide, handTrip, hold, chord}
// 实测（2026-12-08，roleid 1007953）：mine acc 91.2 / peak 17.8 / slide 54.8 / handTrip 51.0 /
// hold 58.7 / chord 75.8；avg 82.5 / 25.8 / 60.2 / 53.1 / 58.6 / 69.4。量纲 0-100。
//
// 只依赖内置能力，输出内联 SVG（报告是自包含单文件）。颜色走 CSS 变量，跟着主题变：
//   --radar-mine / --radar-avg / --radar-grid / --radar-rim / --radar-ink
import fs from 'node:fs';
import path from 'node:path';

// 轴顺序照抄小程序截图：顶部 ACC，顺时针 PEAK → SLIDE → HAND-TRIP → HOLD → CHORD
export const DIMS = [
  { key: 'acc', cn: '判定准度', en: 'ACC' },
  { key: 'peak', cn: '难度掌握', en: 'PEAK' },
  { key: 'slide', cn: '钢琴押', en: 'SLIDE' },
  { key: 'handTrip', cn: '出张', en: 'HAND-TRIP' },
  { key: 'hold', cn: '长押', en: 'HOLD' },
  { key: 'chord', cn: '同时押', en: 'CHORD' },
];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// 从 player.json（或其 data 部分）里挑出雷达需要的字段；缺了就当没有。
export function radarOf(player, depth = 0) {
  if (!player || typeof player !== 'object' || depth > 4) return null;
  // 常见的包装层：{data:{…}} / {raw:{…}} / {profile:{…}} / {player_info:{…}} —— 逐层剥
  if (!player.radar && !player.serverRadarAvg) {
    for (const k of ['data', 'raw', 'profile', 'player', 'player_info', 'playerInfo']) {
      const v = player[k];
      if (v && typeof v === 'object') {
        const got = radarOf(v, depth + 1);
        if (got) return got;
      }
    }
    return null;
  }
  const src = player;
  let mine = (src && src.radar) || null;
  let avg = (src && src.serverRadarAvg) || null;
  // 也吃「已经归一化过」的形状：{ radar: { mine:{acc,…}, avg:{acc,…}, dimInfo, totalSongs } }
  if (mine && typeof mine === 'object' && mine.mine && typeof mine.mine === 'object') {
    avg = (mine.avg && typeof mine.avg === 'object') ? mine.avg : avg;
    mine = mine.mine;
  }
  if (!mine && !avg) return null;
  const pick = (o) => {
    const out = {};
    for (const d of DIMS) { const v = num(o && o[d.key]); if (v != null) out[d.key] = v; }
    return out;
  };
  const dimInfo = {};
  const dimSrc = (mine && mine.dimInfo) || (src.radar && src.radar.dimInfo) || null;
  if (dimSrc && typeof dimSrc === 'object') {
    for (const d of DIMS) {
      const x = dimSrc[d.key];
      if (x && typeof x === 'object') {
        dimInfo[d.key] = {
          count: num(x.count),
          total: num(x.total),
          efficiency: num(x.efficiency),
        };
      }
    }
  }
  const m = pick(mine), a = pick(avg);
  if (!Object.keys(m).length && !Object.keys(a).length) return null;
  return {
    mine: m,
    avg: a,
    dimInfo,
    totalSongs: num(mine && mine.totalSongs),
    efficiency: num(mine && mine.efficiency),
    isAvailable: !(mine && mine.isAvailable === false),
  };
}

// 从 data/player.json 读；读不到就退回 data/capture 里最近一次抓包（调试用）。
export function loadPlayerRadar(root = import.meta.dirname + '/..') {
  const tries = [
    path.join(root, 'data', 'player.json'),
    path.join(root, 'data', 'rating-info.json'),
  ];
  for (const f of tries) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const r = radarOf(j);
      if (r) return r;
    } catch { /* 下一个 */ }
  }
  return null;
}

const fx = (v) => (Math.round(v * 10) / 10).toString();

// 生成六维雷达 SVG。size = 高度；宽度自动放大留出轴标签的位置。
export function radarSvg(radar, opts = {}) {
  const H = opts.size || 360;
  const W = Math.round(H * 1.42);
  const max = opts.max || 100;
  const mine = (radar && radar.mine) || {};
  const avg = (radar && radar.avg) || {};
  const showAvg = opts.showAvg !== false && Object.keys(avg).length > 0;

  const cx = W / 2;
  const cy = H / 2;
  const R = H * 0.30;                        // 顶点半径
  const ringN = 4;
  const ang = (i) => (-Math.PI / 2) + (i * 2 * Math.PI) / DIMS.length;
  const pt = (i, r) => [cx + Math.cos(ang(i)) * r, cy + Math.sin(ang(i)) * r];
  const poly = (vals) => DIMS.map((d, i) => {
    const v = Math.max(0, Math.min(max, num(vals[d.key]) ?? 0));
    const [x, y] = pt(i, (v / max) * R);
    return fx(x) + ',' + fx(y);
  }).join(' ');

  const parts = [];
  parts.push(`<svg class="radar" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="综合能力图谱">`);
  parts.push('<g class="radar-grid" fill="none" stroke="var(--radar-grid, #828e9f)" stroke-width="1.15">');
  for (let k = 1; k <= ringN; k++) {
    const r = (R * k) / ringN;
    const pts = DIMS.map((_, i) => pt(i, r).map(fx).join(',')).join(' ');
    const stroke = k === ringN ? ' stroke="var(--radar-rim, #626f83)" stroke-width="1.65"' : ' stroke-dasharray="3 4"';
    parts.push(`<polygon points="${pts}"${stroke}/>`);
  }
  for (let i = 0; i < DIMS.length; i++) {
    const [x, y] = pt(i, R);
    parts.push(`<line x1="${fx(cx)}" y1="${fx(cy)}" x2="${fx(x)}" y2="${fx(y)}"/>`);
  }
  parts.push('</g>');

  if (showAvg) {
    parts.push(`<polygon class="radar-avg" points="${poly(avg)}" fill="var(--radar-avg, #f06fb4)" fill-opacity=".16" stroke="var(--radar-avg, #f06fb4)" stroke-width="2.4" stroke-linejoin="round"/>`);
  }
  parts.push(`<polygon class="radar-mine" points="${poly(mine)}" fill="var(--radar-mine, #5b7cfa)" fill-opacity=".22" stroke="var(--radar-mine, #5b7cfa)" stroke-width="2.6" stroke-linejoin="round"/>`);
  for (let i = 0; i < DIMS.length; i++) {
    const v = Math.max(0, Math.min(max, num(mine[DIMS[i].key]) ?? 0));
    const [x, y] = pt(i, (v / max) * R);
    parts.push(`<circle cx="${fx(x)}" cy="${fx(y)}" r="3.2" fill="var(--radar-mine, #5b7cfa)"/>`);
  }

  // 轴标签：中文在上、英文+数值在下；左右两侧贴边对齐，上下居中
  const fs1 = Math.round(H * 0.042);
  const fs2 = Math.round(H * 0.048);
  const lr = R + H * 0.085;
  for (let i = 0; i < DIMS.length; i++) {
    const d = DIMS[i];
    const [lx, ly] = pt(i, lr);
    const side = lx < cx - 1 ? 'end' : lx > cx + 1 ? 'start' : 'middle';
    const top = ly < cy;
    const base = top ? ly - fs2 * 0.35 : ly + fs2 * 0.95;
    const mineV = num(mine[d.key]);
    parts.push(`<text x="${fx(lx)}" y="${fx(base)}" text-anchor="${side}" font-size="${fs1}" font-weight="650" fill="var(--radar-ink, #1c2233)">${d.cn}</text>`);
    const label = mineV == null ? d.en : `${d.en} ${fx(mineV)}`;
    parts.push(`<text x="${fx(lx)}" y="${fx(base + fs2)}" text-anchor="${side}" font-size="${fs2}" font-weight="700" fill="var(--radar-ink, #1c2233)">${label}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}

// 表格数据：每维一行（我的 / 全服 / 差值 / 达标谱面），给报告用。
export function radarRows(radar) {
  if (!radar) return [];
  return DIMS.map((d) => {
    const m = num(radar.mine && radar.mine[d.key]);
    const a = num(radar.avg && radar.avg[d.key]);
    const info = (radar.dimInfo && radar.dimInfo[d.key]) || {};
    return {
      key: d.key, cn: d.cn, en: d.en,
      mine: m, avg: a,
      diff: m != null && a != null ? Math.round((m - a) * 10) / 10 : null,
      count: info.count ?? null, total: info.total ?? null,
      efficiency: info.efficiency ?? null,
    };
  });
}

// CLI：node lib/radar-player.mjs → 出 out/player-radar.svg（顺带打印数值，方便肉眼核对）
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const root = path.resolve(import.meta.dirname, '..');
  const radar = loadPlayerRadar(root);
  if (!radar) {
    console.error('没找到雷达数据：先跑一次 fetch.mjs（会把 player_info 的 radar 落到 data/player.json）');
    process.exit(1);
  }
  const svg = radarSvg(radar, { size: 360 });
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  const f = path.join(root, 'out', 'player-radar.svg');
  fs.writeFileSync(f, svg);
  for (const r of radarRows(radar)) {
    console.log(`  ${r.cn}(${r.en})\t我的 ${r.mine ?? '-'}\t全服 ${r.avg ?? '-'}\t差 ${r.diff ?? '-'}\t达标 ${r.count ?? '-'}/${r.total ?? '-'}`);
  }
  console.log('已写出 ' + path.relative(root, f));
}
