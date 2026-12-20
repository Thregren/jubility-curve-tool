// Windows reg.exe 输出解码/缺失值识别回归：中文 Windows 管道输出是 GBK（CP936），不是 UTF-8。
import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeRegOutput, isRegValueMissing } from '../lib/sysproxy-win32.mjs';

const GBK_MISSING = Buffer.from(
  'b4edcef33a20cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4d7a2b2e1b1edcfeebbf2d6b5a1a30d0a', 'hex');

test('decodeRegOutput：UTF-8 合法时原样解码，ASCII 注册表输出不受影响', () => {
  assert.equal(decodeRegOutput(Buffer.from('AutoConfigURL    REG_SZ    http://127.0.0.1:45931/commands/pac\r\n', 'utf8')).trim(),
    'AutoConfigURL    REG_SZ    http://127.0.0.1:45931/commands/pac');
  assert.equal(decodeRegOutput(Buffer.from('错误: 拒绝访问。\r\n', 'utf8')).trim(), '错误: 拒绝访问。');
  assert.equal(decodeRegOutput(Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])), 'AB');
  assert.equal(decodeRegOutput('already text'), 'already text');
  assert.equal(decodeRegOutput(null), '');
});

test('decodeRegOutput：中文 Windows 的 GBK 错误信息不再变成乱码', () => {
  const text = decodeRegOutput(GBK_MISSING);
  assert.equal(text.trim(), '错误: 系统找不到指定的注册表项或值。');
  assert.ok(!text.includes('\uFFFD'), '不能残留替换字符');
  assert.equal(isRegValueMissing(text), true, 'GBK 解码后应识别为「注册表值不存在」');
});

test('isRegValueMissing：英文输出/其它错误判定正确', () => {
  assert.equal(isRegValueMissing('ERROR: The system was unable to find the specified registry key or value.'), true);
  assert.equal(isRegValueMissing('错误: 系统找不到指定的注册表项或值。'), true);
  assert.equal(isRegValueMissing('ERROR: Access is denied.'), false);
  assert.equal(isRegValueMissing('错误: 拒绝访问。'), false);
  assert.equal(isRegValueMissing(''), false);
});
