// 共享计算层：把「一份游玩记录快照」算成 chart.mjs / pivot.mjs / report.mjs 都认的模型。
//
// 口径都在这里，别再往各脚本里抄第二份：
//   - 游玩日 = UTC+8 的 00:00 为界（实测所有记录都落在 13:00–21:59，没有跨零点的局）
//   - 单曲 jubility = 服务端 rating；缺了才按 lv*12.5*rate/99 本地复算（误差 ≤0.1）
//   - best60 = COMMON 前 30 + PICK UP 前 30 的合计（服务端口径）
//   - 成绩段 = 由分数反推（实测：1=E 2=D 3=C 4=B 5=A 6=S 7=SS 8=SSS 9=EXC，见 gradeOf）
//   - 0 分记录（快照里 159 条，全是 score=0/rate=0）算「玩了但没成绩」：
//     计入游玩次数，但不参与个人最佳、不看达成率 —— 否则同定数基准线会被它拖穿。
//
// 这一层只做纯计算，不读命令行、不写文件、不打印。

export const TZ_MS = 8 * 3600 * 1000;
export const TOP_N = 30;                 // 每个分类各取前 30 张谱面
export const CUT_DATE = '2026-06-30';    // PICK UP 判定换规则的分界（二期跑图开始）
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

// 服务端口径的单曲 jubility：floor 到 0.1（只在快照缺 rating 时兜底，以及反解用）
export function ratingOf(lv, rate) {
  const v = (Number(lv) * 12.5 * Number(rate)) / 99;
  return Math.floor(Math.round(v * 10 * 1e6) / 1e6) / 10;
}
// 反解：想拿到 target 的单曲值，达成率得是多少
export function rateForRating(lv, target) {
  if (!lv) return 0;
  return (Number(target) * 99) / (Number(lv) * 12.5);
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
        pic: cur.pic || v.pic || '',
      };
    }
  }
  return out;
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
    out.push({
      t, sid, d,
      lv: Number(r.lv),
      rate: Number(r.rate),
      sc,
      g: Number(r.g) || grade.g,
      valid: sc > 0,      // 0 分 = 没打完/秒退，只算一次游玩，不参与成绩统计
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

function pickTop(pool, scope, n = TOP_N) {
  return pool.filter((r) => r.scope === scope)
    .sort((a, b) => b.rating - a.rating || a.t - b.t)
    .slice(0, n);
}

// 按天推进：先累积当天的个人最佳，再算当天的 best60。
// 返回每天的详细序列（游玩次数、构成、门槛线、进榜/出榜），以及最后一天的 60 张谱面。
export function buildDaily(rows) {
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
    const common = pickTop(pool, 'common');
    const pick = pickTop(pool, 'pick');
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
  const finalCommon = pickTop(finalPool, 'common');
  const finalPick = pickTop(finalPool, 'pick');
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
export function buildChartTable(rows, dayModel, benchOf = null) {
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
    const cutoff = probe.scope === 'pick' ? cutoffPick : cutoffCommon;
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
      scope: probe.scope,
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
      rateToEnter: best ? round2(rateForRating(probe.lv, (gapToCutoff > 0 ? bestRating + gapToCutoff : bestRating))) : 0,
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

// ---------- 目标规划 ----------

// 要把 total 从 cur 涨到 target，按「单位工作量收益」贪心挑谱面。
// 两个模型：
//   step   —— 每张谱面把达成率提 stepPct（保守，默认 3%）
//   bench  —— 把谱面拉到「同定数基准」水平（潜力模型，乐观）
// work 用「总共要提多少个百分点达成率」计量，便于判断可行性。
export function planTarget(chartTable, cur, target, { mode = 'bench', stepPct = 3, maxCharts = 40, rateCap = 112 } = {}) {
  const need = round1(target - cur);
  if (need <= 0) return { need, picks: [], achievable: true, implied: cur, work: 0 };
  const cands = [];
  for (const c of chartTable) {
    if (!c.valid) continue;                   // 只有 0 分记录的谱面不进计划
    let dRate;
    if (mode === 'bench') {
      if (c.benchRate == null) continue;
      dRate = Math.max(0, Math.min(c.benchRate, rateCap) - c.bestRate);
    } else {
      dRate = Math.max(0, Math.min(c.bestRate + stepPct, rateCap) - c.bestRate);
    }
    if (dRate < 0.5) continue;                        // 0.5% 以下不值得排进计划
    const gain = dRate * c.sens;
    if (gain < 0.5) continue;
    cands.push({ ...c, dRate: round1(dRate), gain: round1(gain), eff: gain / dRate });
  }
  // 先按「每百分点工作量换来的 jubility」排（定数越高越划算），同分按收益大小
  cands.sort((a, b) => b.eff - a.eff || b.gain - a.gain);
  const picks = [];
  let sum = 0, work = 0;
  for (const c of cands) {
    if (picks.length >= maxCharts || sum >= need) break;
    picks.push(c);
    sum += c.gain;
    work += c.dRate;
  }
  return {
    need,
    mode,
    stepPct,
    picks,
    implied: round1(cur + sum),
    achievable: sum >= need - 0.05,
    rest: round1(Math.max(0, need - sum)),
    work: round1(work),
  };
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
  scope: { label: '分类', of: (r) => (r.scope === 'pick' ? 'PICK UP' : 'COMMON') },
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
  const nameOf = new Map(rows.map((r) => [r.chart, r.title + ' · ' + (DIFF_NAME[r.d] || r.d)]));
  return {
    onceOnly: dist.get(1) || 0,
    repeatCharts: [...c.values()].filter((n) => n > 1).length,
    maxReplay: Math.max(...c.values()),
    distribution: [...dist.entries()].sort((a, b) => a[0] - b[0]).map(([times, n]) => ({ times, n })),
    top: top.map(([chart, times]) => ({ chart, name: nameOf.get(chart) || chart, times })),
  };
}

// 一次算全，给 pivot.mjs / report.mjs 用
export function buildModel(rows, meta = null) {
  const dayModel = buildDaily(rows);
  const bench = levelBenchmark(dayModel.best);
  const benchOf = chartBenchmark(dayModel.best);
  const chartTable = buildChartTable(rows, dayModel, benchOf);
  const best60 = [...dayModel.finalCommon, ...dayModel.finalPick]
    .sort((a, b) => b.rating - a.rating)
    .map((r, i) => ({ ...r, slot: i + 1 }));
  const byScope = (scope) => chartTable.filter((c) => c.scope === scope);
  const currentTotal = dayModel.finalTotal;
  return {
    rows,
    dayModel,
    bench,
    benchOf,
    chartTable,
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
    plan: {
      to5500: planTarget(chartTable, currentTotal, Math.ceil(currentTotal / 100) * 100 + 100, { mode: 'bench' }),
      toNext100: planTarget(chartTable, currentTotal, currentTotal + 100, { mode: 'bench' }),
      step: planTarget(chartTable, currentTotal, currentTotal + 100, { mode: 'step', stepPct: 3 }),
    },
  };
}
