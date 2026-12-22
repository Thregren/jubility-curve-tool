// 扫码版首次绑定流程契约：静态检查关键步骤，避免以后重构误删标准流程。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('qr-capture：两次取码，第一次 agree_grant_auth 自动发现 roleid，第二次换 access_token', () => {
  const s = fs.readFileSync('qr-capture.mjs', 'utf8');
  assert.match(s, /action: 'agree_grant_auth', code: code1, channel_id: 2/);
  assert.match(s, /const roleid = ui && typeof ui\.roleid === 'string'/);
  assert.match(s, /const code2 = await getWxCode\(\)/);
  assert.match(s, /action: 'get_access_token', code: code2/);
  assert.match(s, /YYJ_NO_LOGIN: '1'/);
  assert.match(s, /path\.join\(HERE, 'fetch\.mjs'\)/);
});
test('fetch.mjs：支持无头 YYJ_TOKEN + YYJ_ROLEID，不启动微信抓包登录', () => {
  const s = fs.readFileSync('fetch.mjs', 'utf8');
  assert.match(s, /process\.env\.YYJ_TOKEN/);
  assert.match(s, /YYJ_NO_LOGIN/);
  assert.match(s, /YYJ_IGNORE_CACHED_TOKEN/);
});
test('扫码版 Go 宿主：内置 YYB 识别、agree_grant_auth 绑定与多用户 profile', () => {
  const qr = fs.readFileSync('desktop/qr.go', 'utf8');
  assert.match(qr, /yyb-go/);
  assert.match(qr, /\/qr\?as_base64=true/);
  assert.match(qr, /qr-capture\.mjs/);
  const main = fs.readFileSync('desktop/main.go', 'utf8');
  assert.match(main, /appMode\s+= "standard"/);
  assert.match(main, /web-qr/);
});
