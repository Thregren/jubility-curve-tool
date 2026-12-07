#!/usr/bin/env node
// 生成 MITM 用的自签证书（纯 Node，不需要 openssl —— Windows 上也能双击/一键跑）
//
//   node scripts/gen-certs.mjs                 生成到 ./certs（已存在就跳过）
//   node scripts/gen-certs.mjs --force         重新生成（旧的会被覆盖）
//   node scripts/gen-certs.mjs --to <目录>     指定项目目录
//   node scripts/gen-certs.mjs --print-ca      只打印根证书路径与指纹
//
// 根证书装进系统信任区是另一回事（要授权）：
//   node fetch.mjs --ca-only      # 会检查并安装
//   node fetch.mjs --ca-uninstall # 撤回
import fs from 'node:fs';
import path from 'node:path';
import { ensureCertFiles, certsPresent, caFingerprint, certPaths, LEAF_HOSTS } from '../lib/certgen.mjs';

const argv = process.argv.slice(2);
const force = argv.includes('--force');
const di = argv.indexOf('--to');
const target = di >= 0 ? path.resolve(argv[di + 1] || '.') : path.dirname(import.meta.dirname);
const certDir = path.join(target, 'certs');

if (argv.includes('--print-ca')) {
  const p = certPaths(certDir);
  console.log(JSON.stringify({ caFile: p.ca, fingerprint: caFingerprint(certDir), present: certsPresent(certDir) }));
  process.exit(0);
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    '用法：node scripts/gen-certs.mjs [选项]',
    '',
    '  --to <目录>   生成到哪个项目目录下的 certs/（默认就是本工具目录）',
    '  --force       已有证书也重新生成',
    '  --print-ca    只打印根证书路径与指纹（JSON）',
  ].join('\n'));
  process.exit(0);
}

if (!force && certsPresent(certDir)) {
  console.log('证书已存在：' + certDir);
  console.log('根证书指纹：' + caFingerprint(certDir));
  console.log('要重新生成加 --force。');
  process.exit(0);
}

const r = ensureCertFiles(certDir, { force, log: (s) => console.log(s.trimEnd()) });
const p = certPaths(certDir);
console.log('');
console.log('证书已生成：' + certDir);
console.log('  根证书：' + path.basename(p.ca) + '（指纹 ' + r.fingerprint + '）');
console.log('  叶子：' + LEAF_HOSTS.join('、'));
console.log('');
console.log('接下来把它装进信任区（会弹一次授权）：');
console.log('  node fetch.mjs --ca-only');
fs.chmodSync(p.caKey, 0o600);
for (const h of LEAF_HOSTS) {
  try { fs.chmodSync(p.leafKey(h), 0o600); } catch {}
}
