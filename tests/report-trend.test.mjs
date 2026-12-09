import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';

const source = readFileSync(new URL('../lib/report-client.js', import.meta.url), 'utf8')
  .replace(/\}\)\(\);\s*$/, 'globalThis.trend = { trendWindow, trendSvg }; })();');
const context = { window: {}, document: { readyState: 'loading', addEventListener() {} } };
new Script(source).runInNewContext(context);
const { trendWindow, trendSvg } = context.trend;

const daily = [
  { date: '2026-11-08', total: 500, delta: 0 },
  { date: '2026-11-09', total: 504, delta: 4 },
  { date: '2026-12-01', total: 506, delta: 2 },
  { date: '2026-12-02', total: 500, delta: -6 },
  { date: '2026-12-08', total: 501, delta: 1 },
];
const dates = (period) => Array.from(period.points, (point) => point.day.date);

test('best60 趋势按自然日取交集，包含最近 7 天及 30 天窗口的首尾', () => {
  assert.equal(trendWindow([], 0), null);
  assert.deepEqual(dates(trendWindow(daily, 0)), daily.map((day) => day.date));
  assert.deepEqual(dates(trendWindow(daily, 30)), daily.slice(1).map((day) => day.date));
  assert.deepEqual(dates(trendWindow(daily, 7)), ['2026-12-02', '2026-12-08']);
  assert.equal(trendWindow(daily, 7).points[0].day.delta, -6);
});

test('总量与增量切换曲线指标，增量保留正负数和零基线', () => {
  const period = trendWindow(daily, 7);
  const total = trendSvg(period, 'total', false);
  assert.match(total, /data-day="2026-12-02" data-trend-value="总量 500\.0"/);
  assert.doesNotMatch(total, /trend-zero/);
  const delta = trendSvg(period, 'delta', true);
  assert.match(delta, /viewBox="0 0 360 218"/);
  assert.match(delta, /class="trend-zero"/);
  assert.match(delta, /data-day="2026-12-02" data-trend-value="增量 -6\.0"/);
  assert.match(delta, /data-day="2026-12-08" data-trend-value="增量 \+1\.0"/);
  assert.doesNotMatch(delta, /data-day="2026-12-01"|NaN|Infinity/);
});

test('生涯仅有一天或总量没有变化时仍可绘制', () => {
  const one = trendWindow([daily[0]], 7);
  assert.match(trendSvg(one, 'delta', false), /class="trend-dot visible"/);
  const flat = trendWindow([daily[0], { ...daily[1], total: 500 }], 0);
  assert.doesNotMatch(trendSvg(flat, 'total', false), /NaN|Infinity/);
});
