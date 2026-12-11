// lib/ex-judgments.mjs 的契约测试（node --test tests/）。
//
// 黄金样例来自真实响应（tests/fixtures/play-analysis-sample.json 是 `play_record_detail` 的
// `data.musicDetail.song_score` 摘录，120 段图 + 66 个判定偏差 + 六项 EX 计数）。
// 期望值是该局在网站侧的单局导出结果，一个字都不能变——编码口径变了，网站那边的分段复盘、
// 判定稳定性面板会整片画错。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  readExJudgments, packSegments, summarizeTiming, readPlayAnalysis,
  backfillPlayAnalysis, PLAY_ANALYSIS_FIELDS,
} from '../lib/ex-judgments.mjs';
import * as store from '../lib/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'play-analysis-sample.json'), 'utf8'));

// ---- 临时目录（只往 os.tmpdir() 下自己的前缀目录里写，退出时删掉） ----
const TMP_ROOTS = [];
function tmpDir(tag = 'case') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-play-test-'));
  TMP_ROOTS.push(base);
  const dir = path.join(base, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
after(() => {
  for (const dir of TMP_ROOTS) {
    const full = path.resolve(dir);
    const jail = path.resolve(os.tmpdir()) + path.sep;
    if (!full.startsWith(jail) || !path.basename(full).startsWith('yyj-play-test-')) continue;
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 临时目录，删不掉就算了 */ }
  }
});

// ---------------------------------------------------------------- 黄金样例

test('真实样例：三个字段与网站侧的导出结果逐字一致', () => {
  assert.deepEqual(readPlayAnalysis(SAMPLE), {
    exJud: { jp: 50, p: 6, g: 5, gd: 5, po: 0, ms: 616 },
    segments: 'wAAAAAAAAIAAAAAAQAAAAAAAAAABWAAAAAAAAAAD',
    timing: [66, -31.5, 0, 22.5, 3, 2, 3, 8, 2, 38, 2, 1, 2, 0, 5],
  });
});

test('黄金样例的验收口径：分段 40 字符、分桶求和等于样本数、EX 六项齐全', () => {
  const { segments, timing, exJud } = readPlayAnalysis(SAMPLE);
  assert.equal(segments.length, 40);
  assert.equal(Buffer.from(segments, 'base64url').length, 30);
  assert.equal(timing.length, 15);
  assert.equal(timing[0], SAMPLE.judgeErrors.length, '第一项是样本数');
  assert.equal(timing.slice(4).reduce((a, b) => a + b, 0), SAMPLE.judgeErrors.length, '11 个桶加起来等于样本数');
  assert.equal(Math.round((timing[3] - timing[1]) * 10) / 10, 54, '网站用 P90-P10 显示中间 80% 宽度');
  assert.deepEqual(Object.keys(exJud), ['jp', 'p', 'g', 'gd', 'po', 'ms']);
  assert.equal(Object.values(exJud).reduce((a, b) => a + b, 0), 682, 'EX 分母含 MISS');
});

// ---------------------------------------------------------------- 分段表现

test('分段表现：每四段压进一个字节，第一段放最高两位', () => {
  const graph = Array.from({ length: 120 }, (_, i) => [1, 2, 3, 100][i % 4]);
  // 循环 1,2,3,100 → 编码 0,1,2,3 → 每个字节都是 0b00011011
  assert.deepEqual(Buffer.from(packSegments(graph), 'base64url'), Buffer.alloc(30, 0x1b));
  assert.equal(packSegments(Array(120).fill(1)), 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '全 1 = 全 0 比特');
  assert.equal(packSegments([1, 1, 1, 100, ...Array(116).fill(1)]).slice(0, 2), 'Aw', '第一段在最高两位');
});

test('分段表现：长度或原值不符就整条省略', () => {
  assert.equal(packSegments(Array(119).fill(1)), null);
  assert.equal(packSegments(Array(121).fill(1)), null);
  assert.equal(packSegments(Array(120).fill(0)), null, '0 不是合法原值');
  assert.equal(packSegments(Array(120).fill('1')), null, '字符串不算');
  assert.equal(packSegments(Array(120).fill(1.5)), null);
  assert.equal(packSegments(null), null);
  assert.equal(packSegments(undefined), null);
  assert.equal(readPlayAnalysis({ musicGraph: Array(119).fill(1) }).segments, undefined);
});

// ---------------------------------------------------------------- 判定稳定性

test('判定稳定性：11 个桶的边界（首桶 < -60，中间左闭右开，末桶 >= 60）', () => {
  const values = [-1000, -60, -59.9, -40, -25, -12, -4, -3.9, 4, 12, 25, 40, 60, 1000];
  assert.deepEqual(summarizeTiming(values).slice(4), [1, 2, 1, 1, 1, 2, 1, 1, 1, 1, 2]);
});

test('判定稳定性：百分位按 (n-1)×p 线性插值并保留 0.1 ms', () => {
  assert.deepEqual(summarizeTiming([0]), [1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(summarizeTiming([1, 2, 3, 4, 5]), [5, 1.4, 3, 4.6, 0, 0, 0, 0, 0, 3, 2, 0, 0, 0, 0]);
  assert.deepEqual(summarizeTiming([1, 2]).slice(1, 4), [1.1, 1.5, 1.9]);
  assert.equal(summarizeTiming([0.04])[2], 0, '四舍五入到 0.1');
});

test('判定稳定性：空数组、畸形值、越界一律省略', () => {
  assert.equal(summarizeTiming([]), null);
  assert.equal(summarizeTiming(null), null);
  assert.equal(summarizeTiming([1, 'x']), null);
  assert.equal(summarizeTiming([Number.POSITIVE_INFINITY]), null);
  assert.equal(summarizeTiming([Number.NaN]), null);
  assert.equal(summarizeTiming([10_001]), null);
  assert.equal(summarizeTiming([-10_001]), null);
  assert.notEqual(summarizeTiming([10_000, -10_000]), null, '±10,000 本身合法');
  assert.equal(readPlayAnalysis({ judgeErrors: [] }).timing, undefined, '空数组 = 这局没记录');
});

// ---------------------------------------------------------------- 完整 EX 判定

test('EX 判定：六项齐全才写；全零占位省略；jp:0 是真 0 要留', () => {
  assert.deepEqual(readExJudgments({ exJPerfect: 0, exPerfect: 3, exGreat: 0, exGood: 0, exPoor: 0, exMiss: 7 }),
    { jp: 0, p: 3, g: 0, gd: 0, po: 0, ms: 7 });
  const zero = { exJPerfect: 0, exPerfect: 0, exGreat: 0, exGood: 0, exPoor: 0, exMiss: 0 };
  assert.equal(readExJudgments(zero), null, '全零是接口占位');
  assert.equal(readPlayAnalysis(zero).exJud, undefined);
  assert.equal(readExJudgments({ ...zero, exPerfect: 1, exMiss: undefined }), null, '缺一项就不写');
  assert.equal(readExJudgments({ ...zero, exPerfect: -1, exMiss: 1 }), null);
  assert.equal(readExJudgments({ ...zero, exPerfect: 1.5, exMiss: 1 }), null);
  assert.equal(readExJudgments({ ...zero, exPerfect: '1', exMiss: 1 }), null);
  assert.equal(readExJudgments({ ...zero, exPerfect: 1_000_001 }), null);
  assert.equal(readExJudgments(null), null);
});

// ---------------------------------------------------------------- 单局字段集合

test('readPlayAnalysis 只输出拿得到的字段，字段顺序固定', () => {
  assert.deepEqual(readPlayAnalysis({}), {});
  assert.deepEqual(Object.keys(readPlayAnalysis(SAMPLE)), PLAY_ANALYSIS_FIELDS);
  assert.deepEqual(Object.keys(readPlayAnalysis({ musicGraph: Array(120).fill(2) })), ['segments']);
});

// ---------------------------------------------------------------- 旧记录补档

const PLAYS = [
  { id: 51, t: 1796500000, sid: '50000111', d: 3, sc: 900000 },
  { id: 52, t: 1796500000, sid: '50000111', d: 3, sc: 900000 },
];

function detailRow({ id = 51, playTime = 1796500000, songId = 50000111, diff = 3, score = 900000, ...rest }) {
  return { id, playTime, musicDetail: { songId, diff, song_score: { score, ...rest } } };
}

test('补档：按 id+playTime+songId+难度低三位+普通分认同一局，只补缺的字段', async () => {
  const raw = tmpDir('archive-match');
  const graph = Array.from({ length: 120 }, (_, i) => [1, 2, 3, 100][i % 4]);
  fs.writeFileSync(path.join(raw, 'details-a.ndjson'), [
    'not-json',
    JSON.stringify(detailRow({ diff: 11, musicGraph: graph, judgeErrors: [-30, 20] })),
    JSON.stringify(detailRow({ id: 52, musicGraph: graph, judgeErrors: [-30, 20] })),
  ].join('\n') + '\n');

  const rows = PLAYS.map((play) => ({ ...play }));
  assert.equal(await backfillPlayAnalysis(rows, raw), 2, '两局同键都补上');
  for (const row of rows) {
    assert.equal(row.segments, packSegments(graph), 'diff 11 & 7 = 3，和记录的 d 3 是同一张谱');
    assert.deepEqual(row.timing, summarizeTiming([-30, 20]));
    assert.equal(row.exJud, undefined);
  }
});

test('补档：任一项对不上就不动（隔壁分、隔壁难度、隔壁时间都不算同一局）', async () => {
  const raw = tmpDir('archive-miss');
  fs.writeFileSync(path.join(raw, 'details-b.ndjson'), JSON.stringify(detailRow({ judgeErrors: [1] })) + '\n');
  const rows = [
    { ...PLAYS[0], sc: 900001 },
    { ...PLAYS[0], d: 4 },
    { ...PLAYS[0], t: PLAYS[0].t + 1 },
    { ...PLAYS[0], sid: '50000112' },
  ];
  assert.equal(await backfillPlayAnalysis(rows, raw), 0);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['d', 'id', 'sc', 'sid', 't']);
});

test('补档：同局两份归档对某字段打架时只作废那个字段', async () => {
  const raw = tmpDir('archive-conflict');
  const graph = Array(120).fill(2);
  const first = detailRow({ musicGraph: graph, judgeErrors: [-10, -20] });
  const second = detailRow({ musicGraph: graph, judgeErrors: [5, 5] });
  fs.writeFileSync(path.join(raw, 'details-c1.ndjson'), JSON.stringify(first) + '\n');
  fs.writeFileSync(path.join(raw, 'details-c2.ndjson'), JSON.stringify(second) + '\n');

  const row = { ...PLAYS[0] };
  assert.equal(await backfillPlayAnalysis([row], raw), 1);
  assert.equal(row.segments, packSegments(graph), '分段两份一致，照补');
  assert.equal(row.timing, undefined, '判定偏差两份不一致，留空');
});

test('补档：幂等（第二次跑没有任何改动）、缺目录不算错、坏行跳过', async () => {
  const raw = tmpDir('archive-idempotent');
  fs.writeFileSync(path.join(raw, 'details-d.ndjson'),
    '{半截\n' + JSON.stringify(detailRow({ judgeErrors: [-1, 1] })) + '\n');
  const row = { ...PLAYS[0] };
  assert.equal(await backfillPlayAnalysis([row], raw), 1);
  const snapshot = JSON.stringify(row);
  assert.equal(await backfillPlayAnalysis([row], raw), 0, '三字段齐全后直接跳过');
  assert.equal(JSON.stringify(row), snapshot, '第二次跑不改数据');
  assert.equal(await backfillPlayAnalysis([{ ...PLAYS[0] }], path.join(raw, 'missing')), 0);
  const errors = [];
  await backfillPlayAnalysis([{ ...PLAYS[0] }], raw, (file) => errors.push(file));
  assert.deepEqual(errors, []);
});

test('补档：缺 id 的老记录不参与（宁缺勿错配）', async () => {
  const raw = tmpDir('archive-noid');
  fs.writeFileSync(path.join(raw, 'details-e.ndjson'), JSON.stringify(detailRow({ judgeErrors: [1] })) + '\n');
  const row = { t: PLAYS[0].t, sid: PLAYS[0].sid, d: PLAYS[0].d, sc: PLAYS[0].sc };
  assert.equal(await backfillPlayAnalysis([row], raw), 0);
});

// ---------------------------------------------------------------- 与增量合并的配合

test('重新抓取时旧快照的分析字段不丢，但不会错补到别的记录上', () => {
  const saved = { ...PLAYS[0], segments: 'keep-me', timing: [1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] };
  // 同一局：本轮详情没给分析字段（老快照没有 id 也认）
  const noId = { t: saved.t, sid: saved.sid, d: saved.d, sc: saved.sc };
  const merged = store.mergeRecords([saved], [noId]).records[0];
  assert.equal(merged.segments, 'keep-me');
  assert.deepEqual(merged.timing, saved.timing);

  // 同一局，本轮自己带分析字段 → 用本轮的值
  const fresh = { ...noId, exJud: { jp: 1, p: 0, g: 0, gd: 0, po: 0, ms: 0 } };
  const mergedFresh = store.mergeRecords([saved], [fresh]).records[0];
  assert.deepEqual(mergedFresh.exJud, fresh.exJud);
  assert.equal(mergedFresh.segments, 'keep-me', '本轮没给的字段仍然沿用');

  // 同键但 id 不同 → 不是同一局，一个字段都不搬
  const other = { ...noId, id: 99 };
  const mergedOther = store.mergeRecords([saved], [other]).records[0];
  assert.equal(mergedOther.segments, undefined);
  assert.equal(mergedOther.timing, undefined);
});
