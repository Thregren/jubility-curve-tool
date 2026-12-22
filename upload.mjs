#!/usr/bin/env node
// 把本地游戏数据上传到谱面查看器 ub.thregren.world（外部上传接口 v1）。
//
// 用法：
//   node upload.mjs                    读取系统凭据库里的令牌，上传当前快照
//   node upload.mjs --save-token       从终端（不回显）或 stdin 读令牌并存入系统凭据库
//   node upload.mjs --clear-token      删除系统凭据库里的上传令牌
//   node upload.mjs --status-json      输出是否已配置令牌（GUI 用，不打印令牌本身）
//   node upload.mjs --state-dir <dir>  指定数据目录（默认 YYJ_STATE_DIR 或 ./data）
//
// 获取上传令牌：登录 https://ub.thregren.world →「我的账号」→「外部工具上传」→「生成令牌」。
// 令牌只放系统凭据库（macOS 钥匙串 / Windows 凭据管理器 / Linux libsecret），不写文件、
// 不进 URL、不进日志。上传的文件是 data/ 下的 records.json、player.json 和头像（转成 PNG）。
import fs from 'node:fs';
import path from 'node:path';
import { credentialStore, validateToken, UPLOAD_HOST } from './lib/credential-store.mjs';
import { uploadSnapshot } from './lib/uploader.mjs';
import { emit, PREFIX } from './lib/progress.mjs';
import {
  listProfiles, readActiveRoleid, profileDir, bundleName, readBundleFile, isValidRoleid,
} from './lib/profile-store.mjs';

const HERE = import.meta.dirname;
let emittedError = '';
const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const valueOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

function printGuide() {
  console.log('获取上传令牌：');
  console.log('  1. 打开 https://' + UPLOAD_HOST + ' 并登录谱面查看器');
  console.log('  2. 进入「我的账号 → 外部工具上传」');
  console.log('  3. 点「生成令牌」并复制令牌');
  console.log('  4. 桌面版：在完成页的「上传到谱面查看器」里粘贴并保存；');
  console.log('     命令行：运行 node upload.mjs --save-token 后粘贴（输入不回显），再运行 node upload.mjs');
  console.log('令牌只保存在系统凭据库（' + credentialStore.describe() + '），90 天有效；重新生成或撤销后旧令牌失效。');
}

function printHelp() {
  console.log([
    '用法：node upload.mjs [选项]',
    '',
    '  （不带参数）           上传当前快照到 ' + UPLOAD_HOST,
    '  --save-token           保存上传令牌到系统凭据库（从 stdin 或隐藏输入读取）',
    '  --clear-token          清除已保存的上传令牌',
    '  --status-json          输出 @@YYJ@@ 前缀的令牌配置状态（GUI 用）',
    '  --state-dir <dir>      数据目录（默认 YYJ_STATE_DIR 或脚本旁的 data/）',
    '  --profile <roleid>     选择要上传的玩家角色（默认 active.json 指向的最近角色）',
    '  --list-profiles        列出本机已抓取的不同玩家数据包',
    '  --help, -h             显示帮助',
    '',
    '上传当前玩家角色的单文件数据包（玩家资料 + 游玩记录 + 可选头像），由工具拆分后发给现有接口。',
    '不同玩家按 roleid 分别存放在 profiles/wahlap/<roleid>/ 下；用 --profile 选择，不会互相覆盖。',
    '顺序固定，遇到失败立即停止；网络超时与 502/503/504 会有限次数退避重试。',
  ].join('\n'));
  console.log('');
  printGuide();
}

function promptHidden(promptText) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const finish = () => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      stdout.write('\n');
      resolve(buf);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') { finish(); return; }
        if (ch === '\u0003') { // Ctrl-C
          stdin.removeListener('data', onData);
          try { stdin.setRawMode(false); } catch {}
          stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }
        if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function readTokenInput() {
  if (process.stdin.isTTY) return promptHidden('粘贴上传令牌（输入不回显，回车确认）：');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
}

async function main() {
  if (has('--help') || has('-h')) { printHelp(); return; }
  const sdIdx = argv.indexOf('--state-dir');
  if (sdIdx >= 0 && !argv[sdIdx + 1]) throw new Error('--state-dir 后面要跟目录');
  const stateDir = path.resolve(valueOf('--state-dir') || process.env.YYJ_STATE_DIR || path.join(HERE, 'data'));

  if (has('--list-profiles')) {
    const profiles = listProfiles(stateDir);
    const active = readActiveRoleid(stateDir);
    if (!profiles.length) { console.log('还没有已抓取的角色数据（' + path.join(stateDir, 'profiles', 'wahlap') + '）。'); return; }
    console.log('本机已抓取的角色：');
    for (const p of profiles) {
      console.log('  ' + (p.roleid === active ? '* ' : '  ') + p.roleid + '  ' + (p.name || '（未取到昵称）') +
        '  · ' + p.records + ' 局 / E ' + p.ePlays + ' / 0 分 ' + p.zeroPlays + '  · 更新 ' + (p.updatedAt || '?'));
    }
    return;
  }

  if (has('--status-json')) {
    const status = { configured: false, backend: credentialStore.describe(), error: '' };
    try { status.configured = !!credentialStore.get(); } catch (e) { status.error = e.message; }
    fs.writeSync(1, PREFIX + JSON.stringify({ type: 'upload-status', status }) + '\n');
    return;
  }

  if (has('--save-token')) {
    const raw = await readTokenInput();
    const token = validateToken(raw);
    credentialStore.set(token);
    console.log('上传令牌已保存到系统凭据库（' + credentialStore.describe() + '）。');
    console.log('现在可以运行：node upload.mjs');
    return;
  }

  if (has('--clear-token')) {
    credentialStore.clear();
    console.log('已从系统凭据库清除上传令牌。');
    return;
  }

  let token = null;
  try { token = credentialStore.get(); } catch (e) { throw new Error('读取系统凭据库失败：' + e.message); }
  if (!token) {
    console.error('还没有配置上传令牌。');
    printGuide();
    process.exitCode = 1;
    return;
  }
  try {
    validateToken(token);
  } catch (e) {
    const msg = '本机保存的上传令牌无效或格式不对。请打开 https://ub.thregren.world 登录谱面查看器，在「我的账号 → 外部工具上传」重新生成令牌，再回到本工具更新上传令牌。';
    console.error('失败：' + msg + '（' + e.message + '）');
    emit('upload', { event: 'error', message: msg, tokenInvalid: true });
    process.exitCode = 1;
    return;
  }

  // 选择玩家角色：--profile 指定，否则用 active.json；多角色且没有 active 时必须显式指定，绝不混用
  const profiles = listProfiles(stateDir);
  let roleid = valueOf('--profile') || '';
  if (roleid) {
    if (!isValidRoleid(roleid)) throw new Error('--profile 的 roleid 格式不对');
    if (!fs.existsSync(path.join(profileDir(stateDir, roleid), bundleName(roleid)))) throw new Error('找不到角色 ' + roleid + ' 的数据包（可用 --list-profiles 查看）');
  } else if (profiles.length) {
    roleid = readActiveRoleid(stateDir) || '';
    if (!roleid) throw new Error('本机有多个玩家数据包，请用 --profile <roleid> 指定要上传的角色（--list-profiles 查看）');
  }
  let bundleFile = null;
  let bundle = null;
  if (roleid) {
    bundleFile = path.join(profileDir(stateDir, roleid), bundleName(roleid));
    bundle = readBundleFile(bundleFile);
    const pname = bundle && bundle.player && bundle.player.normalized ? bundle.player.normalized.name : '';
    console.log('上传角色：' + roleid + (pname ? '（' + pname + '）' : '') + ' · 数据包 ' + bundleFile);
  } else if (!fs.existsSync(path.join(stateDir, 'records.json'))) {
    throw new Error('还没有可上传的数据：请先抓取一次（' + stateDir + '）');
  }

  const res = await uploadSnapshot({
    stateDir,
    roleid: roleid || undefined,
    bundleFile: bundleFile || undefined,
    token,
    log: (line) => console.log(line),
    onEvent: (event, data) => {
      if (event === 'error') emittedError = (data && data.message) || '';
      emit('upload', Object.assign({ event }, data || {}));
    },
  });
  console.log('上传完成：' + res.summary);
}

main().catch((e) => {
  const msg = (e && e.message) || String(e);
  console.error('失败：' + msg);
  // uploadSnapshot 已经发过 error 事件时不再重复发一遍（GUI 可能会弹两次/记两次）
  if (msg !== emittedError) emit('upload', { event: 'error', message: msg });
  process.exitCode = 1;
});
