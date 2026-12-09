import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';

const source = readFileSync(new URL('../lib/report-client.js', import.meta.url), 'utf8')
  .replace(/\}\)\(\);\s*$/, 'globalThis.pivot = { pivotCompute, pivotHeading }; })();');
const context = { window: {}, document: { readyState: 'loading', addEventListener() {} } };
new Script(source).runInNewContext(context);
const { pivotCompute, pivotHeading } = context.pivot;

const play = (date, sid, diff, rate, score) => [Date.parse(date) / 1000, sid, diff, 10, rate, score];

test('pivot orders difficulties by level and keeps the record counts behind totals', () => {
  const rows = [
    play('2026-11-16', '1', 3, 93, 940000),
    play('2026-11-16', '1', 1, 90, 900000),
    play('2026-11-16', '2', 2, 100, 1000000),
    play('2026-12-03', '1', 1, 92, 920000)
  ];
  const p = pivotCompute(rows, 'month', 'diff', 'plays');
  assert.deepEqual(Array.from(p.colsArr), ['BASIC', 'ADVANCED', 'EXTREME']);
  assert.deepEqual(Array.from(p.rowTot), [3, 1]);
  assert.deepEqual(Array.from(p.colCount), [2, 1, 1]);
  assert.equal(p.grand, 4);
  assert.equal(p.grid[1][1], null);
  assert.match(pivotHeading('ADVANCED', 'diff'), /title="ADVANCED">ADV<\/abbr>/);
});

test('pivot orders weekdays from Monday and scores from EXC', () => {
  const rows = [
    play('2026-11-22', '1', 1, 90, 900000),
    play('2026-11-16', '2', 2, 100, 1000000),
    play('2026-11-20', '3', 3, 94, 980000)
  ];
  const p = pivotCompute(rows, 'dow', 'grade', 'plays');
  assert.deepEqual(Array.from(p.rowsArr), ['周一', '周五', '周日']);
  assert.deepEqual(Array.from(p.colsArr), ['EXC', 'SSS', 'S']);
});

test('pivot average and unique totals aggregate underlying records', () => {
  const rows = [
    play('2026-11-16', '1', 1, 90, 900000),
    play('2026-11-16', '1', 1, 92, 920000),
    play('2026-12-03', '1', 3, 100, 1000000),
    play('2026-12-03', '1', 3, 0, 0)
  ];
  const avg = pivotCompute(rows, 'month', 'diff', 'avgRate');
  assert.equal(avg.grand, (90 + 92 + 100) / 3);
  const songs = pivotCompute(rows, 'month', 'diff', 'songs');
  assert.deepEqual(Array.from(songs.rowTot), [1, 1]);
  assert.equal(songs.grand, 1);
});
