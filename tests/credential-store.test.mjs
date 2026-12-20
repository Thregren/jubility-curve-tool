// 上传令牌的系统凭据库封装测试（不碰真实钥匙串/凭据管理器：用假的命令执行器）。
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createCredentialStore, validateToken, CREDENTIAL_ACCOUNT, CREDENTIAL_SERVICE,
} from '../lib/credential-store.mjs';

test('validateToken：接受单行可见 ASCII，拒绝空值/空格/换行/超长', () => {
  assert.equal(validateToken('  abc.DEF_123-xyz  '), 'abc.DEF_123-xyz');
  assert.equal(validateToken('\uFEFFtoken-123'), 'token-123');
  assert.throws(() => validateToken(''), /为空/);
  assert.throws(() => validateToken('abc def'), /格式不对/);
  assert.throws(() => validateToken('abc\ndef'), /格式不对/);
  assert.throws(() => validateToken('x'.repeat(5000)), /太长/);
});

test('macOS：通过 security 读写钥匙串，令牌只出现在 -w 参数里', () => {
  const calls = [];
  let stored = null;
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    assert.equal(cmd, '/usr/bin/security');
    if (args[0] === 'add-generic-password') {
      stored = args[args.indexOf('-w') + 1];
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'find-generic-password') {
      return stored == null ? { status: 44, stdout: '', stderr: 'could not be found' } : { status: 0, stdout: stored + '\n', stderr: '' };
    }
    if (args[0] === 'delete-generic-password') {
      const had = stored != null;
      stored = null;
      return had ? { status: 0, stdout: '', stderr: '' } : { status: 44, stdout: '', stderr: 'could not be found' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const store = createCredentialStore({ platform: 'darwin', run });
  assert.match(store.describe(), /钥匙串/);
  assert.equal(store.get(), null);
  store.set('tok-mac-123');
  assert.equal(stored, 'tok-mac-123');
  assert.equal(store.get(), 'tok-mac-123');
  assert.ok(calls[1][1].includes('-U'), '应带 -U 覆盖旧令牌');
  assert.ok(calls[1][1].includes(CREDENTIAL_ACCOUNT));
  assert.ok(calls[1][1].includes(CREDENTIAL_SERVICE));
  store.clear();
  assert.equal(store.get(), null);
  store.clear(); // 本来没有也不报错
});

test('macOS：钥匙串读取遇到非「未找到」错误要报出来', () => {
  const store = createCredentialStore({
    platform: 'darwin',
    run: () => ({ status: 51, stdout: '', stderr: 'User interaction is not allowed.' }),
  });
  assert.throws(() => store.get(), /读取系统钥匙串失败.*User interaction/);
});

test('Windows：走 PowerShell 凭据管理器，令牌只从 stdin 传入、不进命令行参数', () => {
  const calls = [];
  let stored = null;
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    assert.equal(cmd, 'powershell.exe');
    assert.ok(args.includes('-EncodedCommand'));
    assert.doesNotThrow(() => Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le'));
    const op = opts.env.YYJ_CRED_OP;
    if (op === 'set') { stored = opts.input; return { status: 0, stdout: '', stderr: '' }; }
    if (op === 'get') return stored == null ? { status: 3, stdout: '', stderr: '' } : { status: 0, stdout: stored, stderr: '' };
    if (op === 'clear') { stored = null; return { status: 0, stdout: '', stderr: '' }; }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const store = createCredentialStore({ platform: 'win32', run });
  assert.match(store.describe(), /Windows 凭据管理器/);
  assert.equal(store.get(), null);
  store.set('tok-win-456');
  assert.equal(stored, 'tok-win-456');
  assert.equal(store.get(), 'tok-win-456');
  store.clear();
  assert.equal(store.get(), null);
  const setCall = calls.find((c) => c.opts.env.YYJ_CRED_OP === 'set');
  assert.ok(!setCall.args.join(' ').includes('tok-win-456'), '令牌不能出现在命令行参数（进程列表可见）');
  assert.ok(!JSON.stringify(setCall.opts.env).includes('tok-win-456'), '令牌不能放在环境变量里');
  assert.equal(setCall.opts.env.YYJ_CRED_TARGET, CREDENTIAL_SERVICE);
  assert.equal(setCall.opts.env.YYJ_CRED_ACCOUNT, CREDENTIAL_ACCOUNT);
});

test('Windows：CredReadW 失败（非「不存在」）时抛错，不误报为未配置', () => {
  const store = createCredentialStore({
    platform: 'win32',
    run: () => ({ status: 1, stdout: '', stderr: 'CredReadW failed' }),
  });
  assert.throws(() => store.get(), /读取 Windows 凭据管理器失败.*CredReadW/);
});
