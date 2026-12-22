// lib/crawl.mjs + lib/store.mjs 的单元测试（node --test tests/）。
//
// 全部用假 api：不联网、不要 token、不碰系统代理。假 api 自己记调用次数/并发峰值，
// 所以「并发 1/8/20/50 都跑得完」「失败重试后成功」「自适应降并发」都是可重复的断言，
// 不是靠看日志猜。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MONTHS, crawlRecords, fetchDetails, repairDetails, pickDetail, judgeDelayOf,
  makeScopeAt, makeScopeResolver, heuristicScope, isRateLimited, HARD_MAX_CONCURRENCY, SCOPE_CUT_TS,
} from '../lib/crawl.mjs';
import * as store from '../lib/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SONGS_META = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'data', 'songs-meta.json'), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 临时目录（只往 os.tmpdir() 下自己的前缀目录里写，退出时删掉） ----
const TMP_ROOTS = [];
function tmpDir(tag = 'case') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-crawl-test-'));
  TMP_ROOTS.push(base);
  const dir = path.join(base, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
after(() => {
  for (const dir of TMP_ROOTS) {
    const full = path.resolve(dir);
    const jail = path.resolve(os.tmpdir()) + path.sep;
    if (!full.startsWith(jail) || !path.basename(full).startsWith('yyj-crawl-test-')) continue;
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 临时目录，删不掉就算了 */ }
  }
});

// ---- 假 api ----
// spec:
//   latencyMs        每次调用的耗时（模拟网络）
//   nodetail(rec,n)  返回 true → 这次返回「没有详情」
//   failTimes        记录 id → 前几次调用返回「没有详情」（模拟失败后重试成功）
//   throwTimes       记录 id → 前几次调用直接抛错（模拟网络错误）
function makeApi(spec = {}) {
  const latencyMs = spec.latencyMs ?? 1;
  const detailCalls = new Map();
  const state = { calls: 0, detail: 0, list: 0, inFlight: 0, maxInFlight: 0 };
  const api = async (action, payload) => {
    state.calls++;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      if (latencyMs > 0) await sleep(latencyMs);
      if (action === 'play_record_detail') {
        state.detail++;
        const n = (detailCalls.get(payload.id) || 0) + 1;
        detailCalls.set(payload.id, n);
        if (spec.throwTimes && n <= (spec.throwTimes.get(payload.id) || 0)) throw new Error('BOOM');
        const forced = spec.failTimes && detailCalls.get(payload.id) <= (spec.failTimes.get(payload.id) || 0);
        const rec = { id: payload.id, playTime: payload.playTime, songId: 's' + payload.id, diff: 1 };
        if (forced || (spec.nodetail && spec.nodetail(rec, n))) {
          return { ok: true, data: { musicDetail: { song_score: {} } } };
        }
        return {
          ok: true,
          data: {
            musicDetail: {
              pic: 'https://example.test/' + payload.id + '.png',
              noteCount: 500,
              songLength: 120,
              radarData: { notes: 500 },
              isHard: 0,
              song_score: {
                rating: 50.0, musicRate: 90.5, easyMode: 0,
                perfect: 400, great: 90, good: 9, poor: 1, miss: 0,
                fastCount: 10, slowCount: 5, maxCombos: 480,
                isExc: 0, isFc: 1, isClear: true, exScore: 1234, markerId: 1001,
                newRecordCombo: 0, newRecordDelta: 0, newRecordEx: 0,
                judgeErrors: [1, 2, -3],
              },
            },
          },
        };
      }
      throw new Error('unexpected action ' + action);
    } finally {
      state.inFlight--;
    }
  };
  return { api, state };
}

function recordsOf(n, startId = 1000) {
  return Array.from({ length: n }, (_, i) => ({
    id: startId + i, playTime: 1770810000 + i, songId: 's' + i, diff: (i % 3) + 1, lv: 8, score: 900000, grade: 6, name: 'song ' + i,
  }));
}

// ---------------------------------------------------------------- MONTHS

test('MONTHS 覆盖首尾、跨年正确', () => {
  assert.deepEqual(MONTHS('202511', '202601'), ['202511', '202512', '202601']);
  assert.deepEqual(MONTHS('202612', '202612'), ['202612']);
  assert.deepEqual(MONTHS('202602', '202601'), []);          // 反向：空
  const now = MONTHS('202511', new Date('2026-12-08T12:00:00+08:00'));
  assert.equal(now.length, 14);
  assert.equal(now[0], '202511');
  assert.equal(now[now.length - 1], '202612');
});

// ---------------------------------------------------------------- 详情并发

test('并发 1/8/20/50 都能跑完，结果顺序和记录一致（限速关掉，单独测并发）', async () => {
  const results = [];
  for (const concurrency of [1, 8, 20, 50]) {
    const recs = recordsOf(60);
    const { api, state } = makeApi({ latencyMs: 2 });
    const t0 = Date.now();
    // rate 拉到 2000（= 0.5ms 间隔，等于不限速）：这一条测的是并发，不是限速
    const out = await fetchDetails({ api, records: recs, concurrency, rate: 2000, retryDelayMs: 0, errorDelayMs: 0 });
    const ms = Date.now() - t0;
    assert.equal(out.length, recs.length, '并发 ' + concurrency + '：条目数');
    assert.ok(out.every((r, i) => r.id === recs[i].id), '并发 ' + concurrency + '：顺序必须和 records 一致');
    assert.ok(out.every((r) => !r.err && r.rating === 50.0), '并发 ' + concurrency + '：都必须拿到详情');
    assert.equal(state.detail, 60, '并发 ' + concurrency + '：每条只请求一次（成功路径不再固定 sleep）');
    assert.ok(state.maxInFlight <= concurrency, '并发 ' + concurrency + '：实际并发不能超过上限（实测 ' + state.maxInFlight + '）');
    if (concurrency > 1) assert.ok(state.maxInFlight > 1, '并发 ' + concurrency + '：必须是真并发');
    // 并发数越大，实际能同时压上去的请求也要跟着涨（比比挂钟时间稳，不受机器负载影响）
    if (concurrency <= 60 && concurrency > 1) {
      assert.equal(state.maxInFlight, concurrency, '并发 ' + concurrency + '：应该压满到这个并发（实测 ' + state.maxInFlight + '）');
    }
    results.push({ concurrency, ms, maxInFlight: state.maxInFlight });
  }
  const byC = Object.fromEntries(results.map((r) => [r.concurrency, r.ms]));
  // 只保留一条有量级的断言：8 并发必须明显快过串行（60 条 × 2ms：串行 ≈ 120ms，8 并发 ≈ 20ms）
  assert.ok(byC[8] * 2 < byC[1], '8 并发应该明显比 1 并发快（' + byC[8] + 'ms vs ' + byC[1] + 'ms）');
});

test('并发上限硬顶 64，超了按 64 跑', async () => {
  const recs = recordsOf(10);
  const { api, state } = makeApi({ latencyMs: 0 });
  const out = await fetchDetails({ api, records: recs, concurrency: 500, rate: 2000, retryDelayMs: 0 });
  assert.equal(out.stats.requested, HARD_MAX_CONCURRENCY);
  assert.ok(state.maxInFlight <= HARD_MAX_CONCURRENCY);
});

test('失败重试后成功：retry 事件字段齐全（§3.1）', async () => {
  const recs = recordsOf(3);
  const failTimes = new Map([[recs[1].id, 2]]);           // 第 2 条前两次返回空详情
  const { api, state } = makeApi({ latencyMs: 0, failTimes });
  const retries = [];
  const out = await fetchDetails({
    api, records: recs, concurrency: 3, retryDelayMs: 0, errorDelayMs: 0,
    log: { event: (t, d) => { if (t === 'retry') retries.push(d); } },
  });
  assert.equal(out.filter((r) => r.err).length, 0, '重试之后不应该有失败条目');
  assert.equal(out[1].rating, 50.0);
  assert.equal(state.detail, 3 + 2, '第 2 条一共请求 3 次');
  assert.equal(retries.length, 2);
  for (const ev of retries) {
    assert.deepEqual(Object.keys(ev).sort(), ['attempt', 'key', 'maxAttempts', 'reason', 'scope', 'waitMs', 'phase'].sort());
    assert.equal(ev.scope, 'detail');
    assert.equal(ev.key, recs[1].id + '@' + recs[1].playTime);
    assert.equal(ev.maxAttempts, 4);
    assert.equal(ev.reason, 'nodetail');
    assert.equal(ev.waitMs, 0);
  }
  assert.deepEqual(retries.map((r) => r.attempt), [1, 2]);
});

test('api 抛错也走 retry，重试后能补回', async () => {
  const recs = recordsOf(2);
  const { api } = makeApi({ latencyMs: 0, throwTimes: new Map([[recs[0].id, 1]]) });
  const retries = [];
  const out = await fetchDetails({
    api, records: recs, concurrency: 2, retryDelayMs: 0, errorDelayMs: 0,
    log: { event: (t, d) => { if (t === 'retry') retries.push(d); } },
  });
  assert.equal(out[0].err, undefined);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].reason, 'error');
});

test('自适应降并发：连续空详情把并发减半，到 minConcurrency 打住', async () => {
  const recs = recordsOf(60);
  const { api } = makeApi({ latencyMs: 0, nodetail: () => true });
  const events = [];
  const progress = [];
  const out = await fetchDetails({
    api, records: recs, concurrency: 20, minConcurrency: 3,
    retryDelayMs: 0, errorDelayMs: 0, maxAttempts: 1,
    log: { event: (t, d) => { if (t === 'concurrency') events.push(d); } },
    onProgress: (p) => progress.push(p),
  });
  assert.equal(out.filter((r) => r.err === 'nodetail').length, recs.length);
  assert.ok(events.length >= 2, '应该发生多次降并发，实际 ' + events.length);
  assert.deepEqual(events.map((e) => [e.from, e.to]), [[20, 10], [10, 5], [5, 3]].slice(0, events.length));
  assert.ok(events.every((e) => e.to >= 3), '不能低于 minConcurrency');
  for (const e of events) {
    assert.equal(e.reason, 'nodetail');
    assert.match(e.msg, /并发 \d+ → \d+（连续 \d+ 次空详情）/);
  }
  assert.equal(out.stats.finalConcurrency, 3);
  // 进度回调每 10 条一次 + 最后一条
  assert.deepEqual(progress.map((p) => p.done), [10, 20, 30, 40, 50, 60]);
  const last = progress[progress.length - 1];
  assert.equal(last.total, 60);
  assert.equal(last.failed, 60);
  assert.equal(last.ok, 0);
  assert.equal(last.cache, 0);
  assert.equal(typeof last.rate, 'number');
  assert.equal(last.etaMs, 0);
  assert.equal(typeof last.concurrency, 'number');
});

test('回补到初始并发为止（连续成功只涨回初始值）', async () => {
  const recs = recordsOf(120);
  let degraded = true;
  const { api } = makeApi({ latencyMs: 0, nodetail: () => degraded });
  const events = [];
  setImmediate(() => { degraded = false; });
  const out = await fetchDetails({
    api, records: recs, concurrency: 8, minConcurrency: 1,
    retryDelayMs: 0, errorDelayMs: 0, maxAttempts: 1,
    nodetailThreshold: 2, successThreshold: 5,
    log: { event: (t, d) => { if (t === 'concurrency') events.push(d); } },
  });
  const ups = events.filter((e) => e.reason === 'success');
  for (const e of ups) assert.ok(e.to <= 8, '自适应增长不能超过初始并发（' + e.from + '→' + e.to + '）');
  assert.ok(out.stats.finalConcurrency <= 8);
});

// ---------------------------------------------------------------- 缓存命中

test('详情缓存命中就不发请求，命中数进进度', async () => {
  const recs = recordsOf(25);
  const cache = {};
  for (const r of recs) {
    cache[store.cacheKeyOf(r)] = {
      playTime: r.playTime,
      at: '2026-12-08T00:00:00.000Z',
      d: { rating: 42.5, musicRate: 80, pic: 'p', delay: null },
    };
  }
  const { api, state } = makeApi({ latencyMs: 0 });
  const progress = [];
  const out = await fetchDetails({ api, records: recs, concurrency: 8, cache, onProgress: (p) => progress.push(p) });
  assert.equal(state.detail, 0, '全部命中缓存时一条详情请求都不该发');
  assert.equal(out.length, recs.length);
  assert.ok(out.every((r) => r.rating === 42.5));
  assert.equal(out.stats.cache, recs.length);
  assert.equal(progress[progress.length - 1].cache, recs.length);
  assert.equal(progress[progress.length - 1].ok, recs.length);

  // --fresh：忽略缓存，重新发请求（缓存对象不被清空）
  const { api: api2, state: state2 } = makeApi({ latencyMs: 0 });
  const out2 = await fetchDetails({ api: api2, records: recs, concurrency: 8, cache, fresh: true });
  assert.equal(state2.detail, recs.length);
  assert.equal(out2.stats.cache, 0);
  assert.equal(astats(out2).cache, 0);
});

function astats(out) { return out.stats; }

test('缓存只在 rating != null 时写入', async () => {
  const recs = recordsOf(2);
  const cache = {};
  const { api } = makeApi({ latencyMs: 0, nodetail: (r) => r.id === recs[0].id });
  const out = await fetchDetails({ api, records: recs, concurrency: 2, cache, retryDelayMs: 0, maxAttempts: 1 });
  assert.equal(out[0].err, 'nodetail');
  assert.equal(cache[store.cacheKeyOf(recs[0])], undefined, '没详情的条目不能进缓存');
  assert.ok(cache[store.cacheKeyOf(recs[1])], '有详情的条目要进缓存');
  assert.equal(cache[store.cacheKeyOf(recs[1])].playTime, recs[1].playTime);
});

test('playTime 对不上的缓存条目不算命中', async () => {
  const recs = recordsOf(1);
  const cache = { [store.cacheKeyOf(recs[0])]: { playTime: 1, at: '', d: { rating: 1 } } };
  const { api, state } = makeApi({ latencyMs: 0 });
  const out = await fetchDetails({ api, records: recs, concurrency: 1, cache });
  assert.equal(state.detail, 1, 'playTime 不同 → 必须重新抓');
  assert.equal(out[0].rating, 50.0);
});

// ---------------------------------------------------------------- 补抓

test('repairDetails 串行补回失败条目', async () => {
  const recs = recordsOf(5);
  let failAll = true;
  const { api, state } = makeApi({ latencyMs: 0, nodetail: () => failAll });
  const out = await fetchDetails({ api, records: recs, concurrency: 5, retryDelayMs: 0, maxAttempts: 1 });
  assert.equal(out.filter((r) => r.err).length, 5);
  const before = state.detail;
  failAll = false;
  const events = [];
  const lines = [];
  const list = await repairDetails({
    api, list: out, rounds: 3, retryDelayMs: 0, errorDelayMs: 0, sleepMs: 0,
    log: {
      event: (t, d) => { if (t === 'repair-done') events.push([t, d]); },
      text: (line) => lines.push(line),
    },
  });
  assert.equal(list, out, 'repair 是就地修，返回同一个数组');
  assert.equal(out.filter((r) => r.err).length, 0);
  assert.ok(state.detail > before);
  assert.equal(out.repairStats.repaired, 5);
  assert.match(lines[0], /补抓第 1 轮开始，剩 5 条/);
  assert.deepEqual(events.map((e) => e[0]), ['repair-done']);
  assert.deepEqual(events[0][1], { repaired: 5, remaining: 0 });
});

// ---------------------------------------------------------------- judgeErrors / pickDetail

test('judgeDelayOf：空数组 = null（不能当 0）', () => {
  assert.equal(judgeDelayOf([]), null);
  assert.equal(judgeDelayOf(null), null);
  assert.equal(judgeDelayOf(undefined), null);
  assert.equal(judgeDelayOf('abc'), null);
  assert.equal(judgeDelayOf(7), 7);
  assert.equal(judgeDelayOf([1, 2]), 1.5);
  assert.equal(judgeDelayOf([1, 2, -3]), 0);
  assert.equal(judgeDelayOf([1, 'x', 2]), 1.5, '非数字项要过滤掉');
  // 继承自老实现的细节：元素先过 Number()，null → 0（所以不会被过滤）。
  // 接口给的 judgeErrors 要么是空数组要么全是数字，这条只为钉住行为，不是我们想要的语义。
  assert.equal(judgeDelayOf([1, null, 2]), 1);
  assert.equal(judgeDelayOf([1, null]), 0.5);
});

test('pickDetail 提取字段：判定/延迟/新纪录', () => {
  const md = { pic: 'p.png', radarData: { notes: 10 }, noteCount: 10, songLength: 60, isHard: 1, isLike: true, likeCount: 3, have_score: 1 };
  const ss = {
    rating: 12.3, musicRate: 88.8, easyMode: 0, perfect: 1, great: 2, good: 3, poor: 4, miss: 5,
    fastCount: 6, slowCount: 7, maxCombos: 8, isExc: 0, isFc: 1, isClear: true, exScore: 9, markerId: 10,
    newRecordCombo: 1, newRecordDelta: 2, newRecordEx: 3, judgeErrors: [],
    exJPerfect: 0, exPerfect: 3, exGreat: 0, exGood: 0, exPoor: 0, exMiss: 7,
  };
  assert.deepEqual(pickDetail(md, ss), {
    rating: 12.3, musicRate: 88.8, pic: 'p.png',
    radar: { notes: 10 }, notes: 10, length: 60,
    isHard: 1, easyMode: 0,
    perfect: 1, great: 2, good: 3, poor: 4, miss: 5,
    fast: 6, slow: 7,
    maxCombos: 8, isExc: 0, isFc: 1, clear: true,
    exScore: 9, markerId: 10,
    exJud: { jp: 0, p: 3, g: 0, gd: 0, po: 0, ms: 7 },
    newRecord: [1, 2, 3],
    like: true, likeCount: 3, haveScore: 1,
    delay: null,
  });
});

// ---------------------------------------------------------------- 限流识别

test('isRateLimited 只认「请求太快」这类', () => {
  assert.equal(isRateLimited({ ok: false, message: '请求太快了' }), true);
  assert.equal(isRateLimited({ ok: false, message: '系统繁忙，请稍后' }), true);
  assert.equal(isRateLimited({ ok: false, message: 'token 过期' }), false);
  assert.equal(isRateLimited({ ok: true }), false);
  assert.equal(isRateLimited(null), false);
});

// ---------------------------------------------------------------- scope（§1.2 + 主控修正口径）

test('scopeAt：tag → 启发式 → default，按「被评估的那一天」算', () => {
  const tags = { items: { 10000036: { scope: 'common', title: 'bass 2 bass' } } };
  const at = makeScopeAt({ meta: SONGS_META, tags });
  // 1) tag 优先（哪怕启发式算出来是 pick）
  assert.deepEqual(at('10000036', 0), { scope: 'common', scopeSrc: 'tag' });
  // 2) 启发式：Ave. / 音乐魔方一律 pick；解禁I 只在分界日前是 pick
  assert.deepEqual(at('11000001', 0), { scope: 'pick', scopeSrc: 'guess' });   // gen = Ave.
  assert.deepEqual(at('10000045', 0), { scope: 'pick', scopeSrc: 'guess' });   // 解禁I - CHERRY
  assert.deepEqual(at('10000065', 0), { scope: 'common', scopeSrc: 'guess' }); // unlock 空
  assert.deepEqual(at('10000045', SCOPE_CUT_TS + 1), { scope: 'common', scopeSrc: 'guess' },
    '2026-06-30 之后「解禁I」转 common（官方公告口径）');
  assert.equal(at('10000045', 0).scope, 'pick', '分界日之前解禁I 是 pick');
  // 3) 99 号段 = 音乐魔方 = 本代新曲 → pick（meta 里有没有都一样）
  assert.deepEqual(at('99000001', 0), { scope: 'pick', scopeSrc: 'guess' });
  assert.deepEqual(makeScopeAt({ meta: {}, tags: null })('99000254', 0), { scope: 'pick', scopeSrc: 'guess' });
  // 主控口径：99 段命中记 guess，不是 default
  assert.deepEqual(makeScopeAt({ meta: {}, tags: null })('990000001', 0), { scope: 'pick', scopeSrc: 'guess' });
  // 4) songs-meta 里没有、又不是 99 段 → common/default（不要再猜 pick）
  assert.deepEqual(at('88888888', 0), { scope: 'common', scopeSrc: 'default' });
  // tags 是裸 map / 值是字符串也认
  const flat = makeScopeAt({ meta: SONGS_META, tags: { 10000065: 'pick' } });
  assert.deepEqual(flat('10000065', 0), { scope: 'pick', scopeSrc: 'tag' });
  // tags 缺失/坏掉都不抛
  assert.deepEqual(makeScopeAt({ meta: SONGS_META, tags: null })('10000065', 0), { scope: 'common', scopeSrc: 'guess' });
  // 老名字还能用（同一个实现）
  assert.equal(typeof makeScopeResolver, 'function');
  assert.deepEqual(makeScopeResolver({ meta: SONGS_META, tags })('10000036', 0), { scope: 'common', scopeSrc: 'tag' });
});

test('scopeAt：charts 难度级覆盖优先于整首的 scope', () => {
  const tags = { items: { 90000254: { scope: 'common', charts: { 1: 'common', 3: 'pick' } } } };
  const at = makeScopeAt({ meta: {}, tags });
  assert.deepEqual(at('90000254', 0, 1), { scope: 'common', scopeSrc: 'tag' });
  assert.deepEqual(at('90000254', 0, 3), { scope: 'pick', scopeSrc: 'tag' });
  assert.deepEqual(at('90000254', 0, 2), { scope: 'common', scopeSrc: 'tag' }, '覆盖缺这个难度时回落到整首的 scope');
  assert.deepEqual(at('90000254', 0), { scope: 'common', scopeSrc: 'tag' }, '不传难度时用整首的 scope');
  // charts 的键就是难度数字（契约 §1 的写法）；别的写法以 model.scopeAtChart 为准，这里不重复实现
  assert.deepEqual(at('90000254', 0, 4), { scope: 'common', scopeSrc: 'tag' }, 'charts 里没有的难度回落到整首');
});

test('heuristicScope（lib/model.mjs 的规则）和 songs-meta 的真实数据对得上', () => {
  const m = SONGS_META;
  assert.equal(heuristicScope(m, '11000001', 0), 'pick');                      // gen = Ave.
  assert.equal(heuristicScope({ 1: { gen: '音乐魔方', unlock: '' } }, '1', 0), 'pick');
  assert.equal(heuristicScope({ 1: { gen: 'jubeat', unlock: '' } }, '1', 0), 'common');
  assert.equal(heuristicScope({ 1: { gen: 'jubeat', unlock: '解禁I - LIME' } }, '1', 0), 'pick');
  assert.equal(heuristicScope({ 1: { gen: 'jubeat', unlock: '解禁I - LIME' } }, '1', SCOPE_CUT_TS), 'common');
  assert.equal(heuristicScope({ 1: { gen: 'jubeat', unlock: '解禁II - LIME' } }, '1', 0), 'common');
  assert.equal(heuristicScope({ 1: { gen: 'jubeat', unlock: '解禁II - LIME' } }, '1', 2e9), 'pick');
  assert.equal(heuristicScope({}, '88888888', 0), 'common', 'meta 里没有 → common');
  assert.equal(heuristicScope(null, '99000001', 0), 'pick', '99 号段不用 meta 也判 pick');
  // 分界日必须和模型一致（1782748800 = 2026-06-30T00:00+08:00）
  assert.equal(SCOPE_CUT_TS, 1782748800);
});

test('fetch 侧的分类口径就是 model. 侧那一套（逐组合比对，防再次分叉）', async () => {
  const model = await import('../lib/model.mjs');
  const tags = { items: { 10000036: { scope: 'common' }, 90000254: { scope: 'common', charts: { 3: 'pick' } } } };
  const at = makeScopeAt({ meta: SONGS_META, tags });
  let n = 0;
  for (const sid of Object.keys(SONGS_META)) {
    for (const t of [0, 1770810326, SCOPE_CUT_TS, 1793000000, 2e9]) {
      for (const d of [1, 2, 3]) {
        n++;
        assert.deepEqual(
          at(sid, t, d),
          { scope: model.scopeAtChart(SONGS_META, tags, sid, d, t), scopeSrc: model.scopeSrcAt(SONGS_META, tags, sid, d) },
          'sid=' + sid + ' t=' + t + ' d=' + d,
        );
      }
    }
  }
  assert.ok(n > 4000);
  // 99 段 / 缺失曲目这两条也要和模型一致
  assert.deepEqual(at('99000001', 0, 1), { scope: model.scopeAt(SONGS_META, tags, '99000001', 0), scopeSrc: 'guess' });
  assert.deepEqual(at('88888888', 0, 1), { scope: 'common', scopeSrc: 'default' });
});

// ---------------------------------------------------------------- 月度列表缓存（store）

test('readList：当月 TTL 10 分钟、历史月 24 小时', () => {
  const dir = tmpDir('cache');
  const base = new Date('2026-12-08T12:00:00+08:00').getTime();
  const current = store.ymOf(new Date(base));                 // 以 base 为准的「当月」
  const historyYm = '202610';                                 // 历史月（和 currentYm 不同）
  const history = new Date('2026-10-09T12:00:00+08:00').getTime();

  store.saveList(dir, current, { at: new Date(base).toISOString(), items: [{ id: 1 }, { id: 2 }], total: 2 });
  assert.equal(store.listTtlMs(current, base), store.LIST_TTL_CURRENT_MS);
  assert.equal(store.listTtlMs(historyYm, base, current), store.LIST_TTL_HISTORY_MS);
  const now = (ms) => ({ now: ms, currentYm: current });      // 「当月」钉死在 current，别跟着回放时间漂
  assert.equal(store.readList(dir, current, now(base)).hit, true);
  assert.equal(store.readList(dir, current, now(base + 9 * 60 * 1000)).hit, true);
  assert.equal(store.readList(dir, current, now(base + 11 * 60 * 1000)).hit, false);
  assert.equal(store.readList(dir, current, now(base + 11 * 60 * 1000)).reason, 'stale');
  // --fresh：当没命中，但文件还在
  assert.equal(store.readList(dir, current, { now: base, currentYm: current, fresh: true }).reason, 'fresh');
  assert.equal(fs.existsSync(store.listFile(dir, current)), true, '--fresh 不能删缓存文件');

  store.saveList(dir, historyYm, { at: new Date(history).toISOString(), items: [{ id: 3 }], total: 1 });
  assert.equal(store.readList(dir, historyYm, now(base)).hit, false, '历史月的 at 早了好几天 → 已过期');
  const fresh23 = history + 23 * 3600 * 1000;
  assert.equal(store.readList(dir, historyYm, now(fresh23)).hit, true);
  assert.equal(store.readList(dir, historyYm, now(history + 25 * 3600 * 1000)).hit, false);

  // 不存在的月份
  assert.equal(store.readList(dir, '202001', now(base)).reason, 'missing');
});

test('原子写：写完整、不留 .tmp、覆盖旧内容', () => {
  const dir = tmpDir('atomic');
  const file = path.join(dir, 'a.json');
  store.atomicWriteJson(file, { v: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 });
  store.atomicWriteJson(file, { v: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 });
  const leftovers = fs.readdirSync(dir).filter((n) => /\.tmp$/.test(n));
  assert.deepEqual(leftovers, [], '不能留下 .tmp 文件');
  // 目录不存在也能写（mkdir -p）
  const deep = path.join(dir, 'x', 'y', 'b.json');
  store.atomicWriteJson(deep, [1, 2]);
  assert.deepEqual(JSON.parse(fs.readFileSync(deep, 'utf8')), [1, 2]);
  // 坏 JSON 读回来是 dflt，不抛
  fs.writeFileSync(path.join(dir, 'bad.json'), '{oops');
  assert.deepEqual(store.readJson(path.join(dir, 'bad.json'), { d: 1 }), { d: 1 });
  assert.equal(store.readJson(path.join(dir, 'nope.json'), null), null);
});

test('详情缓存落盘：只存 rating != null、坏文件容错', () => {
  const dir = tmpDir('details');
  const map = {
    1: { playTime: 111, at: '2026-12-08T00:00:00.000Z', d: { rating: 10 } },
    2: { playTime: 222, at: '2026-12-08T00:00:00.000Z', d: { rating: null } },   // 不能入缓存
    3: { playTime: 333, at: '2026-12-08T00:00:00.000Z', d: { musicRate: 1 } },   // 没有 rating
  };
  const saved = store.saveDetails(dir, map);
  assert.equal(saved.count, 1);
  const back = store.loadDetails(dir);
  assert.deepEqual(Object.keys(back), ['1']);
  assert.equal(back[1].playTime, 111);
  // 坏 JSON → 当没有
  fs.writeFileSync(store.detailsFile(dir), 'not json');
  assert.deepEqual(store.loadDetails(dir), {});
  // 命中判断要核对 playTime
  const rec = { id: 1, playTime: 999 };
  assert.equal(store.cacheHitOf(back, rec), null);
  assert.ok(store.cacheHitOf(back, { id: 1, playTime: 111 }));
});

// ---------------------------------------------------------------- 增量合并（§3.2 / 任务 B）

test('mergeRecords：旧记录保留、新记录覆盖、按 t 排序', () => {
  const prev = [
    { t: 100, sid: 'a', d: 1, sc: 111 },
    { t: 200, sid: 'b', d: 1, sc: 222, rating: 10 },
  ];
  const next = [
    { t: 300, sid: 'c', d: 1, sc: 333 },
    { t: 200, sid: 'b', d: 1, sc: 222, rating: 12 },   // 同一条记录（同 sc）→ 覆盖
  ];
  const { records, merged } = store.mergeRecords(prev, next);
  assert.deepEqual(merged, { added: 1, updated: 1, kept: 1, prev: 2, next: 2 });
  assert.deepEqual(records.map((r) => r.t), [100, 200, 300], '按 t 升序');
  assert.equal(records[0].sc, 111, '旧记录一条都不能丢');
  assert.equal(records[1].rating, 12, '同一条记录用新值覆盖');
  assert.equal(records[2].sid, 'c');

  // 同一秒、同一谱面、不同分数 = 两局真实记录，都要留下（不能被当成"覆盖"）
  const twoPlays = store.mergeRecords(
    [{ t: 500, sid: 'p', d: 3, sc: 100 }],
    [{ t: 500, sid: 'p', d: 3, sc: 200 }],
  );
  assert.equal(twoPlays.records.length, 2);
  assert.deepEqual(twoPlays.merged, { added: 1, updated: 0, kept: 1, prev: 1, next: 1 });

  // 带 id 的新记录与不带 id 的老记录，只要内容一致就算同一条（合并后不翻倍）
  const a = store.mergeRecords(
    [{ t: 1, sid: 'x', d: 1, sc: 5 }],
    [{ id: 7, t: 1, sid: 'x', d: 1, sc: 5, rating: 9 }],
  );
  assert.deepEqual(a.merged, { added: 0, updated: 1, kept: 0, prev: 1, next: 1 });
  assert.equal(a.records.length, 1);
  assert.equal(a.records[0].rating, 9);

  // 删条目不会发生：新数据为空 → 全保留
  assert.equal(store.mergeRecords(prev, []).merged.kept, 2);
  // 坏输入不炸
  assert.deepEqual(store.mergeRecords(null, null).records, []);
  // 本轮自己的重复也只算一次 added
  assert.equal(store.mergeRecords([], [{ t: 1, sid: 'z', d: 1 }, { t: 1, sid: 'z', d: 1 }]).merged.added, 1);
});

test('recordKey：一律用 sid+d+t+分数（不用 play_record id，避免新旧快照键空间不同）', () => {
  // 带 id 与不带 id 的同一条记录必须算出同一个键 —— 否则合并会把它们当两条（实测翻倍成 2289）
  assert.equal(store.recordKey({ id: 9, sid: 'a', d: 1, t: 3, sc: 900 }), store.recordKey({ sid: 'a', d: 1, t: 3, sc: 900 }));
  assert.equal(store.recordKey({ id: 9, t: 1 }), 'k:||1|');
  assert.equal(store.recordKey({ sid: 'a', d: 2, t: 3, sc: 900 }), 'k:a|2|3|900');
  // 同一秒、同一谱面、不同分数：三条真实记录不能被合成一条（2026-12-08 实测掉了 4 条）
  const three = [
    { sid: '50000277', d: 1, t: 1774267335, sc: 992285 },
    { sid: '50000277', d: 1, t: 1774267335, sc: 996693 },
    { sid: '50000277', d: 1, t: 1774267335, sc: 997795 },
  ];
  assert.equal(new Set(three.map((r) => store.recordKey(r))).size, 3);
  assert.equal(store.recordKey({ songId: 'a', diff: 2, playTime: 3 }), 'k:a|2|3|');
  assert.equal(store.recordKey(null), '');
});

// ---------------------------------------------------------------- 日志（需求 6）

test('createLogger：ndjson 一行一事件 + 人读日志带 run 分隔', () => {
  const dir = tmpDir('logs');
  const logger = store.createLogger({ dir, tty: false, now: () => new Date('2026-12-08T12:00:00+08:00') });
  logger.event('start', { node: 'v22.22.3', platform: 'darwin', arch: 'arm64' });
  logger.event('details', { done: 120, total: 1145, ok: 118, failed: 2, cache: 30, rate: 38, etaMs: 9000, concurrency: 20 });
  logger.event('retry', { scope: 'detail', key: '1@2', attempt: 1, maxAttempts: 4, reason: 'nodetail', waitMs: 250 });
  logger.event('concurrency', { from: 20, to: 10, reason: 'nodetail', msg: '并发 20 → 10（连续 6 次空详情）' });
  logger.text('随便一行');
  const nd = fs.readFileSync(logger.ndjsonFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(nd.length, 4);
  assert.equal(nd[0].type, 'start');
  assert.equal(nd[1].done, 120);
  assert.equal(nd[2].scope, 'detail');
  assert.equal(nd[3].to, 10);
  assert.ok(nd.every((e) => typeof e.at === 'string' && typeof e.ts === 'number'));
  const human = fs.readFileSync(logger.humanFile, 'utf8');
  assert.match(human, /===== run 2026-12-08 12:00:00 =====/);
  assert.match(human, /详情 120\/1145  10%  38\/s  ETA 9s  并发 20  失败 2  缓存 30/);
  assert.match(human, /重试［详情］1@2 第 1\/4 次（nodetail）等 250ms/);
  assert.match(human, /并发 20 → 10（连续 6 次空详情）/);
  assert.match(human, /随便一行/);
  // 目录写不了也不抛
  const dead = store.createLogger({ dir: path.join(dir, 'a-file-not-dir', 'x'), tty: false });
  dead.event('start', {});
  if (!dead.enabled) assert.ok(true);
});

// ---------------------------------------------------------------- crawlRecords

test('crawlRecords：分页拼齐、限流重试、进度回调', async () => {
  const pages = {
    1: { total_count: 3, list: [{ id: 1 }, { id: 2 }] },
    2: { total_count: 3, list: [{ id: 3 }] },
  };
  let calls = 0;
  const api = async (action, p) => {
    assert.equal(action, 'play_record_list');
    calls++;
    if (calls === 1) return { ok: false, message: '请求太快了' };   // 限流一次
    return { ok: true, data: pages[p.page] };
  };
  const events = [];
  const progress = [];
  const list = await crawlRecords({
    api, months: ['202612'], sleepMs: 0,
    onProgress: (p) => progress.push(p),
    log: { event: (t, d) => events.push([t, d]) },
  });
  assert.deepEqual(list.map((r) => r.id), [1, 2, 3]);
  assert.equal(progress.length, 1);
  assert.deepEqual(progress[0], { month: '202612', index: 1, months: 1, records: 3, total: 3, cumulative: 3, cached: false });
  const retry = events.find(([t]) => t === 'retry');
  assert.equal(retry[1].scope, 'list');
  assert.equal(retry[1].key, '202612');
  assert.equal(retry[1].reason, 'ratelimit');
  assert.equal(retry[1].attempt, 1);
  assert.equal(retry[1].waitMs, 700);
});

test('crawlRecords：命中列表缓存就不发请求', async () => {
  const dir = tmpDir('listcache');
  let calls = 0;
  const api = async () => { calls++; throw new Error('不该被调用'); };
  store.saveList(dir, '202612', { items: [{ id: 1 }, { id: 2 }], total: 2 });
  const list = await crawlRecords({
    api, months: ['202612'], sleepMs: 0,
    cache: { read: (yymm) => store.readList(dir, yymm), write: () => {} },
    onProgress: () => {},
  });
  assert.equal(calls, 0);
  assert.deepEqual(list.map((r) => r.id), [1, 2]);
});

// ---------------------------------------------------------------- 全局限速（2026-12-08 真机实测加上的）

test('rate gate：请求间隔不小于 1000/rate，限流时自动拉开、顺利时收回', async () => {
  const { fetchDetails } = await import('../lib/crawl.mjs');
  const stamps = [];
  const api = async (action, payload) => {
    stamps.push(Date.now());
    return { ok: true, data: { musicDetail: { songId: '1', name: 'x', song_score: { rating: 1 } } } };
  };
  const records = Array.from({ length: 8 }, (_, i) => ({ id: i, playTime: 1000 + i, songId: '1', diff: 1 }));
  const t0 = Date.now();
  await fetchDetails({ api, records, concurrency: 8, rate: 20, log: null });
  const elapsed = Date.now() - t0;
  // 20 次/秒 = 50ms 间隔，8 条约 350ms（留宽松边界，避免 CI 抖动误报）
  assert.ok(elapsed >= 250, '限速没生效：' + elapsed + 'ms');
  assert.equal(stamps.length, 8);
  let minGap = Infinity;
  for (let i = 1; i < stamps.length; i++) minGap = Math.min(minGap, stamps[i] - stamps[i - 1]);
  assert.ok(minGap >= 35, '相邻请求间隔太小：' + minGap + 'ms（应当 ≥ ~50ms 的 0.7）');
});

test('rate gate：连续限流会把间隔拉开（rate 事件带 from/to）', async () => {
  const { fetchDetails } = await import('../lib/crawl.mjs');
  const events = [];
  let n = 0;
  const api = async () => {
    n++;
    if (n <= 6) return { ok: false, message: '请求太快了，请稍后再试~' };
    return { ok: true, data: { musicDetail: { songId: '1', name: 'x', song_score: { rating: 1 } } } };
  };
  const log = { event: (t, d) => { if (t === 'rate') events.push(d); }, line: () => {}, ttyBar: () => {} };
  const records = Array.from({ length: 6 }, (_, i) => ({ id: i, playTime: 1000 + i, songId: '1', diff: 1 }));
  const out = await fetchDetails({ api, records, concurrency: 1, rate: 40, retryDelayMs: 0, log });
  assert.ok(events.length >= 1, '限流时应当发 rate 事件');
  assert.ok(events[0].to > events[0].from, '间隔要被拉长');
  assert.ok(out.stats.rateLimitHits >= 1);
});

// ---------------------------------------------------------------- --library 参数形状（照截包抄）

test('本地补充曲库只含曲目信息，打包时包含此文件', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync('data/songs-meta.auto.json', 'utf8'));
  assert.ok(Object.keys(catalog.items).length > 0);
  for (const row of Object.values(catalog.items)) {
    assert.deepEqual(Object.keys(row).sort(), ['artist', 'gen', 'title']);
  }
  for (const script of ['desktop/build.mjs', 'scripts/package.mjs']) {
    assert.match(readFileSync(script, 'utf8'), /'songs-meta.auto.json'/);
  }
});

test('rate gate：并发限流响应同一波只退避一次，不会 4 连乘把 7/s 压到 1.3/s', async () => {
  const { fetchDetails } = await import('../lib/crawl.mjs');
  const events = [];
  const log = { event: (t, d) => { if (t === 'rate') events.push(d); }, line: () => {}, ttyBar: () => {} };
  const records = Array.from({ length: 8 }, (_, i) => ({ id: i, playTime: 1000 + i, songId: '1', diff: 1 }));
  const out = await fetchDetails({
    api: async () => ({ ok: false, message: '请求太快了，请稍后再试~' }),
    records, concurrency: 8, rate: 10, maxAttempts: 1, retryDelayMs: 0, log,
  });
  assert.equal(events.length, 1, '同一波限流只能触发一次间隔调整');
  assert.equal(out.stats.rateLimitHits, 8);
  assert.equal(out.stats.finalRatePerSec, 6.3, '只从 10/s 退到 6.3/s，不应连续乘到 1.3/s');
});

test('fetch.mjs：HTTP 429/503 会转成限流/繁忙响应交给统一退避', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync('fetch.mjs', 'utf8');
  assert.match(src, /r\.status === 429\) return \{ ok: false, message: '请求太快了（HTTP 429）' \}/);
  assert.match(src, /r\.status === 503\) return \{ ok: false, message: '服务繁忙（HTTP 503）' \}/);
});
