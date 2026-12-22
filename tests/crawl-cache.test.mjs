// crawlRecords 的月度完整性：只缓存/命中完整月份；任何一页失败或残缺都要抛错（不静默丢月）；
// 旧版留下的残缺缓存（items.length != total）要当作未命中并重抓。
import assert from 'node:assert/strict';
import test from 'node:test';

import { crawlRecords } from '../lib/crawl.mjs';

test('crawlRecords：第二页提前为空 → 抛错，不返回残缺月份、不写缓存', async () => {
  const writes = [];
  let calls = 0;
  const api = async (action, p) => {
    calls++;
    if (p.page === 1) return { ok: true, data: { total_count: 3, list: [{ id: 1 }, { id: 2 }] } };
    return { ok: true, data: { total_count: 3, list: [] } };
  };
  await assert.rejects(
    crawlRecords({ api, months: ['202612'], sleepMs: 0, cache: { read: () => null, write: (...a) => writes.push(a) } }),
    /抓取 202612 月列表失败.*第 2 页提前为空，只拿到 2 条，接口应有 3 条/,
  );
  assert.equal(calls, 2);
  assert.equal(writes.length, 0);
});

test('crawlRecords：接口返回 ok:false → 抛错，不静默跳过这个月、不写缓存', async () => {
  const writes = [];
  let calls = 0;
  const api = async () => {
    calls++;
    if (calls === 1) return { ok: true, data: { total_count: 4, list: [{ id: 1 }] } };
    return { ok: false, message: '服务忙' };
  };
  await assert.rejects(
    crawlRecords({ api, months: ['202612'], sleepMs: 0, cache: { read: () => null, write: (...a) => writes.push(a) } }),
    /抓取 202612 月列表失败.*列表接口返回失败：服务忙/,
  );
  assert.equal(writes.length, 0);
});

test('crawlRecords：api 抛异常（连续失败）→ 带月份/页码上下文抛错', async () => {
  const api = async () => { throw new Error('play_record_list 连续失败'); };
  await assert.rejects(
    crawlRecords({ api, months: ['202606'], sleepMs: 0 }),
    /抓取 202606 月列表失败（第 1 页.*月列表请求异常：play_record_list 连续失败/,
  );
});

test('crawlRecords：响应缺少 total_count / list 非数组 → 抛错', async () => {
  await assert.rejects(
    crawlRecords({ api: async () => ({ ok: true, data: { list: [{ id: 1 }] } }), months: ['202612'], sleepMs: 0 }),
    /响应缺少有效的 total_count/,
  );
  await assert.rejects(
    crawlRecords({ api: async () => ({ ok: true, data: { total_count: 1, list: 'oops' } }), months: ['202612'], sleepMs: 0 }),
    /响应缺少 list 数组/,
  );
  await assert.rejects(
    crawlRecords({ api: async () => ({ ok: true, data: { total_count: 0, list: [{ id: 1 }] } }), months: ['202612'], sleepMs: 0 }),
    /total_count 为 0 但 list 非空/,
  );
});

test('crawlRecords：翻页中途 total_count 变化 → 抛错（数据不稳定，避免重/漏）', async () => {
  let calls = 0;
  const api = async () => {
    calls++;
    if (calls === 1) return { ok: true, data: { total_count: 3, list: [{ id: 1 }, { id: 2 }] } };
    return { ok: true, data: { total_count: 4, list: [{ id: 3 }, { id: 4 }] } };
  };
  await assert.rejects(
    crawlRecords({ api, months: ['202612'], sleepMs: 0 }),
    /total_count 从 3 变成 4/,
  );
});

test('crawlRecords：大月份超过旧 30 页上限也能完整翻完（5122 条 = 52 页）', async () => {
  const all = Array.from({ length: 5122 }, (_, i) => ({ id: i + 1 }));
  let requests = 0;
  const api = async (action, p) => {
    requests++;
    return { ok: true, data: { total_count: all.length, list: all.slice((p.page - 1) * p.page_size, p.page * p.page_size) } };
  };
  const list = await crawlRecords({ api, months: ['202609'], sleepMs: 0 });
  assert.equal(requests, 52);
  assert.equal(list.length, 5122);
  assert.equal(list[0].id, 1);
  assert.equal(list[list.length - 1].id, 5122);
});

test('crawlRecords：超过 maxPages 仍未到 total → 抛错', async () => {
  const api = async (action, p) => ({ ok: true, data: { total_count: 10, list: [{ id: p.page }] } });
  await assert.rejects(
    crawlRecords({ api, months: ['202612'], sleepMs: 0, pageSize: 1, maxPages: 3 }),
    /超过 3 页上限，只拿到 3 条，接口应有 10 条/,
  );
});

test('crawlRecords：完整月份照常写缓存', async () => {
  const writes = [];
  const api = async (action, p) => ({
    ok: true, data: { total_count: 2, list: p.page === 1 ? [{ id: 1 }, { id: 2 }] : [] },
  });
  const list = await crawlRecords({
    api, months: ['202612'], sleepMs: 0,
    cache: { read: () => null, write: (yymm, data) => writes.push([yymm, data]) },
  });
  assert.deepEqual(list.map((r) => r.id), [1, 2]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], '202612');
  assert.equal(writes[0][1].total, 2);
  assert.deepEqual(writes[0][1].items.map((r) => r.id), [1, 2]);
});

test('crawlRecords：完整分页多页拼齐并写缓存', async () => {
  const writes = [];
  const api = async (action, p) => ({
    ok: true, data: { total_count: 3, list: p.page === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }] },
  });
  const list = await crawlRecords({
    api, months: ['202612'], sleepMs: 0, pageSize: 2,
    cache: { read: () => null, write: (yymm, data) => writes.push([yymm, data]) },
  });
  assert.deepEqual(list.map((r) => r.id), [1, 2, 3]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].total, 3);
});

test('crawlRecords：空月份缓存命中时不发请求', async () => {
  let calls = 0;
  const list = await crawlRecords({
    api: async () => { calls++; throw new Error('不该被调用'); },
    months: ['202612'], sleepMs: 0,
    cache: { read: () => ({ hit: true, items: [], total: 0 }), write: () => {} },
  });
  assert.equal(calls, 0);
  assert.deepEqual(list, []);
});

test('crawlRecords：total>0 但 items 为空的坏缓存当作未命中重抓', async () => {
  let calls = 0;
  const list = await crawlRecords({
    api: async (action, p) => {
      calls++;
      return { ok: true, data: { total_count: 1, list: p.page === 1 ? [{ id: 9 }] : [] } };
    },
    months: ['202612'], sleepMs: 0,
    cache: { read: () => ({ hit: true, items: [], total: 1 }), write: () => {} },
  });
  assert.equal(calls, 1);
  assert.deepEqual(list.map((r) => r.id), [9]);
});

test('crawlRecords：旧版写下的残缺缓存（items 少于 total）不能再当整月用，要重抓', async () => {
  const writes = [];
  const requests = [];
  const api = async (action, p) => {
    requests.push(p.page);
    if (p.page === 1) return { ok: true, data: { total_count: 3, list: [{ id: 1 }, { id: 2 }] } };
    return { ok: true, data: { total_count: 3, list: [{ id: 3 }] } };
  };
  const list = await crawlRecords({
    api, months: ['202606'], sleepMs: 0,
    cache: {
      read: () => ({ hit: true, items: [{ id: 1 }, { id: 2 }], total: 3 }), // 旧版 v1.5.2 的残缺缓存
      write: (yymm, data) => writes.push([yymm, data]),
    },
  });
  assert.deepEqual(requests, [1, 2], '残缺缓存必须重新走接口');
  assert.deepEqual(list.map((r) => r.id), [1, 2, 3]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].total, 3);
});

test('crawlRecords：月份之间不互相吞错——中间月失败时整批抛错，后面的月份不会继续跑', async () => {
  const seen = [];
  const api = async (action, p) => {
    seen.push(p.yymm);
    if (p.yymm === '202603') return { ok: false, message: '系统繁忙，请稍后再试' };
    return { ok: true, data: { total_count: 1, list: [{ id: p.yymm }] } };
  };
  await assert.rejects(
    crawlRecords({ api, months: ['202602', '202603', '202604'], sleepMs: 0, rateLimitTries: 1 }),
    /抓取 202603 月列表失败/,
  );
  assert.ok(seen.includes('202602') && seen.includes('202603'));
  assert.ok(!seen.includes('202604'), '失败后应立即中止，避免生成缺月的半成品快照');
});
