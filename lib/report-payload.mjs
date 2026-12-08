// lib/report-payload.mjs — 报告内嵌数据（window.DATA）的组装，从 report.mjs 抽出来方便测试 import。
//
// 为什么单独一个模块：report.mjs 顶层直接 main()，import 一次就会去跑整份报告，测试没法只测 payload。
//
// 契约：docs/dev-contract-v1.2.md §4.1（记录行 schema）/ §4.2（曲目封面内联）。
//   songs[sid] = {t: 曲名, g: 世代, c?: data URI}   —— c 只在真的有缩略图时出现，绝不写空串
//   recs[i]    = 18 个老字段 + [18] scopeSrc        —— 0-17 一个都不许改
//
// 封面来源：lib/covers.mjs（唯一实现）。这里是**只读**的一侧：动态 import + try/catch，
// 模块不在、还没导出 loadThumbs、清单读不出来，一律当成「没有封面」，报告照出。
import fs from 'node:fs';
import { TOP_N } from './model.mjs';

export const COVER_SIZE = 40;                 // 契约 §4.2：表格里的缩略图边长
const SCOPE_SRC_OK = new Set(['tag', 'guess', 'default']);

// ---------- 组装页面 ----------
export function buildPayload(model, records, meta = {}, opts = {}) {
  const m = model;
  const rows = records || m.rows;
  const covers = opts.covers instanceof Map ? opts.covers : null;
  const songs = {};
  for (const r of rows) {
    if (!songs[r.sid]) songs[r.sid] = { t: r.title, g: r.gen || '' };
  }
  // 封面只挂在「真的被打过、且有缩略图」的曲目上；属性顺序固定 t,g,c。
  if (covers && covers.size) {
    for (const sid of Object.keys(songs)) {
      const hit = covers.get(sid);
      if (hit && hit.uri) songs[sid].c = hit.uri;
    }
  }
  const recs = rows.map((r) => [
    r.t, r.sid, r.d, r.lv, r.rate, r.sc, r.g, r.rating,
    // [8] 用**当前**生效的榜池（scopeNow），不是游玩当时的 scope —— 2026-06-30 换代后
    // 一批歌换了池，明细/透视表的分类必须和 best60、谱面表一致，否则同一首歌两个分类。
    (r.scopeNow ?? r.scope) === 'pick' ? 1 : 0, r.fc ? 1 : 0, r.delay, r.hard ? 1 : 0,
    r.exc ? 1 : 0, r.combo, r.easy ? 1 : 0, r.slow, r.fast,
    { jud: r.jud, notes: r.notes, duration: r.len, off: r.offRate, miss: r.missRate,
      comboRate: r.comboRate, nps: r.nps, ex: r.ex, pb: m.dayModel.best.get(r.chart) === r },
    // [18] 分类来源也跟着走当前口径（tag 文件 > 快照烘的 tag > 启发式）
    SCOPE_SRC_OK.has(r.scopeNowSrc ?? r.scopeSrc) ? (r.scopeNowSrc ?? r.scopeSrc) : 'guess',
  ]);
  const charts = m.chartTable.map((c) => ({
    sid: c.sid, d: c.d, lv: c.lv, scope: c.scope,
    br: c.bestRate, bR: c.bestRating, bS: c.bestScore, gr: c.bestGrade,
    p: c.plays, vp: c.validPlays, in: c.inBest60,
    cut: c.cutoff, gap: c.gapToCutoff, rte: c.rateToEnter,
    sens: c.sens, bench: c.benchRate, bg: c.benchGap, pot: c.potential,
    f: c.firstDate, l: c.lastDate, ids: c.inDays, rk: c.rank,
  }));
  // 结构分解只留统计值，别把整组谱面对象也塞进页面
  const slimBreakdowns = {};
  for (const [k, list] of Object.entries(m.breakdowns)) {
    slimBreakdowns[k] = list.map((x) => ({
      key: x.key, label: x.label, n: x.n, sum: x.sum, share: x.share, avg: x.avg, avgRate: x.avgRate, avgLv: x.avgLv,
    }));
  }
  const gens = [...new Set(rows.map((r) => r.gen || '未分类'))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      fetchedAt: meta.fetchedAt || '',
      records: rows.length,
      ePlays: m.ePlays,
      charts: m.chartTable.length,
      days: m.dayModel.daily.length,
      first: m.dayModel.daily[0]?.date || '',
      last: m.dayModel.daily.at(-1)?.date || '',
      total: m.currentTotal,
      poolSize: TOP_N,
      gens,
    },
    songs, recs, charts,
    churn: m.dayModel.churn,
    habits: m.habits,
    breakdowns: slimBreakdowns,
    weakness: m.weakness,
    check: { plays: rows.length, charts: m.chartTable.length, best60: m.best60.length },
    daily: m.dayModel.daily.map(({ date, total, delta, commonTotal, pickTotal, entered, exited, newCharts, refreshed }) =>
      ({ date, total, delta, commonTotal, pickTotal, entered, exited, newCharts, refreshed })),
  };
}

// ---------- 封面：MIME / data URI ----------
// 缩略图是 PNG（lib/covers.mjs 用 sips / System.Drawing 落成 thumb/<sid>.png），
// 但「非 mac/win 复制原图」的退路可能是 JPEG，所以按字节头判定，别写死 image/jpeg。
export function mimeOf(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

export function fileToDataUri(file) {
  const buf = fs.readFileSync(file);
  if (!buf || !buf.length) return '';
  const mime = mimeOf(buf);
  if (!mime) return '';
  return 'data:' + mime + ';base64,' + buf.toString('base64');
}

function valueToUri(v) {
  if (v == null) return '';
  if (typeof v === 'string') {
    if (v.startsWith('data:')) return v;
    try { return fileToDataUri(v); } catch { return ''; }
  }
  if (typeof v !== 'object') return '';
  for (const k of ['uri', 'dataUri', 'src', 'data']) {
    const x = v[k];
    if (typeof x === 'string' && x.startsWith('data:')) return x;
  }
  const b64 = v.base64 || v.b64;
  if (typeof b64 === 'string' && b64.length > 32) {
    return 'data:' + (v.mime || v.type || 'image/png') + ';base64,' + b64.replace(/\s+/g, '');
  }
  // 清单条目 / coverIndex 条目：thumb、file 都是磁盘路径
  for (const k of ['thumb', 'file', 'path', 'abs']) {
    const x = v[k];
    if (typeof x === 'string' && x && !x.startsWith('data:')) {
      try { const uri = fileToDataUri(x); if (uri) return uri; } catch {}
    }
  }
  return '';
}

/** 把任意「sid → 缩略图」形状（Map / 数组 / 普通对象）统一成 Map<sid,{uri}>。 */
export function normalizeCoverMap(raw) {
  const out = new Map();
  if (!raw) return out;
  let source = raw;
  // lib/covers.mjs 的 loadThumbs() 返回 { bySid: Map, missing, totalBytes } —— 拆开再归一。
  if (!(source instanceof Map) && !Array.isArray(source) && typeof source === 'object') {
    for (const k of ['bySid', 'thumbs', 'covers']) {
      const v = source[k];
      if (v instanceof Map || Array.isArray(v) || (v && typeof v === 'object')) { source = v; break; }
    }
  }
  let entries;
  if (source instanceof Map) entries = [...source.entries()];
  else if (Array.isArray(source)) entries = source.map((v) => [v && (v.sid != null ? v.sid : v.id), v]);
  else if (typeof source === 'object') entries = Object.entries(source);
  else return out;
  for (const [rawSid, v] of entries) {
    const sid = rawSid == null ? '' : String(rawSid);
    if (!sid || sid === 'undefined') continue;
    try {
      const uri = valueToUri(v);
      if (uri) out.set(sid, { uri });
    } catch {}
  }
  return out;
}

// 中间态退路：lib/covers.mjs 还没有 loadThumbs() 时，按清单把 thumb 文件读成 data URI（只读）。
function coversFromIndex(idx) {
  const out = new Map();
  const by = (idx && idx.bySid) || {};
  for (const [sid, info] of Object.entries(by)) {
    const file = info && (info.thumb || info.file);
    if (!file) continue;
    try { const uri = fileToDataUri(file); if (uri) out.set(String(sid), { uri }); } catch {}
  }
  return out;
}

/**
 * 读缩略图 → Map<sid,{uri}>。
 *   opts.noCovers  → 直接空 Map（--no-covers；报告里全是占位图）
 *   任何异常（模块不在 / 没有 loadThumbs / 清单坏了 / 图片读失败）都降级成空 Map，绝不炸报告。
 * report.mjs 在 --csv-only 时压根不会调到这里。
 */
export async function loadCovers({ noCovers = false, log = null } = {}) {
  if (noCovers) return new Map();
  try {
    const mod = await import('./covers.mjs');
    if (typeof mod.loadThumbs === 'function') {
      return normalizeCoverMap(await mod.loadThumbs());
    }
    if (typeof mod.coverIndex === 'function' && typeof mod.readManifest === 'function') {
      if (log) log('封面：lib/covers.mjs 还没有 loadThumbs()，按清单直接读缩略图');
      return coversFromIndex(mod.coverIndex(mod.readManifest()));
    }
    if (log) log('封面：lib/covers.mjs 没有可用的读取接口，本次不显示封面');
  } catch (e) {
    if (log) log('封面：读取失败，按无封面处理（' + (e && e.message ? e.message : e) + '）');
  }
  return new Map();
}

// ---------- 封面：HTML ----------
const escAttr = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * 统一封面片段（report.mjs 与 report-client.js 各一份、行为一致）。
 *   coverHtml(sid, { covers, size })
 *     有图 → <img class="cover" data-cover-sid="…" width height alt="" loading="lazy" decoding="async">
 *     没图 → <span class="cover cover-empty" aria-hidden="true">♪</span>
 * 实际显示尺寸由 CSS 的 --cover-size 决定，width/height 只是占位防抖。
 *
 * 去重：Node 侧静态表**不写完整 data URI**，只留 data-cover-sid，报告底部的
 * fillCovers() 再从 window.DATA.songs[sid].c 回填。否则同一张封面会在 payload 和
 * 108 个静态 <img> 里各写一遍（实测白花 ~0.9 MB）。没有 JS 时退化成 --tint 占位块。
 */
export function coverHtml(sid, { covers = null, size = COVER_SIZE } = {}) {
  const hit = covers && sid != null ? covers.get(String(sid)) : null;
  const uri = hit && hit.uri ? hit.uri : '';
  if (uri) {
    return `<img class="cover" data-cover-sid="${escAttr(String(sid))}" width="${size}" height="${size}" alt="" loading="lazy" decoding="async">`;
  }
  return '<span class="cover cover-empty" aria-hidden="true">♪</span>';
}

/** 报告底部内联：把静态表里 <img data-cover-sid> 的 src 从 payload 里补上（省掉重复的 base64）。 */
export const COVER_FILL_JS = `(function fillCovers(){
  var S = (window.DATA && window.DATA.songs) || {};
  Array.prototype.forEach.call(document.querySelectorAll('img[data-cover-sid]'), function (img) {
    var song = S[img.getAttribute('data-cover-sid')];
    if (song && song.c) img.src = song.c; else img.className += ' cv-miss';
  });
})();`;

/** 表格里的「封面 + 曲名」两列布局；titleHtml 已经过调用方的转义/包装。 */
export function songCell(sid, titleHtml, { covers = null, size = COVER_SIZE } = {}) {
  return `<span class="song-cell">${coverHtml(sid, { covers, size })}<span>${titleHtml}</span></span>`;
}

/** 报告底部自检行用：X=有缩略图的曲目数，Y=payload 里的曲目数。 */
export function coverStats(payload) {
  const songs = (payload && payload.songs) || {};
  const sids = Object.keys(songs);
  let withCover = 0;
  for (const sid of sids) if (songs[sid] && songs[sid].c) withCover += 1;
  return { withCover, songs: sids.length };
}
