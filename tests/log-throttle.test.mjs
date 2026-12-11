// lib/log-throttle.mjs 的单元测试：等 token 时状态提示不能被重试循环刷成几千行。
import assert from 'node:assert/strict';
import test from 'node:test';

import { makeThrottle } from '../lib/log-throttle.mjs';

test('节流：同 key 在间隔内只放行一次，间隔过了再放行', () => {
  let t = 0;
  const allow = makeThrottle(60_000, () => t);
  assert.equal(allow('hint'), true, '第一次必须放行');
  t = 1_000;
  assert.equal(allow('hint'), false);
  t = 59_999;
  assert.equal(allow('hint'), false);
  t = 60_000;
  assert.equal(allow('hint'), true, '满一分钟再放行');
  t = 60_001;
  assert.equal(allow('hint'), false);
});

test('节流：不同 key 各算各的', () => {
  let t = 0;
  const allow = makeThrottle(1_000, () => t);
  assert.equal(allow('a'), true);
  assert.equal(allow('b'), true, '另一个 key 不受影响');
  assert.equal(allow('a'), false);
  t = 1_000;
  assert.equal(allow('a'), true);
  assert.equal(allow('b'), true);
});

test('节流：默认 key 为空也能用（不传 key 视为同一类提示）', () => {
  let t = 0;
  const allow = makeThrottle(10_000, () => t);
  assert.equal(allow(), true);
  assert.equal(allow(), false);
  t = 10_000;
  assert.equal(allow(), true);
});

test('节流：间隔 0 = 不节流（每次放行）', () => {
  const allow = makeThrottle(0, () => 5);
  assert.equal(allow('x'), true);
  assert.equal(allow('x'), true);
});
