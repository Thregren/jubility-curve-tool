// 共享计算层：把「一份游玩记录快照」算成 chart.mjs / pivot.mjs / report.mjs 都认的模型。
//
// 口径都在这里，别再往各脚本里抄第二份：
//   - 游玩日 = UTC+8 的 00:00 为界（实测所有记录都落在 13:00–21:59，没有跨零点的局）
//   - 单曲 jubility = 服务端 rating；缺了才按 lv*12.5*rate/99 本地复算（误差 ≤0.1）
//   - best60 = COMMON 前 30 + PICK UP 前 30 的合计（服务端口径）
//   - 成绩段 = 由分数反推（实测：1=E 2=D 3=C 4=B 5=A 6=S 7=SS 8=SSS 9=EXC，见 gradeOf）
//   - E 成绩（含 0 分）单独计数，计算模型使用 D 及以上的记录。
//
// 分类（scope）口径见 docs/dev-contract-v1.2.md §1：
//   - 权威分类来自 data/song-tags.json（capture 截包），来源记 `tag`
//   - 兜底是启发式（songs-meta.json 的 gen/unlock + 99 段 + 分界日），来源记 `guess`
//   - 连 meta 都没有 → common，来源记 `default`
//
// ★ 服务器是**按「被评估的那一天」生效的口径**算 jubility 的，不是按「这一局什么时候打的」。
//   2026-06-30 官方把第一期「解禁I」曲目从 PICK UP 转为 COMMON 并重算 jubility，所以
//   历史最佳是 6-30 之前打出来的那些解禁I谱面，今天必须算 COMMON（旧实现按游玩日期算成
//   PICK UP，两池装错歌，合计差 +62.5，正是用户报的「jubility 算错」）。见 scopeAt / scopeAtChart。
//
// 这一层只做纯计算，不读命令行、不写文件、不打印。
// （唯一例外：`node lib/model.mjs` 走到文件底部的自检入口，那里才 dynamic import fs。）

import { pathToFileURL } from 'node:url';   // 只用来判断「是不是被直接执行」，不读任何文件
import { loadTags } from './song-tags.mjs';

export const TZ_MS = 8 * 3600 * 1000;
export const TOP_N = 30;                 // 每个分类各取前 30 张谱面
export const CUT_DATE = '2026-06-30';    // PICK UP 判定换规则的分界（二期跑图开始）
// 同一个分界日的 unix 秒；和 fetch.mjs 的 BOUND 必须一致（UTC+8 零点）
export const BOUND_TS = Date.parse(CUT_DATE + 'T00:00:00+08:00') / 1000;
// 同一个边界的契约名（2026-06-30T00:00+08:00 = 1782748800）
export const SCOPE_BOUND_TS = 1782748800;
export const DIFF_NAME = { 1: 'BASIC', 2: 'ADVANCED', 3: 'EXTREME' };
export const DOW_CN = ['日', '一', '二', '三', '四', '五', '六'];

// 成绩段：jubeat 的分数线，实测快照里每个 g 的分数区间都严格落在自己的档内，
// 且 g=2(D) 一条都没有、g=9 全是 1,000,000 —— 说明 9 就是 EXC（全 PERFECT）。
export const GRADE_TABLE = [
  { g: 1, code: 'E',   label: 'E（<50 万）',      min: 0,       max: 499999 },
  { g: 2, code: 'D',   label: 'D（50–69 万）',    min: 500000,  max: 699999 },
  { g: 3, code: 'C',   label: 'C（70–79 万）',    min: 700000,  max: 799999 },
  { g: 4, code: 'B',   label: 'B（80–84 万）',    min: 800000,  max: 849999 },
  { g: 5, code: 'A',   label: 'A（85–89 万）',    min: 850000,  max: 899999 },
  { g: 6, code: 'S',   label: 'S（90–94 万）',    min: 900000,  max: 949999 },
  { g: 7, code: 'SS',  label: 'SS（95–97 万）',   min: 950000,  max: 979999 },
  { g: 8, code: 'SSS', label: 'SSS（98 万+）',    min: 980000,  max: 999999 },
  { g: 9, code: 'EXC', label: 'EXC（满点）',      min: 1000000, max: 1000000 },
];

// 定数分档：给「结构变化」和透视表用，比逐个小数值好读
export const LV_BANDS = [
  { key: 'a', label: '≤7',     test: (lv) => lv <= 7 },
  { key: 'b', label: '8 – 8.9', test: (lv) => lv > 7 && lv < 9 },
  { key: 'c', label: '9 – 9.9', test: (lv) => lv >= 9 && lv < 10 },
  { key: 'd', label: '≥10',    test: (lv) => lv >= 10 },
];

const pad2 = (n) => String(n).padStart(2, '0');

export function dayOf(t) {
  return new Date(t * 1000 + TZ_MS).toISOString().slice(0, 10);
}
export function monthOf(t) {
  return dayOf(t).slice(0, 7);
}
export function hourOf(t) {
  return new Date(t * 1000 + TZ_MS).getUTCHours();
}
export function dowOf(t) {
  return new Date(t * 1000 + TZ_MS).getUTCDay();
}
// 周一为一周之始，标签写成 2026-W07 这种
export function weekOf(t) {
  const d = new Date(t * 1000 + TZ_MS);
  const day = (d.getUTCDay() + 6) % 7;
  const thu = new Date(d.getTime() - day * 86400000 + 3 * 86400000);
  const jan1 = Date.UTC(thu.getUTCFullYear(), 0, 1);
  const week = Math.floor((thu.getTime() - jan1) / (7 * 86400000)) + 1;
  return thu.getUTCFullYear() + '-W' + pad2(week);
}
export function lvBand(lv) {
  const b = LV_BANDS.find((x) => x.test(Number(lv)));
  return b ? b.label : String(lv);
}

export function gradeOf(score) {
  const s = Number(score) || 0;
  const g = GRADE_TABLE.find((x) => s >= x.min && s <= x.max) || GRADE_TABLE[0];
  return g;
}

// 0 分记录是「未完成 / 秒退 / 没打出一个音符」的占位成绩：服务端也把它标成 g=1，
// 但它不是玩家认知里的 E 级成绩（E 是 1–499,999 分）。统计时必须和真正的 E 级分开：
// 0 分单独计 zeroPlays，E 级只算有正分的 g=1 / 1–499,999 分记录。
export function isZeroPlay(record) {
  if (!record) return false;
  const rawScore = record.sc ?? record.score;
  if (rawScore == null || rawScore === '') return false;
  return Number(rawScore) === 0;
}

export function isEPlay(record) {
  if (!record || isZeroPlay(record)) return false;
  const grade = record.g ?? record.grade;
  if (Number(grade) === 1 || String(grade ?? '').trim().toUpperCase() === 'E') return true;
  const rawScore = record.sc ?? record.score;
  if (rawScore == null || rawScore === '') return false;
  const score = Number(rawScore);
  return score >= 1 && score <= GRADE_TABLE[0].max;
}

export function splitEPlays(plays) {
  const records = [];
  let ePlays = 0;
  let zeroPlays = 0;
  for (const play of plays) {
    if (isZeroPlay(play)) zeroPlays++;
    else if (isEPlay(play)) ePlays++;
    else records.push(play);
  }
  return { records, ePlays, zeroPlays };
}

// 单曲 jubility：lv × 12.5 × rate/99，**四舍五入**到 0.1。
// 曾经写成 floor（README 旧口径说「第 3 位起舍去」），实测是错的：
// data/records.json 里 1145 条服务端 rating，round 全部相等；floor 有 512 条低 0.1。
// 内层的 Math.round(v*10*1e6)/1e6 是浮点噪声保护（先把 v*10 抹到 1e-7，再做 0.1 取整）。
export function ratingOf(lv, rate) {
  const v = (Number(lv) * 12.5 * Number(rate)) / 99;
  return Math.round(Math.round(v * 10 * 1e6) / 1e6) / 10;
}
// 反解：想拿到 target 的单曲值，达成率至少要多少。
// ratingOf 是四舍五入，所以「刚好到 target」不够 —— 只要 v ≥ target-0.05 就会进位到 target，
// 于是最少需要的达成率是「解析解 − 半格」，再加 1e-6 的单曲值余量，防止浮点噪声把边界翻到下一档。
// （曾按 floor 写成纯解析解：floor 下 v=target 恰好够，round 下要的是半格之前。）
export function rateForRating(lv, target) {
  if (!lv) return 0;
  const half = 0.05;              // 0.1 一档的一半
  const eps = 1e-6;               // 单曲值尺度上的余量（远大于浮点误差，远小于半格）
  return ((Number(target) - half + eps) * 99) / (Number(lv) * 12.5);
}
// 达成率每 +1%，单曲值涨多少（定数越高越值钱，这条是「最该练哪首」的排序依据）
export function sensitivity(lv) {
  return (Number(lv) * 12.5) / 99;
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;

// ---------- 读数据 ----------

// 曲名/世代：data/songs-meta.json（本地曲库导的）优先，缺的用 covers/pics.json 兜
// （pics.json 有 469 首，快照里 309 首全都能覆盖到 gen）
export function loadMeta(dir, { fs, path } = {}) {
  const out = {};
  const files = [path.join(dir, 'data', 'songs-meta.json'), path.join(dir, 'covers', 'pics.json')];
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const [sid, v] of Object.entries(j)) {
      const cur = out[sid] || {};
      out[sid] = {
        title: cur.title || v.title || v.name || '',
        artist: cur.artist || v.artist || '',
        gen: cur.gen || v.gen || '',
        unlock: cur.unlock || v.unlock || '',   // 启发式 scope 要用（songs-meta 才有）
        pic: cur.pic || v.pic || '',
      };
    }
  }
  // 附属数据挂在 meta 上：非枚举属性，Object.keys/entries/展开都看不见，
  // 既不会污染「sid → 曲目信息」这张表，report/chart/poster 也不用改就能拿到。
  //   __tags   权威分类（data/song-tags.json）→ 模型按 tag 分池
  //   __rating 服务器榜单（rating_info）→ reconcile / ruleCheck
  //   __fetch  fetch-meta（没有 rating_info 时的 jubility 兜底）
  const attach = (key, value) => {
    if (value) Object.defineProperty(out, key, { value, enumerable: false, configurable: true });
  };
  attach('__tags', loadTags(path.join(dir, 'data', 'song-tags.json')));
  attach('__rating', loadRatingInfo(dir, { fs, path }));
  attach('__fetch', loadFetchMeta(path.join(dir, 'data'), { fs, path }));
  return out;
}

// 服务器榜单（rating_info）：list_common / list_pickup 各 30 张 + rating_value（服务器 TOTAL jubility）。
// fetch 会写 data/rating-info.json；截包预览版在 data/capture/rating/rating_info.json。两个都认。
// 容错：文件不存在 / 坏 JSON / 结构不对 → null。
export const RATING_INFO_PATHS = ['data/rating-info.json', 'data/capture/rating/rating_info.json', 'data/capture/rating/rating-info.json'];

export function loadRatingInfo(target, { fs, path } = {}) {
  if (!target) return null;
  const cands = [];
  let isDir = false;
  try { isDir = fs.statSync(target).isDirectory(); } catch { return null; }
  if (isDir) {
    for (const rel of RATING_INFO_PATHS) cands.push(path.join(target, rel));
  } else {
    cands.push(target);
  }
  for (const file of cands) {
    let j, mtime = null;
    try {
      j = JSON.parse(fs.readFileSync(file, 'utf8'));
      try { mtime = fs.statSync(file).mtime.toISOString(); } catch { /* 没 mtime 也无所谓 */ }
    } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const norm = (list) => (Array.isArray(list) ? list : []).map((x) => ({
      sid: String(x && (x.songId ?? x.sid ?? x.id)),
      d: Number(x && (x.diff ?? x.d)),
      rating: Number(x && x.rating),
      title: (x && (x.name ?? x.title)) || '',
      artist: (x && x.artist) || '',
      pic: (x && x.pic) || '',
      hard: !!(x && x.isHard),
      chart: String(x && (x.songId ?? x.sid ?? x.id)) + '_' + Number(x && (x.diff ?? x.d)),
    })).filter((x) => x.sid && x.sid !== 'undefined' && Number.isFinite(x.d));
    const common = norm(j.list_common ?? j.common ?? j.listCommon);
    const pickup = norm(j.list_pickup ?? j.pickup ?? j.listPickup);
    const value = Number(j.rating_value ?? j.ratingValue ?? j.jubility);
    if (!common.length && !pickup.length && !Number.isFinite(value)) continue;
    return {
      common, pickup,
      ratingValue: Number.isFinite(value) ? value : null,
      ratingName: j.rating_name ?? j.ratingName ?? null,
      ratingLv: j.rating_lv ?? j.ratingLv ?? null,
      nextRating: j.next_rating_value ?? null,
      at: mtime,
      file,
    };
  }
  return null;
}

// 服务器自己算的 jubility（data/fetch-meta.json 的 jubilityServer + songNum 当期曲池大小）。
// 定义和本地 best60 不一样，见 algorithmNotes；这里只负责把两个数字摆在一起。
// 容错：文件不存在 / 坏 JSON / 没有 jubilityServer → null。
export function loadFetchMeta(target, { fs, path } = {}) {
  if (!target) return null;
  let file = target;
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'fetch-meta.json');
  } catch { return null; }
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  // 数字可能是 number / "5300.9" / "5,300.9" / {value:5300.9} —— 都吃
  const num = (v) => {
    if (v == null) return null;
    if (typeof v === 'object') return num(v.value ?? v.jubility ?? v.total ?? v.score);
    const n = Number(String(v).replace(/[^\d.+\-eE]/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  const server = num(j.jubilityServer ?? j.serverJubility ?? j.jubility);
  if (server == null) return null;
  return {
    server: round1(server),
    songNum: num(j.songNum ?? j.songCount ?? j.songs),
    at: j.jubilityAt || j.fetchedAt || j.at || null,
    file,
  };
}

// meta 里到底有没有「够判定」的信息：只有 songs-meta.json 会带 gen；pics.json 只补图。
// 没有的话启发式无从下手，那条记录的来源应当算 'default' 而不是 'guess'（契约 §1.2 第 3 级）。
export function hasMetaOf(meta, sid) {
  const m = (meta && meta[sid]) || null;
  return !!(m && (m.gen || m.unlock));
}

// 启发式 scope（不含 tag）：给一天的时间戳，返回**那一天生效**的口径。
//   1. 99 段（二期新曲库 id 以 99 开头）→ pick
//   2. 音乐魔方 / Ave.（本代曲库）→ pick
//   3. 2026-06-30 之前：解禁I 系列算 pick，其余 common
//   4. 2026-06-30 起：解禁II 系列算 pick，其余 common（解禁I 在这一天转成 COMMON）
// dayTs 传 Infinity / 不传 = 用当前（最新）生效的口径。
export function heuristicScope(meta, sid, dayTs) {
  const key = String(sid);
  if (key.startsWith('99')) return 'pick';
  const m = (meta && meta[key]) || {};
  const g = m.gen || '';
  const u = m.unlock || '';
  if (g === '音乐魔方' || g === 'Ave.') return 'pick';
  if (Number(dayTs) < SCOPE_BOUND_TS) return u.startsWith('解禁I ') ? 'pick' : 'common';
  return u.startsWith('解禁II ') ? 'pick' : 'common';
}

// epoch 感知的分类口径（契约 §1.2 + 2026-06-30 换代）：
//   tags.items[sid].scope 优先，其次启发式。**dayTs 是「被评估的那一天」，不是游玩时间**。
// 和 fetch 侧同名同义（lib/crawl.mjs 将来会同步这条规则，包括 99 段）。
export function scopeAt(meta, tags, sid, dayTs) {
  const key = String(sid);
  const items = tags && tags.items && typeof tags.items === 'object' ? tags.items : null;
  const it = items ? items[key] : null;
  if (it) {
    const s = typeof it === 'string' ? it : it.scope;
    if (s === 'common' || s === 'pick') return s;
  }
  return heuristicScope(meta, key, dayTs);
}

// 难度级覆盖：tags.items[sid].charts[d] 优先于整首歌的 scope（capture 偶尔只拿到单难度）。
export function scopeAtChart(meta, tags, sid, d, dayTs) {
  const key = String(sid);
  const items = tags && tags.items && typeof tags.items === 'object' ? tags.items : null;
  const it = items ? items[key] : null;
  if (it && typeof it === 'object' && it.charts) {
    const c = it.charts[String(d)];
    const s = typeof c === 'string' ? c : (c && c.scope);
    if (s === 'common' || s === 'pick') return s;
  }
  return scopeAt(meta, tags, key, dayTs);
}

// 这条（sid, d）的分类来源：tag / guess / default（契约 §1.2/§1.3）
export function scopeSrcAt(meta, tags, sid, d) {
  const key = String(sid);
  const items = tags && tags.items && typeof tags.items === 'object' ? tags.items : null;
  const it = items ? items[key] : null;
  if (it) {
    if (d != null && typeof it === 'object' && it.charts) {
      const c = it.charts[String(d)];
      const s = typeof c === 'string' ? c : (c && c.scope);
      if (s === 'common' || s === 'pick') return 'tag';
    }
    const s = typeof it === 'string' ? it : it.scope;
    if (s === 'common' || s === 'pick') return 'tag';
  }
  if (key.startsWith('99')) return 'guess';
  return hasMetaOf(meta, key) ? 'guess' : 'default';
}

// 一张谱面在 dayTs 那天的口径取值，优先级：tag 文件 → 快照里烘着的 tag（baked）→ 启发式。
// baked 给 null 表示这条记录本来就不是 tag 来源。
export function chartScopeAt(meta, tags, sid, d, baked, dayTs) {
  const key = String(sid);
  const it = tags && tags.items && tags.items[key];
  if (it) return scopeAtChart(meta, tags, key, d, dayTs);
  if (baked === 'common' || baked === 'pick') return baked;
  return heuristicScope(meta, key, dayTs);
}

// 旧名字（按时间判的启发式），保留给外部调用；语义 = heuristicScope
export function guessScopeOf(meta, sid, t) {
  return heuristicScope(meta, sid, t);
}

// 「某一天的日界」unix 秒（UTC+8 零点）——buildDaily 用它取当天生效的口径
export function dayStartTs(date) {
  return Date.parse(String(date) + 'T00:00:00+08:00') / 1000;
}

// 把原始快照规整成统一的行；缺 lv/rate 的记录直接丢（画不了也统计不了）
export function normalize(raw, meta = {}) {
  const out = [];
  for (const r of raw) {
    if (r.lv == null || r.rate == null) continue;
    const t = Number(r.t);
    const d = Number(r.d);
    const sid = String(r.sid);
    const m = meta[sid] || {};
    const grade = gradeOf(r.sc);
    const sc = Number(r.sc) || 0;
    // scope/scopeSrc：快照里烘着的**游玩当时**的口径（provenance，不再直接用于分池）
    // 老快照（v1.1 及以前）没有 scopeSrc —— 它们的 scope 就是启发式算的，按 guess 计。
    const scopeSrc = r.scopeSrc === 'tag' || r.scopeSrc === 'guess' || r.scopeSrc === 'default'
      ? r.scopeSrc : 'guess';
    const bakedScope = r.scope === 'pick' || r.scope === 'common' ? r.scope : null;
    const tags = (meta && meta.__tags) || null;
    // scopeNow = 现在这一刻生效的口径（tag 文件 > 快照里烘的 tag > 启发式），透视/记录列表用
    const scopeNow = chartScopeAt(meta, tags, sid, d, scopeSrc === 'tag' ? bakedScope : null, Infinity);
    const scopeNowSrc = (scopeSrc === 'tag' && !(tags && tags.items && tags.items[sid]))
      ? 'tag' : scopeSrcAt(meta, tags, sid, d);
    // guessScope = **不含 tag** 的启发式在当前口径下的值；scopeAudit 的「退回启发式」对比靠它
    const guessScope = heuristicScope(meta, sid, Infinity);
    const guessSrc = (String(sid).startsWith('99') || hasMetaOf(meta, sid)) ? 'guess' : 'default';
    out.push({
      t, sid, d,
      lv: Number(r.lv),
      rate: Number(r.rate),
      sc,
      g: isEPlay(r) ? 1 : Number(r.g) || grade.g,
      valid: sc > 0,
      rating: r.rating == null ? ratingOf(r.lv, r.rate) : Number(r.rating),
      notes: r.notes == null ? null : Number(r.notes),
      len: r.len == null ? null : Number(r.len),
      radar: r.radar || null,
      pic: r.pic || m.pic || '',
      // 判定/FC 是「重抓一次才有的」字段，没有就是 undefined，模板里用可选方式取
      hard: r.hard === 1 || r.hard === true,        // musicDetail.isHard
      easy: r.easy === 1 || r.easy === true,        // song_score.easyMode
      exc: r.exc === 1 || r.exc === true,           // isExc
      combo: r.combo == null ? null : Number(r.combo),
      fail: r.clear === 0,                         // 没通关
      marker: r.marker == null ? null : Number(r.marker),
      fc: r.fc === 1 || r.fc === true,
      cleared: r.clear === 0 ? false : true,
      ex: r.ex == null ? null : Number(r.ex),
      jud: r.jud || null,
      fast: r.fast == null ? null : Number(r.fast),
      slow: r.slow == null ? null : Number(r.slow),
      // 从判定计数派生的质量指标（jud 只在重抓过的快照里有）
      ...(() => {
        const j = r.jud || null;
        const total = j ? (Number(j.p) || 0) + (Number(j.g) || 0) + (Number(j.gd) || 0) + (Number(j.po) || 0) + (Number(j.ms) || 0) : 0;
        const notes = r.notes == null ? null : Number(r.notes);
        return {
          judTotal: total || null,
          // 「非 PERFECT 率」：GREAT/GOOD/POOR 占全部判定的比例，越低越准
          offRate: total ? ((Number(j.g) || 0) + (Number(j.gd) || 0) + (Number(j.po) || 0)) / total : null,
          missRate: total ? (Number(j.ms) || 0) / total : null,
          // 连击率：最大连击 / 物量；密度：每秒物量
          comboRate: (r.combo != null && notes) ? Math.min(1, Number(r.combo) / notes) : null,
          nps: (notes && r.len) ? notes / Number(r.len) : null,
          // 快慢偏向：FAST 多于 SLOW 就是打得偏早
          fastBias: (r.fast != null && r.slow != null && (Number(r.fast) + Number(r.slow)) > 0)
            ? (Number(r.fast) - Number(r.slow)) / (Number(r.fast) + Number(r.slow)) : null,
        };
      })(),
      // 判定延迟（ms，来自 song_score.judgeErrors；接口里是数组，取平均）
      // 老快照没有这个字段、或这一局的数组是空的 → null（不能当 0 拉低平均）
      delay: (() => {
        const e = r.err;
        if (e == null) return null;
        if (Array.isArray(e)) {
          const v = e.map(Number).filter((x) => Number.isFinite(x));
          return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
        }
        const n = Number(e);
        return Number.isFinite(n) ? n : null;
      })(),
      title: m.title || r.title || r.name || sid,
      artist: m.artist || r.artist || '',
      gen: m.gen || '',
      scope: r.scope === 'pick' ? 'pick' : 'common',
      scopeSrc,
      guessScope,
      guessSrc,
      // 现在这一刻生效的口径（tag 文件 > 快照烘的 tag > 启发式）——分组/透视/记录列表用这个
      scopeNow,
      scopeNowSrc,
      chart: sid + '_' + d,
      date: dayOf(t),
      month: monthOf(t),
      week: weekOf(t),
      hour: hourOf(t),
      dow: dowOf(t),
      gradeCode: grade.code,
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

// ---------- best60 ----------

// 分类取值：默认直接读行上的 scope；scopeAudit 要「全部退回启发式」时换成 r => r.guessScope，
// 这样 best60 只有一份实现，不会出现两套口径跑偏。
export const scopeOfRow = (r) => r.scope;

function pickTop(pool, scope, n = TOP_N, scopeOf = scopeOfRow) {
  return pool.filter((r) => scopeOf(r) === scope)
    .sort((a, b) => b.rating - a.rating || a.t - b.t)
    .slice(0, n);
}

// 按天推进：先累积当天的个人最佳，再算当天的 best60。
// 返回每天的详细序列（游玩次数、构成、门槛线、进榜/出榜），以及最终 60 张谱面。
//
// **按天生效**：第 D 天的榜池归属 = scopeOf(r, D 的日界)，不是 scopeOf(r, 这局的游玩时间)。
// 服务器就是这么算的 —— 2026-06-30 解禁I 转 common，那天的曲线会出现一次真实回落。
// 最终榜（finalCommon/finalPick/finalTotal）用 scopeOf(r, Infinity) = 当前最新口径。
// opts.scopeOf(r, dayTs) 默认忽略 dayTs、直接读 r.scope（只为兼容老调用）。
export function buildDaily(rows, { scopeOf = scopeOfRow } = {}) {
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.date)) byDay.set(r.date, []);
    byDay.get(r.date).push(r);
  }
  const dates = [...byDay.keys()].sort();
  const best = new Map();          // chart -> 最好的一次
  const firstBestDay = new Map();  // chart -> 第一次成为个人最佳的日子（近似「首打」）
  const inDays = new Map();        // chart -> 在榜天数
  const daily = [];
  const churn = [];
  let prevMembers = new Set();

  for (const date of dates) {
    const dayRows = byDay.get(date).slice().sort((a, b) => a.t - b.t);
    let refreshed = 0;
    for (const r of dayRows) {
      if (!r.valid) continue;                       // 0 分记录不产生个人最佳
      const cur = best.get(r.chart);
      if (!cur) { firstBestDay.set(r.chart, date); }
      if (!cur || r.rating > cur.rating || (r.rating === cur.rating && r.rate > cur.rate)) {
        if (cur && r.rating > cur.rating) refreshed++;
        best.set(r.chart, r);
      }
    }
    const pool = [...best.values()];
    const dayTs = dayStartTs(date);
    const common = pickTop(pool, 'common', TOP_N, (r) => scopeOf(r, dayTs));
    const pick = pickTop(pool, 'pick', TOP_N, (r) => scopeOf(r, dayTs));
    const chosen = [...common, ...pick];
    const members = chosen.map((r) => r.chart);
    const memberSet = new Set(members);
    for (const k of memberSet) inDays.set(k, (inDays.get(k) || 0) + 1);

    const entered = [...memberSet].filter((k) => !prevMembers.has(k));
    const exited = [...prevMembers].filter((k) => !memberSet.has(k));
    if (daily.length) {
      churn.push({
        date, entered, exited,
        enteredNames: entered.map((k) => best.get(k)).map((r) => r.title + ' ' + DIFF_NAME[r.d]),
        exitedNames: exited.map((k) => best.get(k)).map((r) => r.title + ' ' + DIFF_NAME[r.d]),
      });
    }
    prevMembers = memberSet;

    const total = round1(chosen.reduce((s, r) => s + r.rating, 0));
    const bands = {};
    for (const r of chosen) bands[lvBand(r.lv)] = (bands[lvBand(r.lv)] || 0) + 1;
    const withDelay = dayRows.filter((r) => r.delay != null && Number.isFinite(r.delay));
    const withFast = dayRows.filter((r) => r.fast != null && Number.isFinite(r.fast));
    daily.push({
      date,
      hardPlays: dayRows.filter((r) => r.hard).length,
      easyPlays: dayRows.filter((r) => r.easy).length,
      fcPlays: dayRows.filter((r) => r.fc).length,
      excPlays: dayRows.filter((r) => r.exc).length,
      offRate: (() => {
        const v = dayRows.filter((r) => r.offRate != null);
        return v.length ? Math.round(v.reduce((s2, r) => s2 + r.offRate, 0) / v.length * 10000) / 10000 : null;
      })(),
      fastSum: dayRows.reduce((s2, r) => s2 + (r.fast || 0), 0),
      slowSum: dayRows.reduce((s2, r) => s2 + (r.slow || 0), 0),
      delayN: withDelay.length,
      delayAvg: withDelay.length ? round2(mean(withDelay.map((r) => r.delay))) : null,
      // 按难度拆开：哪一档在抢拍，一眼能看出来
      delayByDiff: (() => {
        const out = {};
        for (const d of [1, 2, 3]) {
          const v = withDelay.filter((r) => r.d === d).map((r) => r.delay);
          out[d] = v.length ? { n: v.length, avg: round2(mean(v)) } : null;
        }
        return out;
      })(),
      fastAvg: withFast.length ? round1(mean(withFast.map((r) => r.fast))) : null,
      total,
      commonTotal: round1(common.reduce((s, r) => s + r.rating, 0)),
      pickTotal: round1(pick.reduce((s, r) => s + r.rating, 0)),
      plays: dayRows.length,
      validPlays: dayRows.filter((r) => r.valid).length,
      charts: new Set(dayRows.map((r) => r.chart)).size,
      songs: new Set(dayRows.map((r) => r.sid)).size,
      refreshed,
      newCharts: new Set(dayRows.filter((r) => r.valid && firstBestDay.get(r.chart) === date).map((r) => r.chart)).size,
      avgRate: chosen.length ? round2(mean(chosen.map((r) => r.rate))) : 0,
      dayAvgRate: round2(mean(dayRows.filter((r) => r.valid).map((r) => r.rate))),
      cutoff: chosen.length ? round1(Math.min(...chosen.map((r) => r.rating))) : 0,
      cutoffCommon: common.length === TOP_N ? round1(common[common.length - 1].rating) : 0,
      cutoffPick: pick.length === TOP_N ? round1(pick[pick.length - 1].rating) : 0,
      meanLv: chosen.length ? round2(mean(chosen.map((r) => r.lv))) : 0,
      maxSingle: chosen.length ? round1(Math.max(...chosen.map((r) => r.rating))) : 0,
      bands,
      members: memberSet.size,
      entered: entered.length,
      exited: exited.length,
    });
  }

  // 累积增量
  let prev = null;
  for (const d of daily) {
    d.delta = prev === null ? 0 : round1(d.total - prev);
    prev = d.total;
  }

  const finalPool = [...best.values()];
  const finalCommon = pickTop(finalPool, 'common', TOP_N, (r) => scopeOf(r, Infinity));
  const finalPick = pickTop(finalPool, 'pick', TOP_N, (r) => scopeOf(r, Infinity));
  const finalMembers = [...finalCommon, ...finalPick].map((r) => r.chart);
  const names = new Map(finalPool.map((r) => [r.chart, r]));
  const total = round1([...finalCommon, ...finalPick].reduce((s, r) => s + r.rating, 0));

  return {
    daily,
    churn,
    inDays,
    firstBestDay,
    finalTotal: total,
    finalCommon,
    finalPick,
    finalMembers,
    best,          // chart -> 最佳的一次
    dates,
  };
}

// ---------- 谱面级：个人最佳 + 差距 + 潜力 ----------

// 同定数基准：同一 lv 下你的最佳达成率中位数 —— 「这个定数我大概能打到多少」的参照线。
// 只在同定数至少 minSample 张谱面时才算（样本太少的中位数不可信）。
function medianOf(list) {
  const s = list.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// 按「定数」取中位（不分难度）。图上那条参考线用它，也用于粗略对照。
export function levelBenchmark(bestMap, { minSample = 3 } = {}) {
  const byLv = new Map();
  for (const r of bestMap.values()) {
    if (!r.valid) continue;                         // 0 分的谱面不进基准
    if (!byLv.has(r.lv)) byLv.set(r.lv, []);
    byLv.get(r.lv).push(r.rate);
  }
  const out = new Map();
  for (const [lv, list] of byLv) {
    if (list.length < minSample) continue;
    out.set(lv, medianOf(list));
  }
  return out;
}

// 潜力/基准差用的基准：优先「定数 × 难度」这一格的中位（同一档里 BASIC 的达成率天然比
// EXTREME 高，混在一起会把 EXT 的潜力算虚），样本不足再退回同定数中位。
export function chartBenchmark(bestMap, { minSample = 3 } = {}) {
  const byCell = new Map();
  const byLv = new Map();
  const push = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  for (const r of bestMap.values()) {
    if (!r.valid) continue;
    push(byCell, r.lv + '|' + r.d, r.rate);
    push(byLv, r.lv, r.rate);
  }
  const cellMed = new Map();
  for (const [k, list] of byCell) if (list.length >= minSample) cellMed.set(k, medianOf(list));
  const lvMed = new Map();
  for (const [k, list] of byLv) if (list.length >= minSample) lvMed.set(k, medianOf(list));
  return function benchOf(lv, d) {
    const cell = cellMed.get(lv + '|' + d);
    if (cell != null) return cell;
    const lvOnly = lvMed.get(lv);
    return lvOnly == null ? null : lvOnly;
  };
}

// 每张谱面（曲目×难度）一行：最佳成绩、次数、首打/最近、是否在榜、距入榜差多少、
// 同定数基准差、每 +1% 达成率值多少、按基准能挖出多少潜力。
// opts.scopeOf(chartLike) → 该谱面**当前**的池子（默认读 probe.scope）
// opts.scopeSrcOf / opts.guessOf → 来源与「纯启发式会是什么」，给 scopeAudit 用
export function buildChartTable(rows, dayModel, benchOf = null, { scopeOf = null, scopeSrcOf = null, guessOf = null } = {}) {
  const benchAt = typeof benchOf === 'function' ? benchOf : chartBenchmark(dayModel.best);
  const byChart = new Map();
  for (const r of rows) {
    if (!byChart.has(r.chart)) byChart.set(r.chart, []);
    byChart.get(r.chart).push(r);
  }
  // 只有 0 分记录的谱面：留着（说明你摸过），但不参与最佳/基准/潜力
  const validOnly = new Map([...byChart].map(([k, list]) => [k, list.filter((r) => r.valid)]));
  const memberSet = new Set(dayModel.finalMembers);
  const cutoffCommon = dayModel.finalCommon.length === TOP_N
    ? dayModel.finalCommon[dayModel.finalCommon.length - 1].rating : 0;
  const cutoffPick = dayModel.finalPick.length === TOP_N
    ? dayModel.finalPick[dayModel.finalPick.length - 1].rating : 0;

  const out = [];
  for (const [chart, list] of byChart) {
    const good = validOnly.get(chart);
    const best = good.length ? dayModel.best.get(chart) : null;
    const probe = best || list[0];
    const first = list[0];
    const last = list[list.length - 1];
    const rates = (good.length ? good : list).map((r) => r.rate);
    const bm = benchAt(probe.lv, probe.d);
    const chartScope = scopeOf ? scopeOf(probe) : probe.scope;
    const cutoff = chartScope === 'pick' ? cutoffPick : cutoffCommon;
    const bestRating = best ? best.rating : 0;
    const gapToCutoff = cutoff && best ? round1(cutoff - bestRating) : 0;
    const benchRate = bm == null ? null : round2(bm);
    // 潜力：如果这张打到「同定数基准」水平能涨多少（已经超过基准就不再算潜力）
    const potentialRate = bm == null || !best ? 0 : Math.max(0, bm - best.rate);
    const potential = round1(potentialRate * sensitivity(probe.lv));
    const plays = list.length;
    const spanDays = Math.max(1, Math.round((last.t - first.t) / 86400));
    out.push({
      chart, sid: probe.sid, d: probe.d,
      diffName: DIFF_NAME[probe.d],
      lv: probe.lv,
      title: probe.title,
      artist: probe.artist,
      gen: probe.gen,
      scope: chartScope,
      // scope 的来源，以及「如果完全按启发式算会是什么」
      scopeSrc: scopeSrcOf ? scopeSrcOf(probe) : (probe.scopeNowSrc || probe.scopeSrc || 'guess'),
      guessScope: guessOf ? guessOf(probe) : (probe.guessScope || chartScope),
      guessSrc: probe.guessSrc || 'guess',
      valid: !!best,
      bestRate: best ? round2(best.rate) : 0,
      bestRating: round1(bestRating),
      bestScore: best ? best.sc : 0,
      bestGrade: best ? gradeOf(best.sc).code : '—',
      notes: probe.notes,
      len: probe.len,
      radar: probe.radar,
      offRate: best && best.offRate != null ? Math.round(best.offRate * 10000) / 10000 : null,
      missRate: best && best.missRate != null ? Math.round(best.missRate * 10000) / 10000 : null,
      comboRate: best && best.comboRate != null ? Math.round(best.comboRate * 10000) / 10000 : null,
      nps: best && best.nps != null ? Math.round(best.nps * 100) / 100 : null,
      delayAvg: (() => {
        const d = (good.length ? good : list).filter((r) => r.delay != null && Number.isFinite(r.delay));
        return d.length ? round2(mean(d.map((r) => r.delay))) : null;
      })(),
      plays,
      validPlays: good.length,
      firstDate: first.date,
      lastDate: last.date,
      firstT: first.t,
      lastT: last.t,
      avgRate: round2(mean(rates)),
      minRate: round2(Math.min(...rates)),
      improve: best ? round2(best.rate - Math.min(...rates)) : 0,
      // 每局平均涨多少（练得有效不有效）
      gainPerPlay: plays > 1 && best ? round2((best.rate - Math.min(...rates)) / (plays - 1)) : 0,
      inBest60: memberSet.has(chart),
      cutoff, gapToCutoff,
      // 反解出来的达成率**向上**取到 0.01：这是「至少要打到多少」，四舍五入会把它压到门槛以下，
      // 按这个数打反而拿不到 target（实测 round2 时 500 张里有 315 张反算回去少 0.1）。
      rateToEnter: best ? Math.ceil(rateForRating(probe.lv, (gapToCutoff > 0 ? bestRating + gapToCutoff : bestRating)) * 100) / 100 : 0,
      sens: round2(sensitivity(probe.lv)),
      benchRate,
      benchGap: benchRate == null || !best ? null : round2(best.rate - benchRate),
      potential,
      potentialRate: best ? round2(best.rate + potentialRate) : 0,
      spanDays,
      inDays: dayModel.inDays.get(chart) || 0,
    });
  }
  out.sort((a, b) => b.bestRating - a.bestRating);
  out.forEach((c, i) => { c.rank = i + 1; });
  return out;
}

// ---------- 按曲目聚合（报告「分组视图」/ 需求 4 的数据源） ----------

// 一首歌一行：三个难度各自的最佳 + 这首歌最好的一张。
// 都用**历史最佳**（每张谱面达成率最高的那局 = best60 用的那张）；0 分记录只算局数、不算最佳。
export function buildSongGroups(chartTable) {
  const bySid = new Map();
  for (const c of chartTable) {
    if (!bySid.has(c.sid)) bySid.set(c.sid, []);
    bySid.get(c.sid).push(c);
  }
  const out = [];
  for (const [sid, list] of bySid) {
    const charts = list.slice().sort((a, b) => a.d - b.d);
    // 这首歌的「最好的一张」：单曲值最高；同值时难度低的先（BASIC 拿同样的值更难）
    let top = charts[0];
    for (const c of charts) {
      if (c.bestRating > top.bestRating || (c.bestRating === top.bestRating && c.d < top.d)) top = c;
    }
    const lv = { 1: null, 2: null, 3: null };       // 没打过的难度留 null，界面上显示「—」
    for (const c of charts) lv[c.d] = c.lv;
    out.push({
      sid,
      title: top.title,
      artist: top.artist,
      gen: top.gen,
      scope: top.scope,
      scopeSrc: top.scopeSrc || 'guess',
      lv,
      charts: charts.map((c) => ({
        d: c.d,
        lv: c.lv,
        bestRate: c.bestRate,
        bestRating: c.bestRating,
        plays: c.plays,
        lastDate: c.lastDate,
        inBest60: !!c.inBest60,
      })),
      best: { rate: top.bestRate, rating: top.bestRating, d: top.d },
      totalPlays: charts.reduce((s, c) => s + c.plays, 0),
    });
  }
  out.sort((a, b) => b.best.rating - a.best.rating
    || b.best.rate - a.best.rate
    || String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
  return out;
}

// ---------- 口径自检（契约 §1.4） ----------

// 只统计、不判断：把「现在这套 scope」和「全部退回启发式」摆一起，差值就是口径的影响面。
// current / guessOnly 由 buildModel 用两种 scopeOf 各跑一遍 buildDaily 得到（算法只有一份）。
export function buildScopeAudit({ rows = [], chartTable = [], srcOf = null, current = 0, guessOnly = 0, limit = 50 } = {}) {
  const chartSrc = { tag: 0, guess: 0, default: 0 };
  const playSrc = { tag: 0, guess: 0, default: 0 };
  const bump = (obj, k) => { obj[k === 'tag' || k === 'default' ? k : 'guess'] += 1; };
  for (const c of chartTable) bump(chartSrc, c.scopeSrc);
  for (const r of rows) bump(playSrc, srcOf ? srcOf(r) : (r.scopeNowSrc || r.scopeSrc));

  const flips = [];
  for (const c of chartTable) {
    const guessScope = c.guessScope || c.scope;
    // 只有「权威 tag 覆盖了启发式」才存在两种口径可比；guess/default 的行本来就等于启发式
    if (c.scopeSrc !== 'tag' || c.scope === guessScope) continue;
    flips.push({ sid: c.sid, title: c.title, d: c.d, tagScope: c.scope, guessScope, lv: c.lv, bR: c.bestRating });
  }
  // 按影响面排序：单曲值高的先出（改口径对 best60 影响最大的就是它们）
  flips.sort((a, b) => b.bR - a.bR || String(a.sid).localeCompare(String(b.sid)) || a.d - b.d);

  const cur = round1(current);
  const gOnly = round1(guessOnly);
  return {
    charts: chartSrc,                 // 谱面数按来源
    plays: playSrc,                   // 记录数按来源
    flip: flips.slice(0, limit),      // 最多 50 条：tag 口径 ≠ 启发式口径的谱面
    flipTotal: flips.length,          // 契约外补充：flip 被截断时靠它知道总量
    totals: { current: cur, guessOnly: gOnly, delta: round1(cur - gOnly) },
  };
}

// ---------- 服务器对账 ----------

// 把「服务器自己算的 jubility」和「本地 best60」摆在一起。
// 两个数**定义不同**，所以差不为 0 是正常的（解释见 algorithmNotes 里那条对账说明）；
// 0.1 的尾差是服务端用未舍入值求和造成的，所以 |delta| <= 0.2 视为完全一致。
// 服务器数值的来源优先级：rating_info.rating_value（最权威）→ song-tags.serverTotal → fetch-meta.jubilityServer。
// 三个都没有 → 整块 null。
export function buildReconcile({ fetchMeta = null, ratingInfo = null, tags = null, computed = 0 } = {}) {
  const cands = [
    ratingInfo && ratingInfo.ratingValue,
    tags && tags.serverTotal,
    fetchMeta && fetchMeta.server,
  ].map((v) => (v == null ? NaN : Number(v))).filter((v) => Number.isFinite(v));
  if (!cands.length) return null;
  const srv = round1(cands[0]);
  const cur = round1(Number(computed) || 0);
  const out = {
    server: srv,
    computed: cur,
    delta: round1(cur - srv),      // 正数 = 本地比服务器高
    at: (ratingInfo && ratingInfo.at) || (fetchMeta && fetchMeta.at) || null,
  };
  if (ratingInfo && ratingInfo.ratingName != null) out.ratingName = ratingInfo.ratingName;
  if (ratingInfo && ratingInfo.ratingLv != null) out.ratingLv = ratingInfo.ratingLv;
  const songNum = fetchMeta && fetchMeta.songNum != null ? Number(fetchMeta.songNum) : NaN;
  if (Number.isFinite(songNum)) out.songNum = songNum;
  return out;
}

// ---------- 规则自检：拿服务器榜单逐张核对我们的分池 ----------

// 服务器 rating_info 里 list_common / list_pickup 各 30 张，是它自己算出来的两个榜池。
// 我们用自己的 best60（COMMON 30 / PICK UP 30）逐张比：
//   missing = 服务器放在这个池、我们没放进去的（分类判错，或者我们压根没打过）
//   extra   = 我们放进这个池、服务器没放的
//   ok      = 对上的张数（两池各 30 时，60 才叫完全一致）
export function buildRuleCheck({ common = [], pickup = [], ratingInfo = null } = {}) {
  if (!ratingInfo || (!ratingInfo.common.length && !ratingInfo.pickup.length)) return null;
  const ours = (list) => {
    const m = new Map();
    for (const r of list) m.set(r.chart || (String(r.sid) + '_' + r.d), r);
    return m;
  };
  const cmp = (oursMap, serverList) => {
    const srvKeys = new Set(serverList.map((x) => x.chart));
    const missing = serverList.filter((x) => !oursMap.has(x.chart)).map((x) => ({
      sid: x.sid, d: x.d, title: x.title, rating: x.rating, chart: x.chart,
    }));
    const extra = [...oursMap].filter(([k]) => !srvKeys.has(k)).map(([k, r]) => ({
      sid: r.sid, d: r.d, title: r.title, rating: round1(r.rating), chart: k,
    }));
    // 单曲值逐张对：只统计「我们也有这张」的，缺的不算「值一致」
    const ratingDiff = [];
    let ratingOk = 0;
    for (const x of serverList) {
      const mine = oursMap.get(x.chart);
      if (!mine) continue;
      if (Math.abs(round1(mine.rating) - round1(x.rating)) > 1e-9) {
        ratingDiff.push({ sid: x.sid, d: x.d, title: x.title, chart: x.chart, ours: round1(mine.rating), server: round1(x.rating) });
      } else ratingOk += 1;
    }
    return { ok: serverList.length - missing.length, missing, extra, ratingDiff, ratingOk };
  };
  const c = cmp(ours(common), ratingInfo.common);
  const p = cmp(ours(pickup), ratingInfo.pickup);
  return {
    common: { ok: c.ok, missing: c.missing, extra: c.extra },
    pickup: { ok: p.ok, missing: p.missing, extra: p.extra },
    ok: !c.missing.length && !p.missing.length && !c.extra.length && !p.extra.length,
    ratingOk: c.ratingOk + p.ratingOk,   // 两边都有、且单曲值也一致的张数
    ratingDiff: c.ratingDiff.concat(p.ratingDiff).slice(0, 10),
  };
}

// 换代的「换池谱面」：同一张谱面在 2026-06-30 前后会换池（解禁I 从 PICK UP 转 COMMON）。
// 这不是 bug，是服务器真的改了口径并在那天重算 jubility。返回 { charts, songs }，给 notes/报告用。
export function epochTransitions(meta = null) {
  const charts = [];
  for (const sid of Object.keys(meta || {})) {
    if (sid.startsWith('__')) continue;
    const before = heuristicScope(meta, sid, SCOPE_BOUND_TS - 1);
    const after = heuristicScope(meta, sid, Infinity);
    if (before !== after) charts.push({ sid, before, after, gen: (meta[sid] || {}).gen || '', unlock: (meta[sid] || {}).unlock || '' });
  }
  return charts;
}

// 口径疑点：只写「能用数据自证」的，带数量，报告/回报可以直接引用。
// 这里**不修**任何事情 —— 改不改由 lead 定，先让差异看得见。
export function buildAlgorithmNotes({
  rows = [], chartTable = [], dayModel = null, reconcile = null, ruleCheck = null, meta = null, tags = null,
} = {}) {
  const notes = [];
  const f1 = (x) => (Math.round(Number(x) * 10) / 10).toFixed(1);
  const signed = (x) => (Number(x) >= 0 ? '+' : '') + f1(x);

  // 1) 规则换代：2026-06-30 解禁I 从 PICK UP 转 COMMON（服务器当日重算 jubility）
  const trans = epochTransitions(meta);
  if (trans.length) {
    const toPick = trans.filter((t) => t.after === 'pick').length;
    const toCommon = trans.filter((t) => t.after === 'common').length;
    const played = new Set(rows.map((r) => r.sid));
    const hit = trans.filter((t) => played.has(t.sid)).length;
    notes.push(`规则换代：${CUT_DATE} 起 ${toCommon} 首解禁I 曲目从 PICK UP 转为 COMMON`
      + `${toPick ? `（另有 ${toPick} 首解禁II 转入 PICK UP）` : ''}，服务器当天重算过 jubility。`
      + `其中 ${hit} 首你打过 —— 这就是「历史最佳在 6-30 之前打的解禁I曲目」必须按 COMMON 算的原因；`
      + `曲线在 ${CUT_DATE} 会有一次真实回落，不是数据出错。`);
  }

  // 2) 池子不够 30：best60 会短，空槽按 0 计（cutoff 也记 0，候选表会判成「无门槛」）
  if (dayModel) {
    const c = dayModel.finalCommon.length;
    const p = dayModel.finalPick.length;
    if (c < TOP_N || p < TOP_N) {
      notes.push(`池子不足 ${TOP_N}：COMMON ${c} 张 / PICK UP ${p} 张，best60 实际只有 ${c + p} 项（空槽按 0 计，`
        + `cutoff 记 0）。换成 tag 口径后如果本代曲不够，总分会天然偏低，这不是算错。`);
    }
  }

  // 3) 本地复算 vs 快照 rating：现在两条都应该是 round 口径，对不上说明 lv/rate/rating 不同源
  let mism = 0, maxDiff = 0;
  for (const r of rows) {
    if (r.rating == null || !Number.isFinite(Number(r.rating))) continue;
    const d = Math.abs(ratingOf(r.lv, r.rate) - Number(r.rating));
    if (d > 1e-9) { mism += 1; if (d > maxDiff) maxDiff = d; }
  }
  if (mism) {
    notes.push(`快照 rating 与本地复算不一致：${mism}/${rows.length} 条，最大差 ${f1(maxDiff)}。`
      + `ratingOf 是 round(lv×12.5×rate/99, 0.1)，和服务端一致（真实快照 1145/1145 全等）；`
      + `对不上通常说明 lv / rate / rating 不是同一次抓的，或者这条记录被改过。`);
  }

  // 4) 缺少可用分数的记录
  const missingScores = rows.filter((r) => !r.valid).length;
  if (missingScores) {
    notes.push(`${missingScores} 条记录缺少可用分数。个人最佳、基准线和 best60 只使用有效成绩。`);
  }

  // 5) 服务器对账：两个数的定义不同，差不为 0 是正常的
  if (reconcile) {
    const near = Math.abs(reconcile.delta) <= 0.2;
    notes.push(`服务器对账：服务器 jubility = ${f1(reconcile.server)}`
      + `${reconcile.ratingName ? `（${reconcile.ratingName}）` : ''}`
      + `${reconcile.songNum != null ? `，当期曲池 ${reconcile.songNum} 首` : ''}，`
      + `本地 best60 = ${f1(reconcile.computed)}，差 ${signed(reconcile.delta)}。`
      + `0.1 的尾差是服务端用**未舍入**的单曲值求和造成的（它逐张显示 2761.8 + 2539.2 = 5301.0，`
      + `自己的 rating_value 却是 5300.9），所以我们按 |差| ≤ 0.2 视为完全一致。`
      + (near ? '现在口径一致。' : `现在是 ${signed(reconcile.delta)}，差值要回到分类（scope）上找。`));
  }

  // 6) 规则自检：拿服务器榜单逐张核对分池
  if (ruleCheck) {
    const c = ruleCheck.common, p = ruleCheck.pickup;
    const parts = [`COMMON ${c.ok}/${c.ok + c.missing.length}`, `PICK UP ${p.ok}/${p.ok + p.missing.length}`];
    if (ruleCheck.ratingOk != null) parts.push(`单曲值 ${ruleCheck.ratingOk}/60 一致`);
    let tail = '';
    if (c.missing.length || p.missing.length) {
      const ex = c.missing.concat(p.missing).slice(0, 5)
        .map((x) => `${x.title}(${x.sid}_${x.d} ${x.rating})`).join('、');
      tail = ` 服务器放了、我们没放的：${ex}${(c.missing.length + p.missing.length) > 5 ? ' …' : ''}`;
    }
    if (c.extra.length || p.extra.length) {
      const ex = c.extra.concat(p.extra).slice(0, 5).map((x) => x.title + '(' + x.sid + '_' + x.d + ')').join('、');
      tail += ` 我们放了、服务器没放的：${ex}${(c.extra.length + p.extra.length) > 5 ? ' …' : ''}`;
    }
    notes.push(`规则自检（逐张对比服务器榜单）：${parts.join(' · ')}`
      + `${ruleCheck.ok ? ' —— 60/60 完全一致，分池口径和服务器一致。' : '。' + tail}`);
  }
  return notes;
}

// ---------- 结构分解（jubility 透视用） ----------

// 把一组谱面按某个维度分组，累加 rating，占比 + 每张平均
export function breakdown(charts, keyFn, labelFn) {
  const groups = new Map();
  for (const c of charts) {
    const k = keyFn(c);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const total = charts.reduce((s, c) => s + c.bestRating, 0);
  return [...groups.entries()].map(([k, list]) => ({
    key: k,
    label: labelFn ? labelFn(k, list) : String(k),
    n: list.length,
    sum: round1(list.reduce((s, c) => s + c.bestRating, 0)),
    share: total ? round2((list.reduce((s, c) => s + c.bestRating, 0) / total) * 100) : 0,
    avg: round2(mean(list.map((c) => c.bestRating))),
    avgRate: round2(mean(list.map((c) => c.bestRate))),
    avgLv: round2(mean(list.map((c) => c.lv))),
    charts: list,
  })).sort((a, b) => b.sum - a.sum);
}

// 六维短板：先按定数抹平「定数越高打得越差」，再看哪些特征拖后腿。
// 只做描述性统计（皮尔逊相关 + 高低半组均值差），不做因果结论。
export function radarWeakness(chartTable, { minSample = 20 } = {}) {
  const rows = chartTable.filter((c) => c.valid && c.radar && c.benchGap != null && c.validPlays >= 1);
  const axes = [
    ['notes', '物量'], ['peak', '尖峰'], ['slide', '钢琴'],
    ['handTrip', '出张'], ['hold', '长押'], ['chord', '同时押'],
  ];
  const out = [];
  for (const [key, cn] of axes) {
    const pts = rows.map((c) => [Number(c.radar[key]) || 0, c.benchGap]);
    if (pts.length < minSample) continue;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const mx = mean(xs), my = mean(ys);
    const cov = pts.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0);
    const vx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
    const vy = ys.reduce((s, y) => s + (y - my) ** 2, 0);
    const r = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0;
    const sorted = pts.slice().sort((a, b) => a[0] - b[0]);
    const half = Math.floor(sorted.length / 2);
    const lo = mean(sorted.slice(0, half).map((p) => p[1]));
    const hi = mean(sorted.slice(half).map((p) => p[1]));
    const zeroShare = xs.filter((x) => x === 0).length / xs.length;
    out.push({
      key, cn,
      n: pts.length,
      corr: Math.round(r * 1000) / 1000,
      lowHalf: round2(lo),
      highHalf: round2(hi),
      diff: round2(hi - lo),
      zeroShare: round2(zeroShare * 100),
    });
  }
  return out.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
}

// ---------- 透视引擎 ----------

// 维度：返回字符串标签。键名给前端/CSV 用。
export const DIMENSIONS = {
  month: { label: '月份', of: (r) => r.month },
  week: { label: '周', of: (r) => r.week },
  day: { label: '日期', of: (r) => r.date },
  diff: { label: '难度', of: (r) => DIFF_NAME[r.d] || String(r.d) },
  lv: { label: '定数', of: (r) => String(r.lv) },
  lvBand: { label: '定数段', of: (r) => lvBand(r.lv) },
  gen: { label: '世代', of: (r) => r.gen || '未分类' },
  // 用**当前**生效的口径（r.scopeNow），不是游玩当时的（r.scope）—— 换代会把一批歌换池
  scope: { label: '分类', of: (r) => ((r.scopeNow || r.scope) === 'pick' ? 'PICK UP' : 'COMMON') },
  mode: { label: '模式', of: (r) => (r.hard ? 'HARD' : r.easy ? 'EASY' : 'NORMAL') },
  grade: { label: '成绩段', of: (r) => r.gradeCode },
  hour: { label: '时段', of: (r) => pad2(r.hour) + ' 时' },
  dow: { label: '星期', of: (r) => '周' + DOW_CN[r.dow] },
  song: { label: '曲目', of: (r) => r.title },
  chart: { label: '谱面', of: (r) => r.title + ' · ' + (DIFF_NAME[r.d] || r.d) },
};

// 度量：聚合函数 + 展示精度
export const MEASURES = {
  plays: { label: '游玩次数', agg: (rows) => rows.length, digits: 0 },
  charts: { label: '谱面数', agg: (rows) => new Set(rows.map((r) => r.chart)).size, digits: 0 },
  songs: { label: '曲目数', agg: (rows) => new Set(rows.map((r) => r.sid)).size, digits: 0 },
  avgRate: {
    label: '平均达成率 %',
    agg: (rows) => {
      const rates = rows.filter((r) => r.valid && Number.isFinite(r.rate)).map((r) => r.rate);
      return rates.length ? mean(rates) : null;
    },
    digits: 2,
  },
  maxRate: { label: '最佳达成率 %', agg: (rows) => (rows.length ? Math.max(...rows.map((r) => r.rate)) : 0), digits: 2 },
  avgRating: { label: '平均单曲值', agg: (rows) => mean(rows.map((r) => r.rating)), digits: 2 },
  maxRating: { label: '最佳单曲值', agg: (rows) => (rows.length ? Math.max(...rows.map((r) => r.rating)) : 0), digits: 1 },
  sumRating: { label: '单曲值合计', agg: (rows) => rows.reduce((s, r) => s + r.rating, 0), digits: 1 },
  avgScore: { label: '平均分', agg: (rows) => mean(rows.map((r) => r.sc)), digits: 0 },
  maxScore: { label: '最高分', agg: (rows) => (rows.length ? Math.max(...rows.map((r) => r.sc)) : 0), digits: 0 },
  exc: { label: 'EXC 次数', agg: (rows) => rows.filter((r) => r.g === 9 || r.sc === 1000000).length, digits: 0 },
  avgDelay: {
    label: '平均判定延迟 ms',
    agg: (rows) => {
      const v = rows.filter((r) => r.delay != null && Number.isFinite(r.delay)).map((r) => r.delay);
      return v.length ? mean(v) : 0;
    },
    digits: 1,
  },
  fastRate: {
    label: '平均 FAST 数',
    agg: (rows) => {
      const v = rows.filter((r) => r.fast != null && Number.isFinite(r.fast)).map((r) => r.fast);
      return v.length ? mean(v) : 0;
    },
    digits: 1,
  },
  hardPlays: { label: 'HARD 局数', agg: (rows) => rows.filter((r) => r.hard).length, digits: 0 },
  fcPlays: { label: 'FC 局数', agg: (rows) => rows.filter((r) => r.fc).length, digits: 0 },
  excPlays: { label: 'EXC 局数', agg: (rows) => rows.filter((r) => r.exc).length, digits: 0 },
  avgFast: {
    label: '平均 FAST 数',
    agg: (rows) => {
      const v = rows.filter((r) => r.fast != null).map((r) => r.fast);
      return v.length ? mean(v) : 0;
    },
    digits: 1,
  },
  avgSlow: {
    label: '平均 SLOW 数',
    agg: (rows) => {
      const v = rows.filter((r) => r.slow != null).map((r) => r.slow);
      return v.length ? mean(v) : 0;
    },
    digits: 1,
  },
  maxCombo: { label: '最大连击', agg: (rows) => (rows.length ? Math.max(...rows.map((r) => r.combo || 0)) : 0), digits: 0 },
  offRate: {
    label: '非 PERFECT 率 %',
    agg: (rows) => {
      const v = rows.filter((r) => r.offRate != null).map((r) => r.offRate);
      return v.length ? mean(v) * 100 : 0;
    },
    digits: 2,
  },
  missRate: {
    label: 'MISS 率 %',
    agg: (rows) => {
      const v = rows.filter((r) => r.missRate != null).map((r) => r.missRate);
      return v.length ? mean(v) * 100 : 0;
    },
    digits: 2,
  },
  avgNps: {
    label: '平均密度 物量/秒',
    agg: (rows) => {
      const v = rows.filter((r) => r.nps != null).map((r) => r.nps);
      return v.length ? mean(v) : 0;
    },
    digits: 2,
  },
  comboRate: {
    label: '连击率 %',
    agg: (rows) => {
      const v = rows.filter((r) => r.comboRate != null).map((r) => r.comboRate);
      return v.length ? mean(v) * 100 : 0;
    },
    digits: 2,
  },
  sss: { label: 'SSS 及以上', agg: (rows) => rows.filter((r) => r.sc >= 980000).length, digits: 0 },
};

// 交叉表：行维度 × 列维度；行/列都按维度值排序（月份/日期/定数走自然序）
export function buildPivot(rows, rowDim, colDim, measure, { sortRows = true } = {}) {
  const R = DIMENSIONS[rowDim], C = DIMENSIONS[colDim], M = MEASURES[measure];
  if (!R || !C || !M) throw new Error('未知维度/度量');
  const rowKeys = new Set(), colKeys = new Set();
  const cells = new Map();
  for (const r of rows) {
    const rk = R.of(r), ck = C.of(r);
    rowKeys.add(rk); colKeys.add(ck);
    const id = rk + '\u0001' + ck;
    if (!cells.has(id)) cells.set(id, []);
    cells.get(id).push(r);
  }
  const nat = (a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true });
  const rowsArr = [...rowKeys].sort(nat);
  const colsArr = [...colKeys].sort(nat);
  const grid = rowsArr.map((rk) => colsArr.map((ck) => {
    const list = cells.get(rk + '\u0001' + ck);
    return list ? { v: M.agg(list), n: list.length } : null;
  }));
  const rowTotals = rowsArr.map((rk) => M.agg(rows.filter((r) => R.of(r) === rk)));
  const colTotals = colsArr.map((ck) => M.agg(rows.filter((r) => C.of(r) === ck)));
  const grand = M.agg(rows);
  return {
    rowDim, colDim, measure, measureLabel: M.label, digits: M.digits,
    rows: rowsArr, cols: colsArr, grid, rowTotals, colTotals, grand, n: rows.length,
  };
}

// CSV：Excel 认 UTF-8 BOM，中文才不会乱码
export function toCsv(head, body) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '\uFEFF' + head.map(esc).join(',') + '\n' + body.map((r) => r.map(esc).join(',')).join('\n') + '\n';
}

export function pivotToCsv(p) {
  const fmt = (x) => (x == null ? '' : Number(x).toFixed(p.digits));
  const head = [DIMENSIONS[p.rowDim].label + ' \\ ' + DIMENSIONS[p.colDim].label, ...p.cols, '合计'];
  const body = p.rows.map((rk, i) => [rk, ...p.grid[i].map((c) => fmt(c && c.v)), fmt(p.rowTotals[i])]);
  body.push(['合计', ...p.colTotals.map(fmt), fmt(p.grand)]);
  return toCsv(head, body);
}

// ---------- 习惯统计 ----------

export function playHabits(rows, { sessionGap = 1800 } = {}) {
  if (!rows.length) return null;
  const ts = rows.map((r) => r.t).sort((a, b) => a - b);
  const sessions = [];
  let cur = [ts[0]];
  for (let i = 1; i < ts.length; i++) {
    if (ts[i] - ts[i - 1] > sessionGap) { sessions.push(cur); cur = []; }
    cur.push(ts[i]);
  }
  sessions.push(cur);
  const durMin = sessions.map((s) => (s[s.length - 1] - s[0]) / 60);
  const byDay = new Map();
  for (const r of rows) byDay.set(r.date, (byDay.get(r.date) || 0) + 1);
  const days = [...byDay.keys()].sort();
  // 最长连续游玩天数
  let streak = 0, best = 0, prev = null;
  for (const d of days) {
    const t = Date.parse(d + 'T00:00:00+08:00');
    streak = prev && Math.round((t - prev) / 86400000) === 1 ? streak + 1 : 1;
    prev = t;
    if (streak > best) best = streak;
  }
  return {
    plays: rows.length,
    days: days.length,
    playsPerDay: round2(rows.length / days.length),
    maxPlaysPerDay: Math.max(...byDay.values()),
    sessions: sessions.length,
    medianSessionSongs: round1(median(sessions.map((s) => s.length))),
    maxSessionSongs: Math.max(...sessions.map((s) => s.length)),
    medianSessionMin: round1(median(durMin)),
    maxSessionMin: round1(Math.max(...durMin)),
    maxStreak: best,
    firstDate: days[0],
    lastDate: days[days.length - 1],
    spanDays: Math.round((Date.parse(days[days.length - 1] + 'T00:00:00+08:00') - Date.parse(days[0] + 'T00:00:00+08:00')) / 86400000) + 1,
    // 一天里第一个和最后一个游玩时刻（按小时分布看作息）
    firstHour: Math.min(...rows.map((r) => r.hour)),
    lastHour: Math.max(...rows.map((r) => r.hour)),
  };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// 曲目重复度：同一张谱面打了多少次
export function replayStats(rows) {
  const c = new Map();
  for (const r of rows) c.set(r.chart, (c.get(r.chart) || 0) + 1);
  const dist = new Map();
  for (const n of c.values()) dist.set(n, (dist.get(n) || 0) + 1);
  const top = [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  const rowOf = new Map(rows.map((r) => [r.chart, r]));
  return {
    onceOnly: dist.get(1) || 0,
    repeatCharts: [...c.values()].filter((n) => n > 1).length,
    maxReplay: Math.max(0, ...c.values()),
    distribution: [...dist.entries()].sort((a, b) => a[0] - b[0]).map(([times, n]) => ({ times, n })),
    top: top.map(([chart, times]) => {
      const row = rowOf.get(chart);
      return { chart, sid: row.sid, name: row.title + ' · ' + (DIFF_NAME[row.d] || row.d), times };
    }),
  };
}

// 一次算全，给 pivot.mjs / report.mjs 用
export function buildModel(plays, meta = null, opts = {}) {
  const { records, ePlays, zeroPlays } = splitEPlays(plays);
  return calculateModel(records, ePlays, meta, opts, zeroPlays);
}

export function buildSnapshotModel(raw, meta = null, opts = {}) {
  const { records, ePlays, zeroPlays } = splitEPlays(raw);
  return calculateModel(normalize(records, meta || {}), ePlays, meta, opts, zeroPlays);
}

function calculateModel(rows, ePlays, meta, opts, zeroPlays = 0) {
  // 三个可选输入：权威分类（tags）、服务器榜单（ratingInfo）、fetch-meta（兜底 server 值）。
  // 默认从 loadMeta 挂上来的非枚举属性取，所以 report/chart/poster 不改调用也能吃到。
  const tags = opts.tags !== undefined ? opts.tags : ((meta && meta.__tags) || null);
  const ratingInfo = opts.ratingInfo !== undefined ? opts.ratingInfo : ((meta && meta.__rating) || null);
  const fetchMeta = opts.fetchMeta !== undefined ? opts.fetchMeta : ((meta && meta.__fetch) || null);

  // 每张谱面的 tag 口径：song-tags.json 优先，其次快照里烘着的 tag（scopeSrc==='tag'）。
  // 有了它，分池就完全按「那个池子现在是什么」算，不再受「这局什么时候打的」影响。
  const chartTag = new Map();
  for (const r of rows) if (r.scopeSrc === 'tag' && !chartTag.has(r.chart)) chartTag.set(r.chart, r.scope);
  if (tags && tags.items) {
    for (const r of rows) {
      if (tags.items[String(r.sid)]) chartTag.set(r.chart, scopeAtChart(meta, tags, r.sid, r.d, Infinity));
    }
  }
  // 当前口径 / 第 D 天口径：tag 优先，其次启发式（按天生效）
  const scopeOf = (r, dayTs) => chartTag.get(r.chart) || heuristicScope(meta, r.sid, dayTs);
  const srcOf = (r) => (chartTag.has(r.chart) ? 'tag' : scopeSrcAt(meta, null, r.sid, r.d));

  const dayModel = buildDaily(rows, { scopeOf });
  const bench = levelBenchmark(dayModel.best);
  const benchOf = chartBenchmark(dayModel.best);
  // 谱面表用**当前**口径（tag / 今天生效的规则），和最终 best60 两张榜一致
  const chartTable = buildChartTable(rows, dayModel, benchOf, {
    scopeOf: (r) => scopeOf(r, Infinity),
    scopeSrcOf: srcOf,
    guessOf: (r) => heuristicScope(meta, r.sid, Infinity),
  });
  // 口径自检：同一份 best60 算法（buildDaily），换一套 scopeOf 再跑一遍 —— 不复制逻辑。
  // guessOnly = 纯启发式（不含 tag，含 99 段 + 换代规则），同样的按天推进。
  const guessDay = buildDaily(rows, { scopeOf: (r, dayTs) => heuristicScope(meta, r.sid, dayTs) });
  const scopeAudit = buildScopeAudit({
    rows, chartTable, srcOf,
    current: dayModel.finalTotal,
    guessOnly: guessDay.finalTotal,
  });
  // 服务器对账 + 用服务器榜单逐张核对分池
  const reconcile = buildReconcile({ fetchMeta, ratingInfo, tags, computed: dayModel.finalTotal });
  const ruleCheck = buildRuleCheck({
    common: dayModel.finalCommon,
    pickup: dayModel.finalPick,
    ratingInfo,
  });
  const algorithmNotes = buildAlgorithmNotes({
    rows, chartTable, dayModel, reconcile, ruleCheck, meta, tags,
  });
  const best60 = [...dayModel.finalCommon, ...dayModel.finalPick]
    .sort((a, b) => b.rating - a.rating)
    .map((r, i) => ({ ...r, slot: i + 1 }));
  const byScope = (scope) => chartTable.filter((c) => c.scope === scope);
  const currentTotal = dayModel.finalTotal;
  return {
    rows,
    ePlays,
    zeroPlays,
    dayModel,
    bench,
    benchOf,
    chartTable,
    songGroups: buildSongGroups(chartTable),   // 需求 4：按曲目聚合（三难度一行）
    scopeAudit,                                // 契约 §1.4：分类口径自检
    reconcile,                                 // 服务器 jubility 对账（拿不到服务器数值 → null）
    ruleCheck,                                 // 用服务器榜单逐张核对分池（没有 rating_info → null）
    tags,                                      // 生效的权威分类（可能为 null）
    algorithmNotes,                            // 口径疑点（只陈述，不改口径）
    best60,
    best60Common: dayModel.finalCommon,
    best60Pick: dayModel.finalPick,
    quality: (() => {
      const v = rows.filter((r) => r.valid);
      const off = v.filter((r) => r.offRate != null).map((r) => r.offRate);
      const miss = v.filter((r) => r.missRate != null).map((r) => r.missRate);
      const nps = v.filter((r) => r.nps != null).map((r) => r.nps);
      const combo = v.filter((r) => r.comboRate != null).map((r) => r.comboRate);
      const fb = v.filter((r) => r.fastBias != null).map((r) => r.fastBias);
      return {
        n: off.length,
        offRate: off.length ? mean(off) : null,
        missRate: miss.length ? mean(miss) : null,
        nps: nps.length ? mean(nps) : null,
        comboRate: combo.length ? mean(combo) : null,
        fastBias: fb.length ? mean(fb) : null,
        fastTotal: v.reduce((a, r) => a + (r.fast || 0), 0),
        slowTotal: v.reduce((a, r) => a + (r.slow || 0), 0),
      };
    })(),
    modes: {
      hard: rows.filter((r) => r.hard).length,
      easy: rows.filter((r) => r.easy).length,
      normal: rows.filter((r) => !r.hard && !r.easy).length,
      fc: rows.filter((r) => r.fc).length,
      exc: rows.filter((r) => r.exc).length,
      hasData: rows.some((r) => r.hard || r.easy || r.fc || r.exc || r.slow != null),
    },
    habits: playHabits(rows),
    quality: (() => {
      const v = rows.filter((r) => r.valid);
      const off = v.filter((r) => r.offRate != null).map((r) => r.offRate);
      const miss = v.filter((r) => r.missRate != null).map((r) => r.missRate);
      const nps = v.filter((r) => r.nps != null).map((r) => r.nps);
      const combo = v.filter((r) => r.comboRate != null).map((r) => r.comboRate);
      const fb = v.filter((r) => r.fastBias != null).map((r) => r.fastBias);
      return {
        n: off.length,
        offRate: off.length ? mean(off) : null,
        missRate: miss.length ? mean(miss) : null,
        nps: nps.length ? mean(nps) : null,
        comboRate: combo.length ? mean(combo) : null,
        fastBias: fb.length ? mean(fb) : null,
        fastTotal: v.reduce((a, r) => a + (r.fast || 0), 0),
        slowTotal: v.reduce((a, r) => a + (r.slow || 0), 0),
      };
    })(),
    modes: {
      hard: rows.filter((r) => r.hard).length,
      easy: rows.filter((r) => r.easy).length,
      normal: rows.filter((r) => !r.hard && !r.easy).length,
      fc: rows.filter((r) => r.fc).length,
      exc: rows.filter((r) => r.exc).length,
      hasData: rows.some((r) => r.hard || r.easy || r.fc || r.exc || r.slow != null),
    },
    delay: (() => {
      const v = rows.filter((r) => r.delay != null && Number.isFinite(r.delay)).map((r) => r.delay);
      const f = rows.filter((r) => r.fast != null && Number.isFinite(r.fast)).map((r) => r.fast);
      const byDiff = {};
      for (const d of [1, 2, 3]) {
        const x = rows.filter((r) => r.d === d && r.delay != null).map((r) => r.delay);
        byDiff[d] = x.length ? { n: x.length, avg: round2(mean(x)) } : null;
      }
      const byBand = {};
      for (const b of LV_BANDS) {
        const x = rows.filter((r) => b.test(Number(r.lv)) && r.delay != null).map((r) => r.delay);
        byBand[b.label] = x.length ? { n: x.length, avg: round2(mean(x)) } : null;
      }
      // 抢拍比例：< -3ms 算明显抢拍，> +3ms 算明显拖拍
      const early = v.filter((x) => x < -3).length;
      const late = v.filter((x) => x > 3).length;
      return {
        n: v.length,
        avg: v.length ? round2(mean(v)) : null,
        min: v.length ? round2(Math.min(...v)) : null,
        max: v.length ? round2(Math.max(...v)) : null,
        fastAvg: f.length ? round1(mean(f)) : null,
        days: dayModel.daily.filter((d) => d.delayN > 0).length,
        byDiff,
        byBand,
        earlyShare: v.length ? round2((early / v.length) * 100) : null,
        lateShare: v.length ? round2((late / v.length) * 100) : null,
      };
    })(),
    replay: replayStats(rows),
    breakdowns: {
      diff: breakdown(byScope('common').concat(byScope('pick')).filter((c) => c.inBest60), (c) => c.diffName),
      lvBand: breakdown(chartTable.filter((c) => c.inBest60), (c) => lvBand(c.lv)),
      gen: breakdown(chartTable.filter((c) => c.inBest60), (c) => c.gen || '未分类'),
      scope: breakdown(chartTable.filter((c) => c.inBest60), (c) => (c.scope === 'pick' ? 'PICK UP' : 'COMMON')),
    },
    weakness: radarWeakness(chartTable),
    currentTotal,
    candidates: chartTable.filter((c) => !c.inBest60 && c.gapToCutoff > 0)
      .sort((a, b) => a.gapToCutoff - b.gapToCutoff),
    marginal: chartTable.filter((c) => c.inBest60)
      .map((c) => ({ ...c, value1pct: round1(c.sens) }))
      .sort((a, b) => b.value1pct - a.value1pct || b.bestRate - a.bestRate),
  };
}

// ---------- 自检入口 ----------
// node lib/model.mjs [--data <快照>] [--tags <tags文件>] [--fetch-meta <文件>]
//                    [--server <jubility>] [--song-num <n>] [--json]

// 读一份快照 → 模型 → 打印 scopeAudit / reconcile 摘要。纯粹是给人/CI 看的诊断，不改任何文件。
// fetchMeta 可以直接给对象（--server 造出来的），也可以给文件；都不给就按快照目录 → 项目 data/ 找。
export async function selfCheck({ root, dataFile, tagsFile, ratingInfoFile, fetchMeta = undefined, fetchMetaFile, log = console.log } = {}) {
  const [{ default: fs }, { default: path }, { fileURLToPath }] = await Promise.all([
    import('node:fs'), import('node:path'), import('node:url'),
  ]);
  const ROOT = root || path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const file = dataFile || path.join(ROOT, 'data', 'records.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log(`读不到快照 ${file}：${e.message}`);
    return null;
  }
  if (!Array.isArray(raw)) raw = raw.records || raw.items || [];
  const meta = loadMeta(ROOT, { fs, path });

  // 对账数据：显式给的对象/文件 → 快照同目录的 fetch-meta.json → 项目 data/fetch-meta.json
  let fm = fetchMeta;
  let fmFrom = fetchMeta ? '(命令行给的)' : '';
  if (fm === undefined) {
    const cands = [];
    if (fetchMetaFile) cands.push(fetchMetaFile);
    if (dataFile) cands.push(path.join(path.dirname(dataFile), 'fetch-meta.json'));
    cands.push(path.join(ROOT, 'data', 'fetch-meta.json'));
    for (const c of cands) {
      const got = loadFetchMeta(c, { fs, path });
      if (got) { fm = got; fmFrom = path.relative(ROOT, got.file) || got.file; break; }
    }
    if (fm === undefined) fm = null;
  }

  // 权威分类：显式给的 tags 文件 → 快照同目录 song-tags.json → 项目 data/song-tags.json
  let tags = null;
  let tagsFrom = '';
  {
    const cands = [];
    if (tagsFile) cands.push(tagsFile);
    if (dataFile) cands.push(path.join(path.dirname(dataFile), 'song-tags.json'));
    cands.push(path.join(ROOT, 'data', 'song-tags.json'));
    for (const c of cands) {
      const got = loadTags(c);
      if (got) { tags = got; tagsFrom = path.relative(ROOT, c) || c; break; }
    }
  }
  // 服务器榜单：显式给的 → 快照同目录 → 项目里两个已知位置
  let ratingInfo = null;
  let ratingFrom = '';
  {
    const cands = [];
    if (ratingInfoFile) cands.push(ratingInfoFile);
    if (dataFile) cands.push(path.dirname(dataFile));
    cands.push(ROOT);
    for (const c of cands) {
      const got = loadRatingInfo(c, { fs, path });
      if (got) { ratingInfo = got; ratingFrom = path.relative(ROOT, got.file) || got.file; break; }
    }
  }

  const m = buildSnapshotModel(raw, meta, { fetchMeta: fm, tags, ratingInfo });
  const a = m.scopeAudit;

  log(`快照 ${path.relative(ROOT, file)}：${m.rows.length} 条记录 · E ${m.ePlays} 局 / 0 分 ${m.zeroPlays} 局（单独计数） · `
    + `${m.chartTable.length} 张谱面 · ${m.songGroups.length} 首曲目 · ${m.dayModel.dates.length} 个游玩日`);
  log(`权威分类 ${tags ? `${Object.keys(tags.items).length} 首（${tagsFrom}${tags.serverTotal != null ? `，serverTotal ${tags.serverTotal}` : ''}）`
    : '无（全按启发式）'}`);
  log(`服务器榜单 ${ratingInfo ? `${ratingFrom}（rating_value ${ratingInfo.ratingValue}${ratingInfo.ratingName ? ' / ' + ratingInfo.ratingName : ''}，`
    + `COMMON ${ratingInfo.common.length} + PICK UP ${ratingInfo.pickup.length} 张）` : '无'}`);
  const f1s = (x) => Number(x).toFixed(1);
  log(`best60 合计 ${f1s(a.totals.current)}（COMMON ${f1s(m.best60Common.reduce((s, r) => s + r.rating, 0))}`
    + ` + PICK UP ${f1s(m.best60Pick.reduce((s, r) => s + r.rating, 0))}，`
    + `${m.best60Common.length}+${m.best60Pick.length} 张）· 纯启发式 ${f1s(a.totals.guessOnly)}`
    + `（tag 修正 ${a.totals.delta >= 0 ? '+' : ''}${f1s(a.totals.delta)}）`);
  log('');
  log('scopeAudit（分类口径自检）');
  log(`  来源（谱面）tag ${a.charts.tag} · guess ${a.charts.guess} · default ${a.charts.default}`);
  log(`  来源（记录）tag ${a.plays.tag} · guess ${a.plays.guess} · default ${a.plays.default}`);
  log(`  合计 现口径 ${f1s(a.totals.current)} · 全退回启发式 ${f1s(a.totals.guessOnly)} · 差 ${a.totals.delta >= 0 ? '+' : ''}${f1s(a.totals.delta)}`);
  log(`  口径翻转谱面 ${a.flipTotal} 张（列前 ${a.flip.length}）`);
  for (const f of a.flip.slice(0, 10)) {
    log(`    ${f.sid} ${f.title} · ${DIFF_NAME[f.d] || f.d} lv${f.lv} 单曲值 ${f.bR}：tag=${f.tagScope} / guess=${f.guessScope}`);
  }
  if (a.flipTotal > 10) log(`    …共 ${a.flipTotal} 张，完整列表在 model.scopeAudit.flip（上限 50）`);
  log('');
  log('reconcile（服务器对账）');
  if (m.reconcile) {
    const r = m.reconcile;
    log(`  服务器 jubility ${r.server}${r.ratingName ? `（${r.ratingName}）` : ''}`
      + `${r.songNum != null ? `（当期曲池 ${r.songNum} 首）` : ''}`
      + ` · 本地 best60 ${f1s(r.computed)} · 差 ${r.delta >= 0 ? '+' : ''}${f1s(r.delta)}`
      + `${r.at ? ` · 服务器数值时间 ${r.at}` : ''}`);
    log(`  判定：|差| ≤ 0.2 视为一致（0.1 尾差来自服务端未舍入求和）；现在 |${r.delta}| ${Math.abs(r.delta) <= 0.2 ? '≤' : '>'} 0.2`);
  } else {
    log('  没有服务器 jubility → reconcile = null');
    log('  可以手动给：node lib/model.mjs --server 5300.9 --song-num 464');
  }
  log('');
  log('ruleCheck（用服务器榜单逐张核对分池）');
  if (m.ruleCheck) {
    const rc = m.ruleCheck;
    const fmt = (name, x) => `  ${name.padEnd(8)} 对上 ${x.ok} 张`
      + ` · 缺 ${x.missing.length} · 多 ${x.extra.length}`
      + (x.missing.length ? ` · 缺：${x.missing.slice(0, 5).map((y) => `${y.title}(${y.sid}_${y.d})`).join('、')}` : '')
      + (x.extra.length ? ` · 多：${x.extra.slice(0, 5).map((y) => `${y.title}(${y.sid}_${y.d})`).join('、')}` : '');
    log(fmt('COMMON', rc.common));
    log(fmt('PICK UP', rc.pickup));
    log(`  单曲值 ${rc.ratingOk}/60 与服务器一致${rc.ratingDiff.length ? `（不一致：${rc.ratingDiff.map((x) => x.title).join('、')}）` : ''}`);
    log(`  结论：${rc.ok ? '60/60 完全一致 ✅' : '有差异 ❌'}`);
  } else {
    log('  没有 rating_info（data/rating-info.json 或 data/capture/rating/rating_info.json）→ ruleCheck = null');
  }
  log('');
  log('口径疑点（algorithmNotes）');
  for (const n of m.algorithmNotes) log('  · ' + n);
  return m;
}

// 只有「直接跑这个文件」才进自检；被 import 时不要有任何输出。
// 判断不能用字符串拼 URL（路径里可能有空格/中文/#），也不能用 top-level await（会把所有 import 变成异步）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const pickFlag = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  // --server / --song-num：fetch-meta.json 还没有 jubilityServer 时手动喂数（只影响这一次自检）
  const serverArg = pickFlag('--server');
  const songNumArg = pickFlag('--song-num');
  const override = serverArg != null
    ? { server: Number(serverArg), songNum: songNumArg != null ? Number(songNumArg) : null, at: new Date().toISOString() }
    : undefined;
  selfCheck({
    dataFile: pickFlag('--data'),
    tagsFile: pickFlag('--tags'),
    ratingInfoFile: pickFlag('--rating-info'),
    fetchMetaFile: pickFlag('--fetch-meta'),
    fetchMeta: override,
  })
    .then((m) => {
      if (m && args.includes('--json')) {
        console.log(JSON.stringify({ scopeAudit: m.scopeAudit, reconcile: m.reconcile, ruleCheck: m.ruleCheck, algorithmNotes: m.algorithmNotes }, null, 1));
      }
    })
    .catch((e) => { console.error('自检失败：' + (e && e.stack || e)); process.exitCode = 1; });
}
