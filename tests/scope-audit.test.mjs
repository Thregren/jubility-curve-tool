// 分类口径（scope / scopeSrc）+ 单曲值公式 + 服务器对账 + 分组视图的回归测试。
// 只测 lib/model.mjs 与 lib/song-tags.mjs 的口径，不碰任何 IO 侧效应（除 song-tags / fetch-meta 的临时目录）。

import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BOUND_TS, SCOPE_BOUND_TS, TOP_N, buildDaily, buildModel, buildSnapshotModel, buildReconcile, buildRuleCheck,
  epochTransitions, guessScopeOf, hasMetaOf, heuristicScope, loadFetchMeta, loadMeta,
  loadRatingInfo, normalize, rateForRating, ratingOf, scopeAt, scopeAtChart, scopeSrcAt,
} from '../lib/model.mjs';
import { loadTags, saveTags, scopeOfTags } from '../lib/song-tags.mjs';

// 真实基线快照（1145 条 / 608 谱面 / 309 首 / 27 天）
const REAL_SNAPSHOT = new URL('../data/records.json', import.meta.url);

// 分界日之后的时刻（启发式在这天之后看解禁II）
const T_AFTER = Date.parse('2026-08-01T20:00:00+08:00') / 1000;
const T_BEFORE = Date.parse('2026-05-01T20:00:00+08:00') / 1000;

// 一条最小可用记录：normalize 只要求 lv/rate 存在
function rec(sid, d, lv, rate, sc, rating, extra = {}) {
  return { t: T_AFTER, sid: String(sid), d, lv, rate, sc, rating, ...extra };
}

// songs-meta.json 形状的 meta（unlock 是启发式的第二个输入）
const META = {
  10000001: { title: 'Old Gen Song', artist: 'X', gen: 'jubeat', unlock: '' },
  10000002: { title: 'New Gen Song', artist: 'Y', gen: '音乐魔方', unlock: '' },
  // 30000001 故意不在 meta 里：启发式无从下手 → 来源算 default
};

const build = (raw, meta = META) => buildModel(normalize(raw, meta), meta);

// ---------- (a) tag 口径覆盖 guess 时，flip 能列出 ----------

test('flip 列出「tag 覆盖启发式」的谱面，按影响面排序', () => {
  const rows = normalize([
    // 启发式=common，权威=pick（真正的新曲被当成了旧曲）
    rec(10000001, 1, 8, 70, 950000, 70.7, { scope: 'pick', scopeSrc: 'tag' }),
    // 启发式=pick，权威=common（旧曲被错当本代曲）
    rec(10000002, 3, 9, 80, 960000, 90.9, { scope: 'common', scopeSrc: 'tag' }),
    // 口径一致：不算 flip
    rec(10000001, 2, 7, 60, 900000, 53, { scope: 'common', scopeSrc: 'tag' }),
  ], META);

  const audit = buildModel(rows, META).scopeAudit;
  assert.equal(audit.flipTotal, 2, '只有两张谱面的 tag 与 guess 不一致');
  assert.equal(audit.flip.length, 2);
  // 单曲值高的先出：90.9 的 PICK UP → COMMON 排第一
  assert.deepEqual(audit.flip, [
    { sid: '10000002', title: 'New Gen Song', d: 3, tagScope: 'common', guessScope: 'pick', lv: 9, bR: 90.9 },
    { sid: '10000001', title: 'Old Gen Song', d: 1, tagScope: 'pick', guessScope: 'common', lv: 8, bR: 70.7 },
  ]);
  // 来源分布：3 张谱面全来自 tag
  assert.deepEqual(audit.charts, { tag: 3, guess: 0, default: 0 });
  assert.deepEqual(audit.plays, { tag: 3, guess: 0, default: 0 });
});

test('flip 超过 50 条时截断，flipTotal 仍是真实总量', () => {
  const raw = [];
  for (let i = 0; i < 60; i += 1) {
    raw.push(rec(10000001, 1, 5 + i * 0.1, 50, 800000, 10 + i, { scope: 'pick', scopeSrc: 'tag' }));
  }
  // 60 条记录落在同一个 sid，但只有 1 张谱面 → 换 60 个 sid 造 60 张
  const many = [];
  for (let i = 0; i < 60; i += 1) {
    many.push(rec(40000000 + i, 1, 8, 60, 880000, 10 + i, { scope: 'pick', scopeSrc: 'tag' }));
  }
  const audit = buildModel(normalize(many, META), META).scopeAudit;
  assert.equal(audit.flipTotal, 60);
  assert.equal(audit.flip.length, 50, 'flip 最多 50 条');
  assert.equal(audit.flip[0].bR, 69, '按单曲值降序，最高的在第一条');
});

// ---------- (b) totals：current / guessOnly / delta ----------

test('totals 算的是 best60 合计，current 与 guessOnly 各跑一遍同一份算法', () => {
  // 32 张谱面都按启发式算 common（rating 10..41）；把 rating=10 的那张标成 pick。
  // 池子上限 30：
  //   现口径  COMMON 取 11..41 的前 30 = 12..41（795）+ PICK UP [10]  → 805
  //   启发式  32 张全 common，取前 30 = 12..41                       → 795
  const raw = [];
  for (let i = 0; i < 32; i += 1) {
    const tagged = i === 0;
    raw.push(rec(20000001 + i, 1, 9, 70, 950000, 10 + i,
      tagged ? { scope: 'pick', scopeSrc: 'tag' } : { scope: 'common', scopeSrc: 'tag' }));
  }
  const m = build(raw);
  assert.equal(m.scopeAudit.totals.current, 805);
  assert.equal(m.scopeAudit.totals.guessOnly, 795);
  assert.equal(m.scopeAudit.totals.delta, 10);
  // current 必须等于模型自己的最终合计（同一份算法，没有第二套逻辑）
  assert.equal(m.scopeAudit.totals.current, m.currentTotal);
});

test('没有 tag 覆盖时 current === guessOnly，delta 归零', () => {
  const raw = [
    rec(10000001, 1, 8, 70, 950000, 70.7, { scope: 'common', scopeSrc: 'guess' }),
    rec(10000002, 3, 9, 80, 960000, 90.9, { scope: 'pick', scopeSrc: 'guess' }),
  ];
  const { scopeAudit } = build(raw);
  assert.equal(scopeAudit.totals.current, scopeAudit.totals.guessOnly);
  assert.equal(scopeAudit.totals.delta, 0);
  assert.equal(scopeAudit.flipTotal, 0);
  assert.deepEqual(scopeAudit.charts, { tag: 0, guess: 2, default: 0 });
});

// ---------- (c) 老快照没有 scopeSrc ----------

test('老快照没有 scopeSrc：不报错，按 guess 计，不产生 flip', () => {
  const raw = [
    // v1.1 以前的 records.json 就只有 scope，没有 scopeSrc
    { t: T_AFTER, sid: '10000001', d: 1, lv: 8, rate: 70, sc: 950000, rating: 70.7, scope: 'common' },
    { t: T_AFTER, sid: '10000002', d: 3, lv: 9, rate: 80, sc: 960000, rating: 90.9, scope: 'pick' },
  ];
  const rows = normalize(raw, META);
  assert.deepEqual(rows.map((r) => r.scopeSrc), ['guess', 'guess'], '缺省按 guess');
  assert.deepEqual(rows.map((r) => r.guessScope), ['common', 'pick'], '启发式值仍照算');

  const m = buildModel(rows, META);
  assert.deepEqual(m.scopeAudit.charts, { tag: 0, guess: 2, default: 0 });
  assert.deepEqual(m.scopeAudit.plays, { tag: 0, guess: 2, default: 0 });
  assert.equal(m.scopeAudit.flipTotal, 0);
  assert.equal(m.scopeAudit.totals.delta, 0);
  assert.equal(m.best60.length, 2);
});

test('meta 里查不到的曲目：来源是 default，scope 落回 common', () => {
  const rows = normalize([rec(30000001, 1, 5, 50, 800000, 31.6, { scope: 'common' })], META);
  assert.equal(rows[0].scopeSrc, 'guess');   // 老快照给不出更细的来源
  assert.equal(rows[0].guessSrc, 'default'); // 但启发式其实没有依据
  assert.equal(rows[0].guessScope, 'common');
  assert.equal(hasMetaOf(META, '30000001'), false);
  // 新快照显式写 default 时要能透传
  const tagged = normalize([rec(30000001, 1, 5, 50, 800000, 31.6, { scope: 'common', scopeSrc: 'default' })], META);
  assert.equal(tagged[0].scopeSrc, 'default');
  assert.deepEqual(buildModel(tagged, META).scopeAudit.charts, { tag: 0, guess: 0, default: 1 });
});

test('guessScopeOf 复刻 fetch.mjs 的启发式（含分界日）', () => {
  const meta = { 1: { gen: 'jubeat', unlock: '解禁I - LIME' }, 2: { gen: 'jubeat', unlock: '解禁II - CHERRY' } };
  assert.equal(guessScopeOf(meta, '1', T_BEFORE), 'pick');   // 分界日前：解禁I 算本代
  assert.equal(guessScopeOf(meta, '1', T_AFTER), 'common');  // 分界日后：解禁I 退成旧世代
  assert.equal(guessScopeOf(meta, '2', T_AFTER), 'pick');    // 分界日后：解禁II 算本代
  assert.equal(guessScopeOf(meta, '2', T_BEFORE), 'common');
  assert.equal(guessScopeOf(meta, 'no-such-sid', T_AFTER), 'common');
  assert.equal(BOUND_TS, Date.parse('2026-06-30T00:00:00+08:00') / 1000);
});

// ---------- (d) songGroups：三难度合成一行 ----------

test('songGroups 把同一首歌的三难度聚合成一行', () => {
  const raw = [
    rec(10000001, 1, 6, 60, 900000, 45.5),
    rec(10000001, 2, 8, 70, 950000, 70.7),
    rec(10000001, 2, 8, 75, 960000, 75.8),   // 同谱面更高的一次 = 历史最佳
    rec(10000001, 3, 9, 65, 900000, 73.9),
    rec(10000002, 3, 9, 80, 970000, 90.9),
  ];
  const m = build(raw);
  assert.equal(m.songGroups.length, 2, '两首歌 → 两行');

  const g = m.songGroups.find((x) => x.sid === '10000001');
  assert.equal(g.charts.length, 3, '三难度都在同一行里');
  assert.deepEqual(g.lv, { 1: 6, 2: 8, 3: 9 });
  assert.equal(g.title, 'Old Gen Song');
  assert.equal(g.totalPlays, 4);
  // 历史最佳：ADVANCED 取 75.8 那一局，不是最后一次的 70.7
  const adv = g.charts.find((c) => c.d === 2);
  assert.deepEqual(adv, {
    d: 2, lv: 8, bestRate: 75, bestRating: 75.8, plays: 2, lastDate: '2026-08-01', inBest60: true,
  });
  // 整首歌最好的一张 = ADVANCED
  assert.deepEqual(g.best, { rate: 75, rating: 75.8, d: 2 });
  // 排序：90.9 的歌在前
  assert.deepEqual(m.songGroups.map((x) => x.sid), ['10000002', '10000001']);
});

test('songGroups 只列纳入统计的谱面难度', () => {
  const raw = [
    rec(10000001, 1, 6, 60, 900000, 45.5),
    rec(10000001, 3, 9, 0, 0, 0),
  ];
  const g = build(raw).songGroups[0];
  assert.deepEqual(g.lv, { 1: 6, 2: null, 3: null });
  assert.deepEqual(g.charts.map((c) => c.d), [1]);
  assert.equal(g.totalPlays, 1);
  assert.deepEqual(g.best, { rate: 60, rating: 45.5, d: 1 });
});

// ---------- (e) E 评级单独计数 ----------

test('E 级（正分）与 0 分 / 未完成记录分开计数，都不进入统计', () => {
  const raw = [
    rec(10000001, 1, 8, 70, 950000, 70.7),
    rec(10000001, 1, 8, 0, 0, 0),
    rec(10000002, 3, 9, 40, 499999, 90, { hard: 1, t: T_AFTER + 86400 }),
    rec(10000003, 3, 9, 41, 500000, 48, { g: 2 }),
    { sid: '10000004', g: 'E' },
    rec(10000005, 3, 9, 70, 810000, 80, { g: 1, easy: 1 }),
  ];
  const m = buildSnapshotModel(raw, META);
  assert.equal(m.ePlays, 3, 'E 级 = 499999 + g=E + g=1(正分)，0 分不算 E');
  assert.equal(m.zeroPlays, 1, 'score=0 的 g=1 记录单独计为 0 分局');
  assert.equal(m.rows.length, 2);
  assert.equal(m.chartTable.length, 2);
  assert.equal(m.chartTable.find((c) => c.chart === '10000001_1').plays, 1);
  assert.deepEqual(m.best60.map((r) => r.chart), ['10000001_1', '10000003_3']);
  assert.equal(m.currentTotal, 118.7);
  assert.equal(m.dayModel.daily.length, 1);
  assert.equal(m.dayModel.daily[0].plays, 2);
  assert.equal(m.dayModel.daily[0].validPlays, 2);
  assert.equal(m.habits.plays, 2);
  assert.equal(m.modes.hard, 0);
  assert.equal(m.modes.easy, 0);

  const onlyE = buildSnapshotModel([raw[1], raw[2], raw[4]], META);
  assert.equal(onlyE.ePlays, 2, '只有正分的 E 级成绩算 E');
  assert.equal(onlyE.zeroPlays, 1);
  assert.deepEqual(onlyE.rows, []);
  assert.deepEqual(onlyE.dayModel.daily, []);
  assert.deepEqual(onlyE.best60, []);
});

// ---------- 池子不足 30 的疑点要被写进 algorithmNotes ----------

test('algorithmNotes 指出池子不足与跨池谱面（不修改口径）', () => {
  const raw = Array.from({ length: 32 }, (_, i) => rec(20000001 + i, 1, 9, 70, 950000, 10 + i,
    i === 0 ? { scope: 'pick', scopeSrc: 'tag' } : { scope: 'common', scopeSrc: 'tag' }));
  const m = build(raw);
  assert.equal(m.scopeAudit.totals.current, 805, '结论不变：只是记账');
  assert.ok(m.algorithmNotes.some((n) => n.includes('池子不足')), 'PICK UP 只有 1 张 → 要提示');
  assert.ok(m.algorithmNotes.some((n) => n.includes('服务端')), '复算公式差异要提示');
  assert.ok(Array.isArray(m.scopeAudit.flip));
});

// ---------- 按天生效（epoch）：服务器的口径是「被评估那一天」的 ----------

const EP_META = {
  50000111: { title: 'Lime Song', gen: 'jubeat', unlock: '解禁I - LIME' },   // 6-30 前 pick，之后 common
  50000222: { title: 'Cube Song', gen: '音乐魔方', unlock: '' },             // 一直 pick
};
const T_0430 = Date.parse('2026-05-01T20:00:00+08:00') / 1000;
const T_0701 = Date.parse('2026-07-01T20:00:00+08:00') / 1000;

test('按天生效：解禁I 的谱面在 2026-06-30 之后从 PICK UP 掉到 COMMON', () => {
  const raw = [
    // 6-30 之前打的解禁I 曲目（当时服务器算 pick），之后再没打过
    { t: T_0430, sid: '50000111', d: 1, lv: 9, rate: 90, sc: 950000, rating: 100, scope: 'pick' },
    // 本代曲，6-30 之后打的
    { t: T_0701, sid: '50000222', d: 1, lv: 9, rate: 80, sc: 940000, rating: 90, scope: 'pick' },
  ];
  const rows = normalize(raw, EP_META);
  const day = buildDaily(rows, { scopeOf: (r, dayTs) => heuristicScope(EP_META, r.sid, dayTs) });
  const [d1, d2] = day.daily;

  // 5-01：解禁I 还算 pick → 两张都在 PICK UP 池
  assert.equal(d1.date, '2026-05-01');
  assert.equal(d1.pickTotal, 100);
  assert.equal(d1.commonTotal, 0);
  // 7-01：换代后解禁I 变 common → 那张掉进 COMMON，PICK UP 只剩本代曲
  assert.equal(d2.date, '2026-07-01');
  assert.equal(d2.commonTotal, 100);
  assert.equal(d2.pickTotal, 90);
  assert.ok(d2.total < d1.total + 90 + 1, '换代当天 PICK UP 池要缩水（真实回落）');

  // 这条换代只影响 50000111
  const trans = epochTransitions(EP_META);
  assert.deepEqual(trans.map((x) => [x.sid, x.before, x.after]), [['50000111', 'pick', 'common']]);
  // notes 里要写明白这是服务器换代，不是数据错
  const m = buildModel(rows, EP_META);
  assert.ok(m.algorithmNotes.some((n) => n.includes('规则换代') && n.includes('2026-06-30')), '换代要提示');
});

test('buildDaily 默认仍按行上的 scope 走（老调用的兼容路径）', () => {
  const rows = normalize([
    { t: T_0430, sid: '50000111', d: 1, lv: 9, rate: 90, sc: 950000, rating: 100, scope: 'pick' },
    { t: T_0701, sid: '50000111', d: 1, lv: 9, rate: 92, sc: 960000, rating: 102, scope: 'common' },
  ], EP_META);
  const day = buildDaily(rows);
  assert.equal(day.daily[0].pickTotal, 100);
  assert.equal(day.daily[1].commonTotal, 102, '原始口径下第二局自己换池了');
});

// ---------- scopeAt：tag 优先，其次 99 段 / 本代 / 解禁 I·II 换代 ----------

test('scopeAt / scopeAtChart / scopeSrcAt 的取值优先级', () => {
  const meta = {
    1: { gen: 'jubeat', unlock: '解禁I - LIME' },
    2: { gen: 'jubeat', unlock: '解禁II - CHERRY' },
    3: { gen: '音乐魔方' },
    4: { gen: 'saucer', unlock: '' },
  };
  assert.equal(scopeAt(meta, null, 1, T_BEFORE), 'pick');
  assert.equal(scopeAt(meta, null, 1, T_AFTER), 'common');
  assert.equal(scopeAt(meta, null, 2, T_BEFORE), 'common');
  assert.equal(scopeAt(meta, null, 2, T_AFTER), 'pick');
  assert.equal(scopeAt(meta, null, 3, T_BEFORE), 'pick');
  assert.equal(scopeAt(meta, null, 4, T_AFTER), 'common');
  assert.equal(scopeAt(meta, null, '99000001', T_AFTER), 'pick', '99 段 = 二期新曲库');
  assert.equal(scopeAt(meta, null, 'unknown', T_AFTER), 'common');
  assert.equal(SCOPE_BOUND_TS, 1782748800);
  assert.equal(SCOPE_BOUND_TS, Date.parse('2026-06-30T00:00:00+08:00') / 1000);

  // tag 压过换代规则
  const tags = { items: { 1: { scope: 'common' }, 2: { scope: 'pick' }, 99000001: { scope: 'common' } } };
  assert.equal(scopeAt(meta, tags, 1, T_BEFORE), 'common');
  assert.equal(scopeAt(meta, tags, 2, T_AFTER), 'pick');
  assert.equal(scopeAt(meta, tags, '99000001', T_AFTER), 'common');

  // 难度级覆盖（charts[d]）优先于整首歌
  const tags2 = { items: { 1: { scope: 'pick', charts: { 3: 'common', 2: { scope: 'common' } } } } };
  assert.equal(scopeAtChart(meta, tags2, 1, 3, T_AFTER), 'common');
  assert.equal(scopeAtChart(meta, tags2, 1, 2, T_AFTER), 'common');
  assert.equal(scopeAtChart(meta, tags2, 1, 1, T_AFTER), 'pick');

  // 来源
  assert.equal(scopeSrcAt(meta, tags2, 1, 1), 'tag');
  assert.equal(scopeSrcAt(meta, tags2, 1, 3), 'tag');
  assert.equal(scopeSrcAt(meta, null, 1, 1), 'guess');
  assert.equal(scopeSrcAt(meta, null, '99000001', 1), 'guess');
  assert.equal(scopeSrcAt(meta, null, 'no-meta-sid', 1), 'default');
});

test('buildModel 吃 tags（opts 或 meta.__tags）：分池按 tag 算，totals 对比纯启发式', () => {
  const raw = [
    rec(10000001, 1, 8, 70, 950000, 70.7),      // 启发式 common，tag 说 pick
    rec(10000002, 3, 9, 80, 960000, 90.9),      // 启发式 pick，tag 说 common
  ];
  const rows = normalize(raw, META);
  const tags = { items: { 10000001: { scope: 'pick' }, 10000002: { scope: 'common' } } };

  const withTags = buildModel(rows, META, { tags });
  assert.equal(withTags.scopeAudit.charts.tag, 2);
  assert.equal(withTags.scopeAudit.charts.guess, 0);
  assert.equal(withTags.best60Common[0].sid, '10000002');
  assert.equal(withTags.best60Pick[0].sid, '10000001');
  // 两池都没满 30 → 合计 = 两张之和，tag 与启发式只换了池子，合计不变
  assert.equal(withTags.scopeAudit.totals.current, 161.6);
  assert.equal(withTags.scopeAudit.totals.guessOnly, 161.6);

  // meta.__tags 走同一条路（report.mjs 的两参数调用）
  const metaWithTags = { ...META };
  Object.defineProperty(metaWithTags, '__tags', { value: tags, enumerable: false });
  const viaMeta = buildModel(rows, metaWithTags);
  assert.deepEqual(viaMeta.best60.map((r) => r.chart), withTags.best60.map((r) => r.chart));
});

// ---------- 服务器榜单：loadRatingInfo / reconcile / ruleCheck ----------

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('loadRatingInfo：读真实截包预览，坏文件/没榜单 → null', () => {
  const real = loadRatingInfo(ROOT, { fs, path });
  assert.ok(real, 'data/capture/rating/rating_info.json 应当能读出来');
  assert.equal(real.common.length + real.pickup.length, 60);
  assert.equal(real.ratingValue, 5300.9);
  assert.equal(real.ratingName, 'VIOLET');
  assert.ok(real.common.every((x) => x.chart === x.sid + '_' + x.d && Number.isFinite(x.rating)));

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-ri-'));
  try {
    assert.equal(loadRatingInfo(dir, { fs, path }), null);
    mkdirSync(path.join(dir, 'data'), { recursive: true });
    writeFileSync(path.join(dir, 'data', 'rating-info.json'), '{ nope');
    assert.equal(loadRatingInfo(dir, { fs, path }), null);
    writeFileSync(path.join(dir, 'data', 'rating-info.json'), JSON.stringify({ foo: 1 }));
    assert.equal(loadRatingInfo(dir, { fs, path }), null);
    // 优先读 data/rating-info.json（fetch 写的位置）
    writeFileSync(path.join(dir, 'data', 'rating-info.json'), JSON.stringify({
      list_common: [{ songId: 1, diff: 3, rating: 10, name: 'A' }],
      list_pickup: [{ songId: 2, diff: 2, rating: 20, name: 'B' }],
      rating_value: 30, rating_name: 'GREY',
    }));
    const got = loadRatingInfo(dir, { fs, path });
    assert.equal(got.ratingValue, 30);
    assert.equal(got.ratingName, 'GREY');
    assert.deepEqual(got.common[0], { sid: '1', d: 3, rating: 10, title: 'A', artist: '', pic: '', hard: false, chart: '1_3' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildRuleCheck：逐张比对服务器榜单，缺/多/一致都算得对', () => {
  const ratingInfo = {
    common: [
      { sid: '1', d: 1, rating: 10, title: 'A', chart: '1_1' },
      { sid: '2', d: 1, rating: 20, title: 'B', chart: '2_1' },
    ],
    pickup: [
      { sid: '3', d: 1, rating: 30, title: 'C', chart: '3_1' },
    ],
  };
  const ok = buildRuleCheck({
    common: [{ sid: '1', d: 1, rating: 10, title: 'A', chart: '1_1' }, { sid: '2', d: 1, rating: 20, title: 'B', chart: '2_1' }],
    pickup: [{ sid: '3', d: 1, rating: 30, title: 'C', chart: '3_1' }],
    ratingInfo,
  });
  assert.deepEqual(ok.common, { ok: 2, missing: [], extra: [] });
  assert.deepEqual(ok.pickup, { ok: 1, missing: [], extra: [] });
  assert.equal(ok.ok, true);
  assert.equal(ok.ratingOk, 3);

  // 我们把它放错池 + 少一张 + 多一张 + 单曲值不同
  const bad = buildRuleCheck({
    common: [{ sid: '1', d: 1, rating: 10, title: 'A', chart: '1_1' }, { sid: '9', d: 1, rating: 5, title: 'X', chart: '9_1' }],
    pickup: [{ sid: '3', d: 1, rating: 31, title: 'C', chart: '3_1' }],
    ratingInfo,
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.common.missing.map((x) => x.chart), ['2_1']);
  assert.deepEqual(bad.common.extra.map((x) => x.chart), ['9_1']);
  assert.equal(bad.pickup.ok, 1);
  assert.equal(bad.ratingOk, 1, '只有 A 的单曲值对得上');
  assert.deepEqual(bad.ratingDiff.map((x) => x.chart || x.sid + '_' + x.d), ['3_1']);
  assert.equal(buildRuleCheck({ common: [], pickup: [], ratingInfo: null }), null);
});

test('reconcile：≤0.2 算一致，来源优先 rating_info → tags.serverTotal → fetch-meta', () => {
  const rows = normalize([rec(10000001, 1, 8, 70, 950000, 70.7)], META);
  const base = buildModel(rows, META);
  const computed = base.currentTotal;

  // 三个来源都在时，rating_info 说话
  const m = buildModel(rows, META, {
    ratingInfo: { common: [], pickup: [], ratingValue: 5300.9, ratingName: 'VIOLET', at: 'x' },
    tags: { items: {}, serverTotal: 9999 },
    fetchMeta: { server: 1111 },
  });
  assert.equal(m.reconcile.server, 5300.9);
  assert.equal(m.reconcile.ratingName, 'VIOLET');
  // tag 文件里的 serverTotal 是第二优先
  const m2 = buildModel(rows, META, { tags: { items: {}, serverTotal: 5300.9 }, fetchMeta: { server: 1111 } });
  assert.equal(m2.reconcile.server, 5300.9);
  // 都没有 → 用 fetch-meta
  const m3 = buildModel(rows, META, { fetchMeta: { server: 5300.9 } });
  assert.equal(m3.reconcile.server, 5300.9);

  // 0.1 的尾差算一致，0.3 不算
  const near = buildModel(rows, META, { fetchMeta: { server: computed - 0.1 } });
  assert.equal(near.reconcile.delta, 0.1);
  assert.ok(near.algorithmNotes.find((n) => n.includes('服务器对账')).includes('口径一致'));
  const off = buildModel(rows, META, { fetchMeta: { server: computed - 0.3 } });
  const offNote = off.algorithmNotes.find((n) => n.includes('服务器对账'));
  assert.ok(offNote.includes('0.3') && !offNote.includes('现在口径一致'), '差 0.3 不能判成一致');
});

test('真实快照 + 真实 tag + 服务器榜单：本地 best60 与服务器逐张一致', (t) => {
  const tags = loadTags(path.join(ROOT, 'data', 'song-tags.json'));
  const ratingInfo = loadRatingInfo(ROOT, { fs, path });
  if (!tags || !ratingInfo) { t.skip('没有 capture 夹具（song-tags.json / rating_info.json）'); return; }

  const raw = JSON.parse(readFileSync(REAL_SNAPSHOT, 'utf8'));
  const meta = loadMeta(ROOT, { fs, path });
  const rows = normalize(raw, meta);
  const m = buildModel(rows, meta, { tags, ratingInfo });

  // 1) 合计与服务器一致（0.1 尾差来自服务端未舍入求和）
  assert.equal(m.reconcile.computed, 5301);
  assert.equal(m.reconcile.server, 5300.9);
  assert.ok(Math.abs(m.reconcile.delta) <= 0.2, `delta=${m.reconcile.delta}`);
  // 2) 分池逐张一致
  assert.equal(m.ruleCheck.common.ok, ratingInfo.common.length);
  assert.equal(m.ruleCheck.pickup.ok, ratingInfo.pickup.length);
  assert.equal(m.ruleCheck.ok, true, JSON.stringify({ c: m.ruleCheck.common, p: m.ruleCheck.pickup }));
  assert.equal(m.ruleCheck.ratingOk, 60);
  // 3) 两池各 30，且和 finalCommon/finalPick 是同一批
  assert.equal(m.best60Common.length, 30);
  assert.equal(m.best60Pick.length, 30);
  assert.equal(m.best60.length, 60);
  // 4) 只有 1 张谱面的 tag 口径与启发式不同（其余靠换代规则就对上了）
  assert.ok(m.scopeAudit.flipTotal <= 3, `flipTotal=${m.scopeAudit.flipTotal}`);
  // 5) 纯启发式（不含 tag）也应该接近服务器（换代的功劳），tag 只是补最后一张
  assert.ok(Math.abs(m.scopeAudit.totals.guessOnly - m.reconcile.server) <= 5);
});

// ---------- 单曲值公式：round 而不是 floor ----------

test('ratingOf 是四舍五入到 0.1：真实快照里服务端 rating 逐条相等，floor 会挂', () => {
  const raw = JSON.parse(readFileSync(REAL_SNAPSHOT, 'utf8'));
  const withRating = raw.filter((r) => r.rating != null);
  assert.equal(withRating.length, raw.length, '基线快照每条都有服务端 rating');

  let roundBad = 0, floorBad = 0;
  const floor1 = (v) => Math.floor(Math.round(v * 10 * 1e6) / 1e6) / 10;   // 老实现
  for (const r of withRating) {
    if (ratingOf(r.lv, r.rate) !== Number(r.rating)) roundBad += 1;
    if (floor1((Number(r.lv) * 12.5 * Number(r.rate)) / 99) !== Number(r.rating)) floorBad += 1;
  }
  assert.equal(roundBad, 0, `${withRating.length} 条里按 round 复算必须条条相等`);
  assert.ok(floorBad > 0, `floor 口径必须挂出来（实测 ${floorBad}/${withRating.length} 条低 0.1）`);
});

test('ratingOf 固定向量：服务端会进位的那几条', () => {
  // 这三条的解析值分别是 64.5858… / 47.8989… / 81.2929…，服务端给的是 64.6 / 47.9 / 81.3
  assert.equal(ratingOf(8, 63.94), 64.6);
  assert.equal(ratingOf(5, 75.87), 47.9);
  assert.equal(ratingOf(8, 80.48), 81.3);
  // 正好落在 0.1 的整数格上时不能被浮点噪声推下去
  assert.equal(ratingOf(10, 99), 125);
  assert.equal(ratingOf(1, 0), 0);
});

test('rateForRating 是 ratingOf 的逆：反解回去正算能复原（round 边界自洽）', () => {
  const lvs = [1, 2, 3.5, 5, 6.7, 8, 9, 9.1, 9.7, 10, 10.5, 11.2, 12];
  let checked = 0;
  for (const lv of lvs) {
    const maxTarget = ratingOf(lv, 100);          // 这个定数能打到的上限
    for (let t = 1; t <= maxTarget + 1e-9; t += 0.1) {
      const target = Math.round(t * 10) / 10;
      const rate = rateForRating(lv, target);
      assert.equal(ratingOf(lv, rate), target, `lv=${lv} target=${target} rate=${rate}`);
      assert.ok(rate <= 100 + 1e-9, '能打到的目标不该要求 >100% 的达成率');
      checked += 1;
    }
    // 单调：要更高的单曲值，就得更高的达成率
    const hi = rateForRating(lv, Math.min(maxTarget, 50) + 1);
    const lo = rateForRating(lv, Math.min(maxTarget, 50));
    assert.ok(hi > lo, `lv=${lv} 反解应当单调递增`);
  }
  assert.ok(checked > 1000, '至少覆盖 1000 个 (定数, 目标) 组合');
});

test('chartTable.rateToEnter 反解回去能拿到目标单曲值（真实快照 500 张）', () => {
  const raw = JSON.parse(readFileSync(REAL_SNAPSHOT, 'utf8'));
  const metaPath = new URL('../data/songs-meta.json', import.meta.url);
  const songsMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const rows = normalize(raw, songsMeta);
  const m = buildModel(rows, songsMeta);
  const rateToEnter = m.chartTable.filter((c) => c.rateToEnter);
  assert.ok(rateToEnter.length > 0, '基线快照里应当有能反解的谱面');
  for (const c of rateToEnter) {
    const target = Math.round((c.gapToCutoff > 0 ? c.bestRating + c.gapToCutoff : c.bestRating) * 10) / 10;
    assert.equal(ratingOf(c.lv, c.rateToEnter), target, `${c.chart} 按 rateToEnter 打应当拿到 ${target}`);
  }
});

// ---------- 服务器对账（reconcile） ----------

test('reconcile：拿不到服务器数值时整块为 null', () => {
  const m = build([rec(10000001, 1, 8, 70, 950000, 70.7), rec(10000002, 3, 9, 80, 960000, 90.9)]);
  assert.equal(m.reconcile, null);
  assert.ok(!m.algorithmNotes.some((n) => n.includes('服务器对账')), '没有对账数据就不要提示');
});

test('reconcile：server/computed/delta/at 与 songNum', () => {
  const rows = normalize([rec(10000001, 1, 8, 70, 950000, 50), rec(10000002, 3, 9, 80, 960000, 60)], META);
  const fetchMeta = { server: 100, songNum: 464, at: '2026-12-08T04:20:53.717Z' };
  const m = buildModel(rows, META, { fetchMeta });
  assert.deepEqual(m.reconcile, {
    server: 100,
    computed: 110,          // 50 + 60，两池都没满 30 → 全进 best60
    delta: 10,              // 正数 = 本地更高
    at: '2026-12-08T04:20:53.717Z',
    songNum: 464,
  });
  assert.equal(m.reconcile.computed, m.scopeAudit.totals.current, 'computed 就是现口径 best60 合计');

  // 服务器更高 → delta 为负
  const hi = buildModel(rows, META, { fetchMeta: { server: 130, at: null } });
  assert.equal(hi.reconcile.delta, -20);
  assert.equal(hi.reconcile.at, null);
  assert.ok(!('songNum' in hi.reconcile), '没给 songNum 就不要造一个');
});



test('buildReconcile 容错：server 不是数字就当没有', () => {
  assert.equal(buildReconcile({ fetchMeta: null, computed: 100 }), null);
  assert.equal(buildReconcile({ fetchMeta: { server: NaN }, computed: 100 }), null);
  assert.equal(buildReconcile({ fetchMeta: { server: 'abc' }, computed: 100 }), null);
  assert.deepEqual(buildReconcile({ fetchMeta: { server: '5300.9', at: 'x' }, computed: 5363.4 }),
    { server: 5300.9, computed: 5363.4, delta: 62.5, at: 'x' });
});

test('loadFetchMeta：吃 number / 字符串 / 对象，缺 jubilityServer 就 null', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-fm-'));
  try {
    const write = (name, obj) => {
      const f = path.join(dir, name);
      writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
      return f;
    };
    assert.equal(loadFetchMeta(path.join(dir, 'nope.json'), { fs, path }), null);
    assert.equal(loadFetchMeta(write('bad.json', '{ nope'), { fs, path }), null);
    assert.equal(loadFetchMeta(write('plain.json', { records: 1145 }), { fs, path }), null);

    const num = loadFetchMeta(write('n.json', {
      fetchedAt: '2026-12-07T16:20:56.360Z', jubilityServer: 5300.9, songNum: 464,
    }), { fs, path });
    assert.deepEqual({ server: num.server, songNum: num.songNum, at: num.at },
      { server: 5300.9, songNum: 464, at: '2026-12-07T16:20:56.360Z' });

    const str = loadFetchMeta(write('s.json', { jubilityServer: '5,300.9', songNum: '464' }), { fs, path });
    assert.equal(str.server, 5300.9);
    assert.equal(str.songNum, 464);

    const obj = loadFetchMeta(write('o.json', { jubilityServer: { value: 5300.9 } }), { fs, path });
    assert.equal(obj.server, 5300.9);
    assert.equal(obj.songNum, null);

    // 传目录：自动找目录下的 fetch-meta.json
    const f = path.join(dir, 'fetch-meta.json');
    writeFileSync(f, JSON.stringify({ jubilityServer: 5300.9 }));
    assert.equal(loadFetchMeta(dir, { fs, path }).server, 5300.9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadMeta 把 fetch-meta 挂在非枚举 __fetch 上，buildModel 不用改调用方就能对账', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-meta-'));
  try {
    mkdirSync(path.join(dir, 'data'), { recursive: true });
    writeFileSync(path.join(dir, 'data', 'songs-meta.json'), JSON.stringify({
      10000001: { title: 'Old Gen Song', gen: 'jubeat', unlock: '' },
    }));
    writeFileSync(path.join(dir, 'data', 'fetch-meta.json'), JSON.stringify({
      fetchedAt: '2026-12-08T00:00:00.000Z', jubilityServer: 5300.9, songNum: 464,
    }));

    const meta = loadMeta(dir, { fs, path });
    assert.equal(meta['10000001'].gen, 'jubeat');
    assert.equal(meta.__fetch.server, 5300.9);
    assert.ok(!Object.keys(meta).includes('__fetch'), '__fetch 不能出现在 sid 表里');
    assert.ok(!Object.keys({ ...meta }).includes('__fetch'), '展开也看不见');

    const rows = normalize([rec(10000001, 1, 8, 70, 950000, 70.7)], meta);
    const m = buildModel(rows, meta);          // 模拟 report.mjs 的两参数调用
    assert.equal(m.reconcile.server, 5300.9);
    assert.equal(m.reconcile.computed, 70.7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- lib/song-tags.mjs ----------
test('loadTags：文件不存在 / 坏 JSON / 空对象 → null，不抛', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-tags-'));
  try {
    assert.equal(loadTags(path.join(dir, 'nope.json')), null);
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{ nope');
    assert.equal(loadTags(bad), null);
    const empty = path.join(dir, 'empty.json');
    writeFileSync(empty, JSON.stringify({ generatedAt: 'x', items: {} }));
    assert.equal(loadTags(empty), null);
    const wrong = path.join(dir, 'wrong.json');
    writeFileSync(wrong, JSON.stringify({ items: { 1: { scope: 'unknown' } } }));
    assert.equal(loadTags(wrong), null, 'scope 不合法 → 当没有');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveTags / loadTags / scopeOfTags 往返一致（原子写）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-tags-'));
  try {
    const file = path.join(dir, 'nested', 'song-tags.json');
    const written = saveTags({
      generatedAt: '2026-12-08T12:00:00.000Z',
      source: 'capture',
      roleid: 1007953,
      items: {
        10000036: { scope: 'common', title: 'bass 2 bass', gen: 'jubeat', by: 'api-field:musicType' },
        10000045: { scope: 'PICK', title: 'Chance and Dice' },   // 大小写不敏感
        99999999: { title: '没有 scope 的条目' },                  // 丢掉
      },
    }, file);
    assert.equal(written, file);
    assert.ok(readFileSync(file, 'utf8').length > 0, '目录不存在也要建出来');

    const tags = loadTags(file);
    assert.equal(tags.source, 'capture');
    assert.equal(tags.roleid, '1007953');
    assert.deepEqual(Object.keys(tags.items).sort(), ['10000036', '10000045']);
    assert.equal(scopeOfTags(tags, '10000036'), 'common');
    assert.equal(scopeOfTags(tags, '10000045'), 'pick');
    assert.equal(scopeOfTags(tags, 10000036), 'common', '数字 sid 也能问');
    assert.equal(scopeOfTags(tags, '99999999'), null);
    assert.equal(scopeOfTags(null, '10000036'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scopeOfTags 也吃裸 items map（capture 直接落 map 的写法）', () => {
  const tags = { 10000036: { scope: 'pick' }, 10000045: 'common' };
  assert.equal(scopeOfTags(tags, '10000036'), 'pick');
  assert.equal(scopeOfTags(tags, '10000045'), 'common');
  assert.equal(scopeOfTags(tags, '404'), null);
});
