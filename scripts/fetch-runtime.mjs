// 把 Node 运行时下载到 runtime/ 里，让这套工具不依赖目标机器装 Node。
//
//   node scripts/fetch-runtime.mjs                 下当前平台（macOS arm64 / x64、Windows、Linux）
//   node scripts/fetch-runtime.mjs --plat win32-x64  再多下一个平台（可重复）
//   node scripts/fetch-runtime.mjs --ver v22.14.0    指定版本（默认取官方 index.json 里最新的 LTS）
//   node scripts/fetch-runtime.mjs --list            只列 runtime/ 里已经有什么
//
// 下完只留一个可执行文件：runtime/<plat>/node（Windows 是 node.exe），中间解包目录会删掉。
// 官方 SHASUMS256.txt 会用来校验，校验不过直接失败，不会留下半个运行时。
//
// 这套工具只在「打包/分发」这一步需要联网；目标机器拿到 runtime/ 后完全离线可用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(import.meta.dirname);          // 项目根目录
const RUNTIME = path.join(HERE, 'runtime');
const MANIFEST = path.join(RUNTIME, 'manifest.json');
const MIRROR = process.env.YYJ_NODE_MIRROR || 'https://nodejs.org/dist';

const ARCH_MAP = { arm64: 'arm64', x64: 'x64', ia32: 'x86' };

function parseArgs(argv) {
  const o = { plats: [], ver: '', list: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--plat') o.plats.push(argv[++i]);
    else if (a.startsWith('--plat=')) o.plats.push(a.slice(7));
    else if (a === '--ver') o.ver = argv[++i];
    else if (a.startsWith('--ver=')) o.ver = a.slice(6);
    else if (a === '--list') o.list = true;
    else if (a === '--force') o.force = true;
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：node scripts/fetch-runtime.mjs [选项]',
        '',
        '  --plat <平台>   要下哪个平台（可重复）：darwin-arm64 / darwin-x64 / win32-x64 / win32-arm64 / linux-x64 / linux-arm64',
        '  --ver <版本>    指定 Node 版本，例如 v22.14.0（默认取最新 LTS）',
        '  --force         已存在也重新下',
        '  --list          只列 runtime/ 现状',
      ].join('\n'));
      process.exit(0);
    }
  }
  if (!o.plats.length) o.plats.push(currentPlat());
  return o;
}

function currentPlat() {
  const p = process.platform === 'win32' ? 'win32' : process.platform;
  const a = ARCH_MAP[process.arch] || process.arch;
  return p + '-' + a;
}

function get(url, redirect = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'yyj-runtime-fetch' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirect < 5) {
        res.resume();
        return get(res.headers.location, redirect + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + '：' + url)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function latestLts() {
  const json = JSON.parse((await get(MIRROR + '/index.json')).toString('utf8'));
  const lts = json.filter((v) => v.lts && v.files && v.files.indexOf('linux-x64') >= 0);
  if (!lts.length) throw new Error('拿不到 Node 版本列表');
  return lts[0].version;       // index.json 按版本倒序
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 安全删除：只允许删 tmp 目录下、或 runtime/<plat> 这两个范围内的东西
function rmInside(target, allowedRoots) {
  const full = path.resolve(target);
  const ok = allowedRoots.some((r) => {
    const root = path.resolve(r);
    return full === root || full.startsWith(root + path.sep);
  });
  if (!ok) throw new Error('拒绝删除不在允许范围内的路径：' + full);
  fs.rmSync(full, { recursive: true, force: true });
}

async function fetchOne(ver, plat, opts) {
  const isWin = plat.startsWith('win32');
  const ext = isWin ? 'zip' : 'tar.gz';
  // 官方发行包对 Windows 用的是 win-x64 / win-arm64（不是 win32-x64），目录名也跟着变
  const archivePlat = isWin ? 'win-' + plat.split('-')[1] : plat;
  const file = 'node-' + ver + '-' + archivePlat + '.' + ext;
  const dest = path.join(RUNTIME, plat);
  const exe = path.join(dest, isWin ? 'node.exe' : 'node');
  if (fs.existsSync(exe) && !opts.force) {
    const mb = (fs.statSync(exe).size / 1048576).toFixed(0);
    console.log('  ' + plat + '：已有 ' + ver + '（' + mb + ' MB），跳过（--force 可重下）');
    return { plat, ver, skipped: true };
  }

  console.log('  下载 ' + file + ' …');
  const [buf, sums] = await Promise.all([
    get(MIRROR + '/' + ver + '/' + file),
    get(MIRROR + '/' + ver + '/SHASUMS256.txt'),
  ]);
  const hash = sha256(buf);
  const want = sums.toString('utf8').split('\n').map((l) => l.trim().split(/\s+/))
    .filter((a) => a.length === 2 && a[1] === file).map((a) => a[0])[0];
  if (!want) throw new Error('SHASUMS256.txt 里没有 ' + file);
  if (want !== hash) throw new Error('校验失败：' + file + '（期望 ' + want + '，实际 ' + hash + '）');
  console.log('  校验通过 sha256=' + hash.slice(0, 16) + '…（' + (buf.length / 1048576).toFixed(0) + ' MB）');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-node-'));
  try {
    const archive = path.join(tmp, file);
    fs.writeFileSync(archive, buf);
    if (isWin) {
      // macOS 自带 unzip；Windows 10+ 自带 tar（libarchive 也能解 zip）
      try { execFileSync('/usr/bin/unzip', ['-q', archive, '-d', tmp], { stdio: 'ignore' }); }
      catch { execFileSync('tar', ['-xf', archive, '-C', tmp], { stdio: 'ignore' }); }
    } else {
      execFileSync('tar', ['-xzf', archive, '-C', tmp], { stdio: 'ignore' });
    }
    const dir = fs.readdirSync(tmp).filter((n) => n.startsWith('node-') && fs.statSync(path.join(tmp, n)).isDirectory())[0];
    if (!dir) throw new Error('解包后没找到 node-* 目录');
    const src = isWin ? path.join(tmp, dir, 'node.exe') : path.join(tmp, dir, 'bin', 'node');
    if (!fs.existsSync(src)) throw new Error('解包后没找到可执行文件：' + src);
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(src, exe);
    try { fs.chmodSync(exe, 0o755); } catch {}
    const mb = (fs.statSync(exe).size / 1048576).toFixed(0);
    console.log('  装好：' + path.relative(HERE, exe) + '（' + mb + ' MB）');
    // 顺手验一下它能不能跑（跨平台下载时跳过，本机架构才验）
    if (plat === currentPlat()) {
      const v = execFileSync(exe, ['-v'], { encoding: 'utf8' }).trim();
      console.log('  自检：' + v);
    }
    return { plat, ver, sha256: hash, bytes: fs.statSync(exe).size };
  } finally {
    rmInside(tmp, [os.tmpdir()]);
  }
}

function listRuntime() {
  if (!fs.existsSync(RUNTIME)) { console.log('runtime/ 还是空的（跑一次本脚本就会生成）。'); return; }
  const items = fs.existsSync(MANIFEST) ? (JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).plats || {}) : {};
  for (const d of fs.readdirSync(RUNTIME)) {
    const exe = path.join(RUNTIME, d, process.platform === 'win32' ? 'node.exe' : 'node');
    if (!fs.existsSync(exe)) continue;
    const info = items[d] || {};
    console.log('  ' + d.padEnd(14) + (info.ver || '?') + '  ' + (fs.statSync(exe).size / 1048576).toFixed(0) + ' MB'
      + (fs.statSync(exe).mode & 0o111 ? '' : '  （没有执行权限，启动器会自动 chmod）'));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) { listRuntime(); return; }
  const ver = opts.ver || await latestLts();
  console.log('Node ' + ver + '　目标平台：' + opts.plats.join('、'));
  fs.mkdirSync(RUNTIME, { recursive: true });
  const results = [];
  for (const plat of opts.plats) {
    if (!/^(darwin|win32|linux)-(arm64|x64|x86)$/.test(plat)) throw new Error('平台名不认识：' + plat);
    results.push(await fetchOne(ver, plat, opts));
  }
  let manifest = { plats: {} };
  try { manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch {}
  manifest.plats = manifest.plats || {};
  for (const r of results) {
    if (r.skipped) continue;
    manifest.plats[r.plat] = { ver: r.ver, sha256: r.sha256, bytes: r.bytes, fetchedAt: new Date().toISOString() };
  }
  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
  console.log('');
  console.log('完成。启动器（run.command / run.bat）会自动优先用 runtime/ 里的这份，系统没装 Node 也能跑。');
}

main().catch((e) => { console.error('失败：' + e.message); process.exit(1); });
