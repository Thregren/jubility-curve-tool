// 详情缓存口径（lib/store.mjs 的 DETAIL_CACHE_VERSION / loadDetailsReport）
// + 「缓存缺字段就强制重抓」的端到端行为（fetchDetails 不再命中老缓存）。
//
// 背景：v1.5.1 的缓存里只有旧的 pickDetail 快照，没有 segments/timing/exJud。
// 这些条目再被当成命中，新字段永远补不上——所以缓存条目要带口径版本，
// 缺字段的老条目一律按未命中重抓。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import * as store from '../lib/store.mjs';
import { fetchDetails } from '../lib/crawl.mjs';

const TMP_ROOTS = [];
function tmpDir(tag = 'cache') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-cache-test-'));
  TMP_ROOTS.push(base);
  const dir = path.join(base, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
after(() => {
  for (const dir of TMP_ROOTS) {
    const full = path.resolve(dir);
    const jail = path.resolve(os.tmpdir()) + path.sep;
    if (!full.startsWith(jail) || !path.basename(full).startsWith('yyj-cache-test-')) continue;
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 临时目录，删不掉就算了 */ }
  }
});

const GRAPH = Array(120).fill(2);
const ANALYSIS = {
  segments: 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg',
  timing: [4, -1, 0, 1, 0, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0],
  exJud: { jp: 1, p: 2, g: 0, gd: 0, po: 0, ms: 0 },
};

// 直接按文件格式写缓存：用来伪造「老版本留下的条目」
function writeCacheFile(dir, entries) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(store.detailsFile(dir), JSON.stringify(entries, null, 1));
}

function fakeApi() {
  const state = { detail: 0 };
  const api = async (action, payload) => {
    if (action !== 'play_record_detail') return { ok: true, data: {} };
    state.detail++;
    return {
      ok: true,
      data: {
        musicDetail: {
          song_score: {
            rating: 42, musicRate: 90, easyMode: 0, musicGraph: GRAPH, judgeErrors: [1, -1, 0],
            exJPerfect: 1, exPerfect: 2, exGreat: 0, exGood: 0, exPoor: 0, exMiss: 0,
            perfect: 10, great: 0, good: 0, poor: 0, miss: 0,
          },
        },
      },
    };
  };
  return { api, state };
}

const recordsOf = (n) => Array.from({ length: n }, (_, i) => ({
  id: 5000 + i, playTime: 1770000000 + i, songId: 's' + i, diff: 1, score: 900000,
}));

test('落盘带口径版本，读回来分析字段还在', () => {
  const dir = tmpDir('roundtrip');
  const map = { 1: { playTime: 111, at: '2026-12-11T00:00:00.000Z', d: { rating: 1, ...ANALYSIS } } };
  store.saveDetails(dir, map);
  const raw = JSON.parse(fs.readFileSync(store.detailsFile(dir), 'utf8'));
  assert.equal(raw['1'].v, store.DETAIL_CACHE_VERSION, '写盘必须带版本号');
  const report = store.loadDetailsReport(dir);
  assert.equal(report.total, 1);
  assert.equal(report.stale, 0);
  assert.deepEqual(report.map['1'].d, { rating: 1, ...ANALYSIS });
});

test('老缓存没有分析字段 → 视为未命中并计入 stale（触发强制重抓）', () => {
  const dir = tmpDir('legacy-missing');
  writeCacheFile(dir, {
    7: { playTime: 777, at: '2026-12-09T00:00:00.000Z', d: { rating: 3, perfect: 1 } },
  });
  const report = store.loadDetailsReport(dir);
  assert.equal(report.total, 1);
  assert.equal(report.stale, 1);
  assert.deepEqual(report.map, {}, '缺字段的老条目不能进命中表');
});

test('老缓存但已经带分析字段 → 仍可用（升级那次不白扔缓存）', () => {
  const dir = tmpDir('legacy-complete');
  writeCacheFile(dir, {
    8: { playTime: 888, at: '2026-12-09T00:00:00.000Z', d: { rating: 3, ...ANALYSIS } },
  });
  const report = store.loadDetailsReport(dir);
  assert.equal(report.stale, 0);
  assert.ok(report.map['8'], '带齐字段的老条目继续命中');
});

test('口径版本对不上（v=1）→ 一律重抓，哪怕字段看着齐全', () => {
  const dir = tmpDir('version-mismatch');
  writeCacheFile(dir, {
    9: { v: 1, playTime: 999, at: '2026-12-09T00:00:00.000Z', d: { rating: 3, ...ANALYSIS } },
  });
  assert.equal(store.loadDetailsReport(dir).stale, 1);
  assert.deepEqual(store.loadDetails(dir), {});
});

test('当前版本的缓存即使这一局本来没有分析字段，也不会每轮白抓', () => {
  const dir = tmpDir('legit-empty');
  writeCacheFile(dir, {
    10: { v: store.DETAIL_CACHE_VERSION, playTime: 1010, at: '2026-12-11T00:00:00.000Z', d: { rating: 3 } },
  });
  const report = store.loadDetailsReport(dir);
  assert.equal(report.stale, 0);
  assert.ok(report.map['10']);
});

test('端到端：缓存缺字段的局会真的重新发请求，拿到的新字段能落进结果', async () => {
  const dir = tmpDir('refetch');
  const records = recordsOf(2);
  // 两条老缓存：都缺分析字段（v1.5.1 的样子）
  writeCacheFile(dir, Object.fromEntries(records.map((r) => [String(r.id), {
    playTime: r.playTime, at: '2026-12-09T00:00:00.000Z', d: { rating: 50, musicRate: 90 },
  }])));

  const report = store.loadDetailsReport(dir);
  assert.equal(report.stale, 2);

  const { api, state } = fakeApi();
  const out = await fetchDetails({ api, records, concurrency: 2, rate: 2000, cache: report.map, retryDelayMs: 0 });
  assert.equal(state.detail, 2, '缺字段的缓存不能命中，必须重抓');
  assert.equal(out.length, 2);
  for (const row of out) {
    assert.ok(row.segments, '重抓后要拿到 segments');
    assert.equal(row.segments.length, 40);
    assert.deepEqual(row.exJud, ANALYSIS.exJud);
    assert.ok(Array.isArray(row.timing));
  }

  // 用同一份 map（模拟抓完写回）再跑一次：这次应该全部命中，一条请求都不发
  const map = {};
  for (const r of out) map[store.cacheKeyOf(r)] = { playTime: r.playTime, at: '', d: r };
  store.saveDetails(dir, map);
  const again = store.loadDetailsReport(dir);
  assert.equal(again.stale, 0);
  const second = fakeApi();
  await fetchDetails({ api: second.api, records, concurrency: 2, rate: 2000, cache: again.map, retryDelayMs: 0 });
  assert.equal(second.state.detail, 0, '口径对齐之后应当全部命中缓存');
});
