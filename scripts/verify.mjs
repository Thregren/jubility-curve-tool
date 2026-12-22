#!/usr/bin/env node
// 交付自检：一条命令把「数据 → 数据包 → 曲库 → 缓存」全查一遍，输出 PASS/FAIL 表。
//
//   node scripts/verify.mjs            查一遍
//   node scripts/verify.mjs --json     机器可读输出
//   node scripts/verify.mjs --strict   有 WARN 也算失败（发版前用）
//
// 只读，不写任何东西。退出码：0 全过 / 1 有 FAIL / 2 有 WARN（--strict 时 1）
import fs from 'node:fs';
import path from 'node:path';
import { listProfiles, readBundleFile } from '../lib/profile-store.mjs';
import { validateBundle } from '../lib/bundle.mjs';
import { splitEPlays } from '../lib/model.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const strict = argv.includes('--strict');

const rows = [];
const add = (level, name, detail) => rows.push({ level, name, detail });
const pass = (n, d) => add('PASS', n, d);
const fail = (n, d) => add('FAIL', n, d);
const warn = (n, d) => add('WARN', n, d);
const info = (n, d) => add('INFO', n, d);

const readJson = (f, dflt = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isDir = (f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };
const listDir = (f, re) => { try { return fs.readdirSync(f).filter((x) => re.test(x)); } catch { return []; } };

const state = process.env.YYJ_STATE_DIR || path.join(ROOT, 'data');
const profiles = listProfiles(state);
const played = new Set();
for (const profile of profiles) {
  try {
    const bundle = readBundleFile(profile.bundle);
    validateBundle(bundle);
    if (bundle.roleid !== profile.roleid) throw new Error('角色编号与目录不一致');
    for (const record of bundle.records) played.add(String(record.sid));
    pass('玩家数据包', bundle.records.length + ' 条记录');
  } catch (error) {
    fail('玩家数据包', error.message);
  }
}

if (!profiles.length) {
  const legacy = readJson(path.join(state, 'records.json'));
  if (!Array.isArray(legacy) || !legacy.length) fail('快照', '请先抓取数据或指定 YYJ_STATE_DIR');
  else {
    const { records } = splitEPlays(legacy);
    for (const record of records) played.add(String(record.sid));
    pass('旧版快照', records.length + ' 条有效记录');
  }
}

const songs = {
  ...readJson(path.join(ROOT, 'data', 'songs-meta.auto.json'), {})?.items,
  ...readJson(path.join(ROOT, 'data', 'songs-meta.json'), {}),
};
const missing = [...played].filter((sid) => !songs[sid]);
if (!Object.keys(songs).length) fail('曲库元数据', '没有本地曲库');
else if (missing.length) warn('曲库元数据', missing.length + ' 首已游玩曲目缺少元数据');
else pass('曲库元数据', Object.keys(songs).length + ' 首');

const logs = path.join(state, 'logs');
if (isDir(logs)) {
  const n = listDir(logs, /\.ndjson$/).length;
  pass('抓取日志', `data/logs · ${n} 份 ndjson`);
} else info('抓取日志', '还没建立（下次 fetch 会自动写）');
if (exists(path.join(state, '.sysproxy-backup.json'))) fail('系统代理', '发现未还原的代理快照 —— 跑 node fetch.mjs --restore');
else pass('系统代理', '没有残留快照');

// ---------------------------------------------------------------- 输出
const order = { FAIL: 0, WARN: 1, INFO: 2, PASS: 3 };
rows.sort((a, b) => order[a.level] - order[b.level]);
if (asJson) {
  console.log(JSON.stringify({ ok: !rows.some((r) => r.level === 'FAIL'), strictOk: !rows.some((r) => r.level === 'FAIL' || r.level === 'WARN'), rows }, null, 1));
} else {
  const icon = { PASS: '✅', WARN: '⚠️ ', FAIL: '❌', INFO: 'ℹ️ ' };
  console.log('\n音游街抓取 · 交付自检\n' + '─'.repeat(64));
  for (const r of rows) console.log(` ${icon[r.level]} ${r.name.padEnd(10)} ${r.detail}`);
  const fails = rows.filter((r) => r.level === 'FAIL').length;
  const warns = rows.filter((r) => r.level === 'WARN').length;
  console.log('─'.repeat(64));
  console.log(` ${fails ? '❌ 有 ' + fails + ' 项失败' : '✅ 没有失败项'}${warns ? ' · ⚠️ ' + warns + ' 项提醒' : ''}\n`);
}
process.exit(rows.some((r) => r.level === 'FAIL') ? 1 : (strict && rows.some((r) => r.level === 'WARN') ? 2 : 0));
