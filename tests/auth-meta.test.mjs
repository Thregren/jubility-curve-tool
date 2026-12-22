import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeAuthExchange, redactObject } from '../lib/auth-meta.mjs';

test('登录结构归档：保留字段名/expires_in/refresh_token 存在性，但敏感值全部脱敏', () => {
  const ev = {
    host: 'wamusic.wahlap.net', url: '/api/info/mp', method: 'POST', status: 200, action: 'get_access_token',
    reqBody: JSON.stringify({ action: 'get_access_token', project: 'jubeat_release', code: 'SECRET-WX-CODE-123', roleid: '1007953' }),
    reqHeaders: { atk: 'SIGNED-HEADER', 'content-type': 'application/json', cookie: 'sid=abc' },
    contentType: 'application/json',
    text: JSON.stringify({ ok: true, data: { access_token: 'SECRET-TOKEN-VALUE-456', refresh_token: 'REFRESH-VALUE-789', expires_in: 1800, token_type: 'bearer', openid: 'OPENID-SECRET' } }),
  };
  const s = summarizeAuthExchange(ev, new Date('2026-12-22T15:00:00Z'));
  const raw = JSON.stringify(s);
  for (const secret of ['SECRET-WX-CODE-123', 'SECRET-TOKEN-VALUE-456', 'REFRESH-VALUE-789', 'OPENID-SECRET', 'SIGNED-HEADER', 'sid=abc']) {
    assert.ok(!raw.includes(secret), '不得泄露敏感值: ' + secret);
  }
  assert.equal(s.response.body.data.expires_in, 1800);
  assert.equal(s.response.body.data.token_type, 'bearer');
  assert.equal(s.signals.hasRefreshTokenField, true);
  assert.equal(s.signals.hasExpiresField, true);
  assert.match(s.response.body.data.access_token, /<redacted string len=22/);
  assert.match(s.request.body.code, /<redacted string len=18/);
  assert.deepEqual(s.request.headers, { atk: '<redacted len=13>', 'content-type': 'application/json', cookie: '<redacted len=7>' });
  assert.ok(s.signals.expiryFields.some((f) => f.path === 'data.expires_in' && f.value === 1800));
});

test('非 JSON 响应/数组脱敏也安全', () => {
  assert.equal(redactObject({ a: [{ token: 'x' }, { token: 'y' }, { token: 'z' }, { token: 'w' }, { token: 'v' }, { token: 'u' }] }).a.__array, true);
  const s = summarizeAuthExchange({ text: 'not json access_token=abc', reqBody: 'bad', status: 200 });
  assert.equal(s.response.body.__nonJson, true);
  assert.ok(!JSON.stringify(s).includes('access_token=abc'));
});
