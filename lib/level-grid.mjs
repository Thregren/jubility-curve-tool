// 定数一览（10 级谱面网格）的纯函数：分段、合并、排序、几何、平均口径。
//
// 口径必须和报告网页里的那张表一致（lib/report-client.js 的 bandOf / gridHasScore /
// buildGridGroups），否则长图和网页对不上：
//   - 只看 lv >= 10 的谱面，按定数（保留 1 位小数）分段，10.x 各自成一档，段与段从高到低；
//   - 段内按达成率降序；没成绩的（0 分 / 未游玩）自然排在段尾；
//   - 0 分 / 无成绩（rate <= 0 或单曲值 <= 0）不算有效成绩，不进平均，
//     未游玩谱面（catalog）也一样，只是照样占一格显示「—」。
//
// 这里不碰 fs / DOM / 画笔：poster.mjs 只负责把曲库和缩略图读进来，测试直接喂数据。

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// 段内比较：达成率 → 单曲值 → 分数 → 定数 → 曲号（稳定、可复现）
const cmpCharts = (a, b) => (b.rate - a.rate)
  || (b.score - a.score)
  || (b.rating - a.rating)
  || (b.lv - a.lv)
  || String(a.sid).localeCompare(String(b.sid), 'zh-Hans-CN', { numeric: true });

// 手机长图网格的版式常量：一行 8 格、格子 96 见方、间距 8（1080 - 64×2 = 952 放得下 824）
export const GRID_COLS = 8;
export const GRID_CELL = 96;
export const GRID_GAP = 8;
export const TEN_LV = 10;

/**
 * 10.x 各成一档；10 以下统一并到 '≤9.9'（和报告顶部 chip 的粒度一致）。
 * @param {number|string} lv
 * @returns {string} '10.9' … '10.0' / '≤9.9'
 */
export function bandOf(lv) {
  const n = Number(lv);
  return Number.isFinite(n) && n >= TEN_LV ? (Math.round(n * 10) / 10).toFixed(1) : '≤9.9';
}

/**
 * 归一化一张谱面。两种字段名都认，且幂等（chartOf(chartOf(x)) 与 chartOf(x) 等价）：
 *   model.chartTable → bestRate / bestRating / bestScore
 *   report payload   → br / bR / bS
 * @returns {{sid:string,d:number,lv:number,rate:number,rating:number,score:number,title:string,catalog:boolean}}
 */
export function chartOf(row) {
  const r = row || {};
  const pick = (keys) => {
    for (const k of keys) if (r[k] != null) return num(r[k]);
    return 0;
  };
  return {
    sid: r.sid == null ? '' : String(r.sid),
    d: num(r.d),
    lv: num(r.lv),
    rate: pick(['rate', 'bestRate', 'br']),
    rating: pick(['rating', 'bestRating', 'bR']),
    score: pick(['score', 'bestScore', 'bS']),
    title: r.title ? String(r.title) : '',
    catalog: r.catalog === true,
  };
}

/** 有效成绩：达成率 > 0 且单曲值 > 0（0 分记录只计次数，和报告同一口径）。 */
export function hasScore(chart) {
  const c = chartOf(chart);
  return c.rate > 0 && c.rating > 0;
}

/**
 * 一组谱面的统计。平均只算有效成绩；0 分 / 未游玩单独计数。
 * @returns {{n:number,valid:number,unscored:number,unplayed:number,avg:number|null,max:number|null,min:number|null}}
 */
export function bandStats(list) {
  const charts = (Array.isArray(list) ? list : []).map(chartOf);
  const valid = charts.filter(hasScore);
  const rates = valid.map((c) => c.rate);
  return {
    n: charts.length,
    valid: valid.length,
    unscored: charts.length - valid.length,
    unplayed: charts.filter((c) => c.catalog && !hasScore(c)).length,
    avg: rates.length ? rates.reduce((s, v) => s + v, 0) / rates.length : null,
    max: rates.length ? Math.max(...rates) : null,
    min: rates.length ? Math.min(...rates) : null,
  };
}

/**
 * 按定数分段。只保留 lv >= minLv（默认 10）的谱面；段间定数降序，段内达成率降序。
 * @param {Array} rows 谱面行（model.chartTable / mergeCatalog 的输出都行）
 * @param {{minLv?:number}} [opts]
 * @returns {Array<{band:string,lv:number,n:number,valid:number,unscored:number,unplayed:number,
 *                  avg:number|null,max:number|null,min:number|null,charts:Array}>}
 */
export function groupByBand(rows, opts = {}) {
  const minLv = Number.isFinite(opts.minLv) ? Number(opts.minLv) : TEN_LV;
  const buckets = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const c = chartOf(row);
    if (!c.lv || c.lv < minLv) continue;
    const band = bandOf(c.lv);
    if (!buckets.has(band)) buckets.set(band, []);
    buckets.get(band).push(c);
  }
  const groups = [];
  for (const [band, charts] of buckets) {
    charts.sort(cmpCharts);
    groups.push({ band, lv: Number(band), charts, ...bandStats(charts) });
  }
  groups.sort((a, b) => b.lv - a.lv);
  return groups;
}

/**
 * 把曲库里「没打过」的 10 级谱面并进来（打过的一律以 played 为准，按 sid_d 去重）。
 * 这类谱面没有成绩，catalog:true 让格子画虚线 + 「—」。
 * @param {Array} played 已有谱面
 * @param {Array<{sid:*,d:*,lv:*,title?:string}>} catalog 曲库里补的条目
 */
export function mergeCatalog(played, catalog) {
  const list = (Array.isArray(played) ? played : []).map(chartOf);
  const seen = new Set(list.map((c) => c.sid + '_' + c.d));
  for (const x of Array.isArray(catalog) ? catalog : []) {
    if (!x || x.sid == null || x.d == null) continue;
    const lv = num(x.lv);
    if (lv < TEN_LV) continue;
    const key = String(x.sid) + '_' + num(x.d);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      sid: String(x.sid), d: num(x.d), lv,
      rate: 0, rating: 0, score: 0,
      title: x.title ? String(x.title) : '', catalog: true,
    });
  }
  return list;
}

/**
 * 格子里的大字：有效成绩给两位小数（不带 %，百分号由版式另画一档小字），否则「—」。
 * 取整口径与 poster 的 f2 一致（先 round 到百分位再 toFixed）。
 */
export function rateText(chart, digits = 2) {
  const c = chartOf(chart);
  if (!hasScore(c)) return '—';
  const mag = 10 ** digits;
  return (Math.round(c.rate * mag) / mag).toFixed(digits);
}

/**
 * 网格几何：每行 perRow 格、格子 cell 见方、间距 gap。坐标相对网格左上角。
 * 空数组时 rows = 0、height = 0，调用方不用特判。
 * @param {number} count 格子数
 * @param {{cell?:number,gap?:number,perRow?:number}} [opts]
 * @returns {{cols:number,rows:number,cell:number,gap:number,width:number,height:number,
 *            cells:Array<{i:number,row:number,col:number,x:number,y:number}>}}
 */
export function cellLayout(count, opts = {}) {
  const n = Math.max(0, Math.floor(num(count)));
  const cell = num(opts.cell) > 0 ? num(opts.cell) : GRID_CELL;
  const gap = opts.gap != null && num(opts.gap) >= 0 ? num(opts.gap) : GRID_GAP;
  const cols = Math.max(1, Math.floor(num(opts.perRow)) || GRID_COLS);
  const rows = Math.ceil(n / cols);
  const cells = [];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    cells.push({ i, row, col, x: col * (cell + gap), y: row * (cell + gap) });
  }
  return {
    cols, rows, cell, gap, cells,
    width: cols * cell + (cols - 1) * gap,
    height: rows ? rows * cell + (rows - 1) * gap : 0,
  };
}
