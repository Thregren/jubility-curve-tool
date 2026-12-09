import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';

const source = readFileSync(new URL('../lib/report-client.js', import.meta.url), 'utf8')
  .replace(/\}\)\(\);\s*$/, 'globalThis.exportFilename = exportFilename; })();');
const script = new Script(source);
const at = new Date('2026-12-09T16:04:05.000Z');

function load(name) {
  const context = {
    window: { DATA: { gridPlayer: { name } } },
    document: { readyState: 'loading', addEventListener() {} },
  };
  script.runInNewContext(context);
  return context.exportFilename;
}

test('报告的图片、CSV 与对比摘要共用昵称、UTC+8 导出时刻和材料类型', () => {
  const name = load('音游猫🎵');
  assert.equal(name('横版看板', 'jpg', at), '音游猫🎵-2026-12-10_00-04-05-横版看板.jpg');
  assert.equal(name('游玩明细', 'csv', at), '音游猫🎵-2026-12-10_00-04-05-游玩明细.csv');
  assert.equal(name('对比摘要', 'json', at), '音游猫🎵-2026-12-10_00-04-05-对比摘要.json');
});

test('缺少昵称或昵称含文件名保留字符时仍能导出', () => {
  assert.equal(load(undefined)('对比摘要', 'json', at), '音游街玩家-2026-12-10_00-04-05-对比摘要.json');
  assert.equal(load(' A/\\:*?"<>|B. ')('对比摘要', 'json', at), 'A_B-2026-12-10_00-04-05-对比摘要.json');
  assert.ok(Buffer.byteLength(load('🎵'.repeat(100))('10级定数总表', 'jpg', at)) < 255);
});
