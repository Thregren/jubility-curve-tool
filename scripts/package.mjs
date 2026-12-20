// 打一个「拷到 Windows 就能双击用」的分发包。
//
//   node scripts/package.mjs                      默认 win32-x64
//   node scripts/package.mjs --plat darwin-arm64  也可以打 Mac 包
//   node scripts/package.mjs --no-runtime         不带运行时（目标机器得自己装 Node）
//   node scripts/package.mjs --out dist           指定输出目录
//
// 包里有：代码 + lib/ + scripts/ + 内嵌 Node 运行时（可选）
//        + 空 data/ out/ + 使用说明.txt。解压后双击 run.bat（Mac 双击 run.command）即可。
//
// 证书和私钥由目标机器首次使用时生成，不进分发包。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDistDir, readVersion, validateVersion } from './build-version.mjs';

const HERE = path.dirname(import.meta.dirname);
const argv = process.argv.slice(2);
const opt = { plat: 'win32-x64', out: path.join(HERE, 'dist'), runtime: true, srcOnly: false };
function argValue(i) {
  const value = argv[i + 1];
  if (!value || value.startsWith('-')) throw new Error(`${argv[i]} 缺少参数`);
  return value;
}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--plat') opt.plat = argValue(i++);
  else if (a.startsWith('--plat=')) opt.plat = a.slice(7);
  else if (a === '--out') opt.out = path.resolve(argValue(i++));
  else if (a === '--version') opt.version = argValue(i++);
  else if (a.startsWith('--version=')) opt.version = a.slice(10);
  else if (a === '--no-runtime') opt.runtime = false;
  else if (a === '--src-only') { opt.srcOnly = true; opt.runtime = false; }
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/package.mjs [--plat win32-x64] [--out dist] [--version X.Y.Z] [--no-runtime] [--src-only]');
    process.exit(0);
  } else throw new Error('不认识的参数：' + a);
}
if (!/^(win32|darwin|linux)-(x64|arm64)$/.test(opt.plat)) {
  console.error('平台名不认识：' + opt.plat);
  process.exit(1);
}

const isWin = opt.plat.startsWith('win32');
const version = opt.version === undefined ? readVersion(HERE) : validateVersion(opt.version);
const platform = opt.plat.replace(/^win32-/, 'windows-').replace(/^darwin-/, 'macos-');
const pkgName = `yyj-v${version}-${opt.srcOnly ? 'cli-src' : platform + '-cli'}`;
const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-pkg-'));
const stage = path.join(stageRoot, pkgName);

function log(s) { console.log(s); }
function rmInside(target, roots) {
  const full = path.resolve(target);
  const ok = roots.some((r) => {
    const root = path.resolve(r);
    return full === root || full.startsWith(root + path.sep);
  });
  if (!ok) throw new Error('拒绝删除不在允许范围内的路径：' + full);
  fs.rmSync(full, { recursive: true, force: true });
}
function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: (p) => path.basename(p) !== '.DS_Store' });
}

try {
  log('打包 ' + pkgName + '（' + opt.plat + '）');
  fs.mkdirSync(stage, { recursive: true });

  // 1) 代码
  const topFiles = ['fetch.mjs', 'chart.mjs', 'poster.mjs', 'report.mjs', 'covers.mjs', 'radar.mjs', 'meta.mjs',
    'capture.mjs',   // 截包找分类（rating_info / COMMON·PICK UP 榜单）
    'upload.mjs',    // 上传快照到谱面查看器 ub.thregren.world
    'README.md', '使用说明.md', 'run.command', 'run.bat', '.gitignore'];
  for (const f of topFiles) {
    const src = path.join(HERE, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, f));
  }
  fs.writeFileSync(path.join(stage, 'VERSION'), version + '\n');
  copyDir(path.join(HERE, 'lib'), path.join(stage, 'lib'));
  copyDir(path.join(HERE, 'scripts'), path.join(stage, 'scripts'));
  // docs/ 里是口径与契约说明，出问题时要能对着查
  if (fs.existsSync(path.join(HERE, 'docs'))) copyDir(path.join(HERE, 'docs'), path.join(stage, 'docs'));
  // 内嵌字体：不带的话产物会回落系统字体（能跑，但换机器字形就变了）
  if (fs.existsSync(path.join(HERE, 'assets'))) copyDir(path.join(HERE, 'assets'), path.join(stage, 'assets'));

  // 2) 运行时
  if (opt.runtime) {
    const exe = path.join(HERE, 'runtime', opt.plat, isWin ? 'node.exe' : 'node');
    if (!fs.existsSync(exe)) {
      log('  运行时缺 ' + opt.plat + '，先下载…');
      execFileSync(process.execPath, [path.join(HERE, 'scripts', 'fetch-runtime.mjs'), '--plat', opt.plat], { stdio: 'inherit' });
    }
    const destDir = path.join(stage, 'runtime', opt.plat);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(exe, path.join(destDir, isWin ? 'node.exe' : 'node'));
    const man = path.join(HERE, 'runtime', 'manifest.json');
    if (fs.existsSync(man)) fs.copyFileSync(man, path.join(stage, 'runtime', 'manifest.json'));
    try { fs.chmodSync(path.join(destDir, isWin ? 'node.exe' : 'node'), 0o755); } catch {}
    log('  运行时 ' + opt.plat + '：' + (fs.statSync(path.join(destDir, isWin ? 'node.exe' : 'node')).size / 1048576).toFixed(0) + ' MB');
  }

  // 3) 目录骨架 + 只带「不含个人数据」的两份元数据
  for (const d of ['data', 'out', 'covers']) fs.mkdirSync(path.join(stage, d), { recursive: true });
  for (const f of ['ids.txt', 'songs-meta.json']) {
    const src = path.join(HERE, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, 'data', f));
  }

  // 4) 同一份说明，不再为各平台重复维护 Windows 专版。
  const doc = fs.readFileSync(path.join(HERE, '使用说明.md'), 'utf8');
  const intro = `音游街工具 v${version} · ${opt.srcOnly ? '命令行源码包' : platform + ' 命令行版'}\n\n`
    + (opt.runtime ? '本包内置对应平台的 Node.js。\n' : '本包不含 Node.js；需自行安装 Node.js 20.11 或更新版本。\n')
    + '不含桌面 GUI、证书、私钥或个人数据。\n\n';
  fs.writeFileSync(path.join(stage, '使用说明.md'), intro + doc);
  fs.writeFileSync(path.join(stage, '使用说明.txt'), '\uFEFF' + intro + doc);

  // 5) 打包
  const distDir = createDistDir(opt.out, version);
  const zipPath = path.join(distDir, pkgName + '.zip');
  // 打包器优先级：python3 的 zipfile（中文文件名会正确写 UTF-8 标志位，Windows 资源管理器认得）
  //   → ditto（macOS 自带）→ zip。用 /usr/bin/zip 直接打，中文名在 Windows 上会变乱码。
  let zipped = false;
  try {
    execFileSync(process.env.YYJ_PYTHON || 'python3', ['-c', `
import os, sys, zipfile
root, out, base = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    top = os.path.join(root, base)
    for dirpath, dirnames, filenames in os.walk(top):
        dirnames.sort(); filenames.sort()
        arc_dir = os.path.relpath(dirpath, root).replace(os.sep, '/')
        if not dirnames and not filenames:
            z.writestr(arc_dir + '/', b'')
        for f in filenames:
            full = os.path.join(dirpath, f)
            z.write(full, os.path.relpath(full, root).replace(os.sep, '/'))
`, path.join(stageRoot), zipPath, pkgName], { stdio: 'inherit' });
    zipped = true;
  } catch { /* 没有 python3 就换下一个 */ }
  if (!zipped && fs.existsSync('/usr/bin/ditto')) {
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--noextattr', '--keepParent', path.join(stageRoot, pkgName), zipPath], { stdio: 'inherit' });
    zipped = true;
  }
  if (!zipped) {
    execFileSync('/usr/bin/zip', ['-r', '-q', '-X', zipPath, pkgName], { cwd: stageRoot, stdio: 'inherit' });
  }
  const mb = (fs.statSync(zipPath).size / 1048576).toFixed(1);
  log('');
  log('完成：' + zipPath + '（' + mb + ' MB）');
  if (opt.srcOnly) {
    log('源码包：代码 + 字体 + README + 使用说明；不含运行时 / 证书 / 个人数据。');
    log('目标机器需要 Node ≥ 20.11，或者先跑 node scripts/fetch-runtime.mjs 内置运行时。');
  } else {
    log('解压后运行 ' + (isWin ? 'run.bat' : 'run.command') + (opt.runtime ? '；已内置 Node.js。' : '；需安装 Node.js ≥ 20.11。'));
  }
} finally {
  rmInside(stageRoot, [os.tmpdir()]);
}
