// 新抓取数据规范：无损 JSON、规范 record 构造/校验、复合键合并、玩家白名单、多角色隔离存储。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseJsonLossless, quoteUnsafeIntegers } from '../lib/lossless-json.mjs';
import {
  buildSpecRecord, validateSpecRecord, buildPlayerSnapshot, whitelistNormalized,
  mergeSpecRecords, compositeKey, readDensity, readSegmentTiming, bundleSummary,
  BUNDLE_FORMAT, BUNDLE_VERSION,
} from '../lib/bundle.mjs';
import {
  openProfile, writeActiveProfile, readActiveRoleid, listProfiles, writeProfileState,
  bundleName,
} from '../lib/profile-store.mjs';

test('无损 JSON：超过安全整数的 id 保留全部十进制字符，短数字/字符串不受影响', () => {
  const txt = '{"id":12345678901234567890,"small":42,"float":1.5,"str":"12345678901234567890 \\"x\\"","neg":-1234567890123456789}';
  const j = parseJsonLossless(txt);
  assert.equal(j.id, '12345678901234567890');
  assert.equal(j.small, 42);
  assert.equal(j.float, 1.5);
  assert.equal(j.str, '12345678901234567890 "x"');
  assert.equal(j.neg, '-1234567890123456789');
  assert.deepEqual(JSON.parse(quoteUnsafeIntegers('[9007199254740993,1]')), ['9007199254740993', 1]);
});

test('density / segmentTiming：按规范计算，MISS>0 或样本不齐时省略', () => {
  const density = Array(120).fill(0);
  density[0] = 2; density[1] = 1;
  assert.deepEqual(readDensity(density), density);
  assert.equal(readDensity(Array(119).fill(1)), undefined);
  assert.deepEqual(readSegmentTiming(density, 3, 0, [1, 3, 10]), [2, 10, ...Array(118).fill(null)]);
  assert.equal(readSegmentTiming(density, 3, 1, [1, 3, 10]), undefined, 'MISS>0 必须省略');
  assert.equal(readSegmentTiming(density, 3, 0, [1, 3]), undefined, '样本数不齐必须省略');
  assert.equal(readSegmentTiming(density, 4, 0, [1, 3, 10, 0]), undefined, 'notes 与密度合计不一致');
});

function mergedRecord(over = {}) {
  const graph = Array(120).fill(0); graph[0] = 2; graph[1] = 1; graph[2] = 1;
  return {
    id: '12345678901234567890', playTime: 1797811200, songId: '40000045', diff: 11,
    lv: 10.5, score: 982345, grade: 8, musicRate: 98.4, name: '示例歌曲', artist: '示例艺术家',
    notes: 120, length: 120, radar: { notes: 20, peak: 15, slide: 10, handTrip: 5, hold: 0, chord: 10 },
    maxCombos: 100, perfect: 100, great: 10, good: 5, poor: 3, miss: 2, fast: 4, slow: 2,
    isHard: 1, easyMode: 0, isFc: 0, isExc: 0, markerId: 1001, exScore: 360,
    judgeErrors: [1, 2, 3, -1], miss: 2,
    exJPerfect: 90, exPerfect: 20, exGreat: 5, exGood: 3, exPoor: 1, exMiss: 1,
    pic: 'https://example/p.png', clear: true, newRecord: [1, 2, 3], likeCount: 9,
    exJud: { jp: 90, p: 20, g: 5, gd: 3, po: 1, ms: 1 }, delay: 0,
    detailSongId: '40000045', detailDiff: 11, detailScore: 982345,
    ...over,
  };
}
function fullMerged(over = {}) {
  const r = mergedRecord(over);
  r.miss = 0; r.miss = 0;
  r.judgeErrors = [1, 2, 3, -1, 0];
  r.miss = 0;
  // 120 音：密度 2+1+1，其余为 0；但只有 3 段，总 sample 数 4 ≠ 120 → segmentTiming 会省略；这里单独用一个全 1 密度的样例
  const graph = Array(120).fill(1);
  return Object.assign(r, { musicGraph: graph, judgeErrors: Array.from({ length: 120 }, (_, i) => (i % 3) - 1), miss: 0, notes: 120 });
}

test('buildSpecRecord：字段白名单/派生 g,exc/hard 保留/删掉 pic、scope*、raw 等旧字段', () => {
  const density = Array(120).fill(1);
  const errors = Array.from({ length: 120 }, (_, i) => (i % 3) - 1);
  const raw = mergedRecord({ miss: 0, judgeErrors: errors, density, segmentTiming: readSegmentTiming(density, 120, 0, errors) });
  raw.musicRate = 98.4;
  const { record, reason } = buildSpecRecord(raw);
  assert.equal(reason, '');
  assert.equal(record.id, '12345678901234567890');
  assert.equal(record.d, 11);
  assert.equal(record.hard, true);
  assert.equal(record.exc, false);
  assert.equal(record.g, 8);
  assert.equal(record.title, '示例歌曲');
  assert.equal(record.artist, '示例艺术家');
  assert.equal(record.rating, undefined, '单局 rating 可选，规范重构里不导出');
  assert.equal(record.pic, undefined);
  assert.equal(record.name, undefined);
  assert.equal(record.scopeNow, undefined);
  assert.equal(record.clear, undefined);
  assert.equal(record.likeCount, undefined);
  assert.equal(record.detailScore, undefined);
  assert.deepEqual(record.jud, { p: 100, g: 10, gd: 5, po: 3, ms: 0 });
  assert.equal(record.density.length, 120);
  assert.equal(record.segmentTiming.length, 120);
  assert.equal(record.segmentTiming[0], -1);
  assert.equal(record.err, 0, 'err 取调用方算好的 delay 平均值');
  assert.doesNotThrow(() => validateSpecRecord(record));
});

test('buildSpecRecord：0 分记录合法导出、exc 由分数计算、占位 ex=0 省略', () => {
  const raw = mergedRecord({ id: '0', score: 0, grade: 1, musicRate: 0, exScore: 0, perfect: 0, great: 0, good: 0, poor: 0, miss: 1, diff: 3,
    detailDiff: 3, detailScore: 0, isHard: 0, isExc: 0, exJud: { jp: 0, p: 0, g: 0, gd: 0, po: 0, ms: 1 },
    judgeErrors: [], density: undefined, segmentTiming: undefined, delay: null });
  const { record } = buildSpecRecord(raw);
  assert.ok(record);
  assert.equal(record.id, '0');
  assert.equal(record.sc, 0);
  assert.equal(record.g, 1);
  assert.equal(record.ex, undefined, 'exScore=0 且 exJud 有值，按占位省略');
  const exc = buildSpecRecord(mergedRecord({ score: 1000000, grade: 9, detailScore: 1000000, isExc: 1, musicRate: 100 }));
  assert.equal(exc.record.g, 9);
  assert.equal(exc.record.exc, true);
});

test('buildSpecRecord：列表与详情的 songId/难度/分数/评级冲突时不导出', () => {
  assert.match(buildSpecRecord(mergedRecord({ detailScore: 1 })).reason, /详情 score 与列表不一致/);
  assert.match(buildSpecRecord(mergedRecord({ detailSongId: '999' })).reason, /详情 songId 与列表不一致/);
  assert.match(buildSpecRecord(mergedRecord({ detailDiff: 1 })).reason, /详情 diff 与列表不一致/);
  assert.match(buildSpecRecord(mergedRecord({ grade: 9 })).reason, /grade 与 score 不一致/);
  assert.match(buildSpecRecord(mergedRecord({ diff: 4 })).reason, /diff 不合法/);
  assert.match(buildSpecRecord(mergedRecord({ score: 1000000, grade: 9, detailScore: 1000000, isExc: 0 })).reason, /isExc 与 score 不一致/);
});

test('validateSpecRecord：d 允许 1/2/3/9/10/11，拒绝旧限制与越界字段', () => {
  const base = { id: '123', t: 1797811200, sid: '40000045', d: 9, lv: 10.5, sc: 982345, g: 8, rate: 98.4, title: 'T', artist: 'A' };
  assert.doesNotThrow(() => validateSpecRecord(base));
  for (const d of [1, 2, 3, 9, 10, 11]) assert.doesNotThrow(() => validateSpecRecord({ ...base, d }));
  for (const d of [0, 4, 12, '3']) assert.throws(() => validateSpecRecord({ ...base, d }), /d 必须/);
  assert.throws(() => validateSpecRecord({ ...base, id: 123 }), /id 必须是/);
  assert.throws(() => validateSpecRecord({ ...base, id: '00123' }), /id 必须是/);
  assert.throws(() => validateSpecRecord({ ...base, t: 0 }), /t 必须/);
  assert.throws(() => validateSpecRecord({ ...base, g: 7 }), /g 必须与 sc/);
  assert.throws(() => validateSpecRecord({ ...base, rate: 1001 }), /rate 必须/);
  assert.throws(() => validateSpecRecord({ ...base, exc: true }), /exc 必须/);
  assert.throws(() => validateSpecRecord({ ...base, title: 'a\u0001b' }), /title 必须/);
  assert.throws(() => validateSpecRecord({ ...base, segments: 'short' }), /segments 必须是 40 位/);
  assert.throws(() => validateSpecRecord({ ...base, segmentTiming: Array(120).fill(null) }), /需要同时有 density/);
  const badSeg = Array(120).fill(0); badSeg[0] = null;
  assert.throws(() => validateSpecRecord({ ...base, density: Array(120).fill(1), segmentTiming: badSeg }), /segmentTiming/);
});

test('mergeSpecRecords：复合键去重/同键补可选字段/基本字段冲突保留旧值/不同玩家互不干扰', () => {
  const mk = (over = {}) => {
    const r = buildSpecRecord(mergedRecord({
      miss: 0, judgeErrors: [], density: undefined, segmentTiming: undefined, ...over,
    })).record;
    return r;
  };
  const a1 = mk();
  const a1b = mk(); delete a1b.combo; a1b.fast = 4; // 缺 combo 的旧记录
  const a2 = mk({ id: '12345678901234567891' }); // 不同 id
  const a3 = mk({ diff: 2, detailDiff: 2 }); // 同 id/时间/曲目但基础难度不同 → 另一张谱
  const first = mergeSpecRecords([], [a1b, a2, a3], { roleid: '1001' });
  assert.equal(first.added, 3);
  assert.equal(first.records.length, 3);
  // 同键补 combo
  const second = mergeSpecRecords(first.records, [a1], { roleid: '1001' });
  assert.equal(second.added, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.records.find((r) => r.id === a1.id && r.d === 11).combo, a1.combo);
  assert.equal(second.records.find((r) => r.id === a2.id).combo, a2.combo);
  // 同键但 sc 不同（冲突）→ 保留旧值、记冲突
  const conflict = mk({ score: 999999, grade: 8, detailScore: 999999 });
  const third = mergeSpecRecords(first.records, [conflict], { roleid: '1001' });
  assert.equal(third.conflicts, 1);
  assert.equal(third.records.find((r) => r.id === a1.id && r.d === 11).sc, a1.sc);
  // 同一份记录放到另一个 roleid 的命名空间：key 不同
  assert.notEqual(compositeKey(a1, { roleid: '1001' }), compositeKey(a1, { roleid: '2002' }));
  const other = mergeSpecRecords([], [a1], { roleid: '2002' });
  assert.equal(other.added, 1);
});

test('玩家资料白名单：只保留规范字段，去掉 raw/extras/社交/装扮/头像 URL', () => {
  const raw = {
    name: 'Tester', nickName: 'Tester', lv: 54, exp: 159496, expMax: 159500, rating: 5300.9, ratingName: 'VIOLET',
    songs: 464, achieves: 145, badges: 128, fans: 4, following: 5, vip: 0, monikerName: 'x', lableList: [{ text: 'y' }],
    avatar: 'https://x/a.png', roleId: 13387, raw: { giant: 'x' }, extras: { musicMap: { list: [] } },
    rank: { jubility: 708, role: 163, size: 1000 },
    grades: [{ grade: 8, count: 210 }, { grade: 8, count: 2 }, { grade: 9, count: 18 }],
    radar: { mine: { acc: 91.2, peak: 17.8 }, avg: { acc: 82.5 }, dimInfo: { acc: { count: 1, total: 2, efficiency: 0.5 } }, totalSongs: 563 },
    unlockMap: { routes: [{ id: 1, name: 'RAINBOW', cur: 3, max: 13, color: '#fff', pic: 'x' }, { id: 2, name: 'CHERRY', cur: 15, max: 12 }] },
  };
  const n = whitelistNormalized(raw);
  assert.equal(n.name, 'Tester');
  assert.equal(n.fans, undefined); assert.equal(n.vip, undefined); assert.equal(n.monikerName, undefined);
  assert.equal(n.avatar, undefined); assert.equal(n.raw, undefined); assert.equal(n.extras, undefined); assert.equal(n.roleId, undefined);
  assert.deepEqual(n.rank, { jubility: 708, role: 163, size: 1000 });
  assert.deepEqual(n.grades, [{ grade: 8, count: 212 }, { grade: 9, count: 18 }]);
  assert.deepEqual(n.unlockMap.routes, [{ name: 'RAINBOW', cur: 3, max: 13 }], '越界 cur>max 的路线被丢弃');
  assert.equal(n.radar.mine.acc, 91.2);
  const snap = buildPlayerSnapshot(n, '2026-12-20T12:34:56Z');
  assert.equal(snap.fetchedAt, '2026-12-20T12:34:56.000Z');
  assert.equal(snap.normalized.name, 'Tester');
  assert.equal(buildPlayerSnapshot({ name: '' }, '2026-12-20T12:34:56Z'), null);
});

test('profile-store：不同 roleid 的目录/bundle/缓存完全隔离，active 指针独立', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-profile-test-'));
  try {
    const a = openProfile(root, '1001');
    const b = openProfile(root, '2002');
    assert.notEqual(a.dir, b.dir);
    assert.notEqual(a.cacheDir, b.cacheDir);
    assert.equal(path.basename(a.bundleFile), bundleName('1001'));
    fs.writeFileSync(path.join(a.listsDir, '202612.json'), '{"total":1,"pages":[{"id":1}]}');
    fs.writeFileSync(path.join(b.listsDir, '202612.json'), '{"total":2,"pages":[{"id":2},{"id":3}]}');
    assert.equal(JSON.parse(fs.readFileSync(path.join(a.listsDir, '202612.json'), 'utf8')).total, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(b.listsDir, '202612.json'), 'utf8')).total, 2);
    assert.deepEqual(listProfiles(root), []);
    fs.writeFileSync(a.bundleFile, '{}');
    writeActiveProfile(root, '2002');
    assert.equal(readActiveRoleid(root), '1001', '忽略没有数据包的角色');
    fs.writeFileSync(b.bundleFile, '{}');
    fs.unlinkSync(path.join(root, 'profiles', 'wahlap', 'active.json'));
    assert.equal(readActiveRoleid(root), null);
    writeActiveProfile(root, '2002');
    assert.equal(readActiveRoleid(root), '2002');
    writeProfileState(a, { playerName: 'Alice', records: 10, rating: 1000 });
    writeProfileState(b, { playerName: 'Bob', records: 20, rating: 2000 });
    const list = listProfiles(root);
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((x) => x.roleid).sort(), ['1001', '2002']);
    assert.equal(list.find((x) => x.roleid === '2002').name, 'Bob');
    writeActiveProfile(root, '1001');
    assert.equal(readActiveRoleid(root), '1001');
    assert.throws(() => openProfile(root, '../1001'), /roleid 不合法/);
    assert.throws(() => openProfile(root, 'abc'), /roleid 不合法/);
  } finally {
    const abs = path.resolve(root);
    const jail = path.resolve(os.tmpdir()) + path.sep;
    if (abs.startsWith(jail) && path.basename(abs).startsWith('yyj-profile-test-')) fs.rmSync(abs, { recursive: true, force: true });
  }
});

test('bundle 汇总：0 分/E/其他分开计数，格式常量固定', () => {
  assert.equal(BUNDLE_FORMAT, 'yyj-jubeat-bundle');
  assert.equal(BUNDLE_VERSION, 1);
  const b = { records: [
    { id: '1', t: 1797811200, sid: 'a', d: 3, sc: 0, lv: 1, rate: 0, g: 1 },
    { id: '2', t: 1797811201, sid: 'a', d: 3, sc: 400000, lv: 1, rate: 40, g: 1 },
    { id: '3', t: 1797811300, sid: 'b', d: 2, sc: 900000, lv: 5, rate: 90, g: 6 },
  ] };
  const s = bundleSummary(b);
  assert.equal(s.records, 3);
  assert.equal(s.zeroPlays, 1);
  assert.equal(s.ePlays, 1);
  assert.equal(s.active, 1);
  assert.equal(s.charts, 2);
  assert.equal(s.days, 1);
});
