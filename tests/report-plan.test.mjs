import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const clientPath = fileURLToPath(new URL('../lib/report-client.js', import.meta.url));
const source = readFileSync(clientPath, 'utf8');
// Expose the real closure-scoped planner without running the DOM initializer.
const client = new Script(source.replace(/\}\)\(\);\s*$/, '  globalThis.computePlan = computePlan;\n})();'), {
  filename: clientPath,
});

function chart(id, scope, bR, inPool = false) {
  // Incumbents are already at the rate cap. Every other chart can gain 10 rating.
  return { id, scope, bR, in: inPool, vp: 1, br: inPool ? 112 : 90, sens: 1 };
}

function plan(charts, poolSize, target) {
  const total = charts.reduce((sum, c) => sum + (c.in ? c.bR : 0), 0);
  const context = {
    window: { DATA: { charts, meta: { total, poolSize } } },
    document: { readyState: 'loading', addEventListener() {} },
  };
  client.runInNewContext(context);
  const { picks, ...summary } = context.computePlan(target, 'step', 10);
  return {
    ...summary,
    picks: Array.from(picks, ({ c, rating, gain }) => [c.id, rating, gain]),
  };
}

test('an outside chart must beat the cutoff, not merely improve or tie it', () => {
  const result = plan([
    chart('common-incumbent', 'common', 90, true),
    chart('below-cutoff', 'common', 79), // projects to 89
    chart('at-cutoff', 'common', 80), // projects to 90
  ], 1, 95);

  assert.deepEqual(result, { need: 5, picks: [], sum: 0, work: 0, ok: false, rest: 5 });
});

test('COMMON and PICK UP charge gains against independent cutoffs', () => {
  const result = plan([
    chart('common-incumbent', 'common', 100, true),
    chart('pick-incumbent', 'pick', 70, true),
    chart('common-below-own-cutoff', 'common', 89), // 99 beats only the other pool
    chart('common-entry', 'common', 95),
    chart('pick-entry', 'pick', 68),
  ], 1, 183);

  assert.deepEqual(result, {
    need: 13, picks: [['pick-entry', 78, 8], ['common-entry', 105, 5]],
    sum: 13, work: 20, ok: true, rest: 0,
  });
});

test('each replacement raises the cutoff for subsequent candidates', () => {
  const result = plan([
    chart('higher-incumbent', 'common', 95, true),
    chart('lower-incumbent', 'common', 90, true),
    chart('first-entry', 'common', 89),
    chart('second-entry', 'common', 88),
    chart('no-room-after-replacements', 'common', 87),
  ], 2, 200);

  // The cutoff goes 90 -> 95 -> 98, so the third candidate's 97 no longer qualifies.
  assert.deepEqual(result, {
    need: 15, picks: [['first-entry', 99, 9], ['second-entry', 98, 3]],
    sum: 12, work: 20, ok: false, rest: 3,
  });
});

test('an open slot contributes the whole rating until the pool fills', () => {
  const result = plan([
    chart('common-incumbent', 'common', 90, true),
    chart('fills-vacancy', 'common', 40),
    chart('below-new-cutoff', 'common', 39),
  ], 2, 160);

  assert.deepEqual(result, {
    need: 70, picks: [['fills-vacancy', 50, 50]],
    sum: 50, work: 10, ok: false, rest: 20,
  });
});
