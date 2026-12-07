// 打一个「拷到 Windows 就能双击用」的分发包。
//
//   node scripts/package.mjs                      默认 win32-x64
//   node scripts/package.mjs --plat darwin-arm64  也可以打 Mac 包
//   node scripts/package.mjs --no-runtime         不带运行时（目标机器得自己装 Node）
//   node scripts/package.mjs --out dist           指定输出目录
//
// 包里有：代码 + lib/ + scripts/ + 内嵌 Node 运行时 + 一套现成的 MITM 证书（无需 openssl）
//        + 空 data/ out/ + 使用说明.txt。解压后双击 run.bat（Mac 双击 run.command）即可。
//
// 证书是在打包时现场生成的：目标机器不用生成、不用装 openssl，只要「信任根证书」一次。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureCertFiles, caFingerprint } from '../lib/certgen.mjs';

const HERE = path.dirname(import.meta.dirname);
const argv = process.argv.slice(2);
const opt = { plat: 'win32-x64', out: path.join(HERE, 'dist'), runtime: true, srcOnly: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--plat') opt.plat = argv[++i];
  else if (a.startsWith('--plat=')) opt.plat = a.slice(7);
  else if (a === '--out') opt.out = path.resolve(argv[++i]);
  else if (a === '--no-runtime') opt.runtime = false;
  else if (a === '--src-only') { opt.srcOnly = true; opt.runtime = false; }
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/package.mjs [--plat win32-x64] [--out dist] [--no-runtime] [--src-only]');
    process.exit(0);
  }
}
if (!/^(win32|darwin|linux)-(x64|arm64)$/.test(opt.plat)) {
  console.error('平台名不认识：' + opt.plat);
  process.exit(1);
}

const isWin = opt.plat.startsWith('win32');
const pkgName = opt.srcOnly ? 'yyj-src' : 'yyj-' + opt.plat.replace(/^win32-/, 'win-').replace(/^darwin/, 'mac');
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
function copyDir(from, to, filter) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (filter && !filter(e.name)) continue;
    if (e.isDirectory()) copyDir(a, b, filter);
    else fs.copyFileSync(a, b);
  }
}

try {
  log('打包 ' + pkgName + '（' + opt.plat + '）');
  fs.mkdirSync(stage, { recursive: true });

  // 1) 代码
  const topFiles = ['fetch.mjs', 'chart.mjs', 'poster.mjs', 'report.mjs', 'covers.mjs', 'radar.mjs', 'meta.mjs',
    'README.md', '使用说明.md', 'run.command', 'run.bat', '.gitignore'];
  for (const f of topFiles) {
    const src = path.join(HERE, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, f));
  }
  copyDir(path.join(HERE, 'lib'), path.join(stage, 'lib'));
  copyDir(path.join(HERE, 'scripts'), path.join(stage, 'scripts'));
  // 内嵌字体：不带的话产物会回落系统字体（能跑，但换机器字形就变了）
  if (fs.existsSync(path.join(HERE, 'assets'))) copyDir(path.join(HERE, 'assets'), path.join(stage, 'assets'));

  // 2) 证书（现场生成一套，目标机器不用 openssl）。源码包不带证书：私钥不进压缩包，首次运行会自动生成
  let certFingerprint = '';
  if (opt.srcOnly) {
    log('  源码包：不生成证书（首次运行 fetch.mjs 会自动生成）');
  } else {
    const certDir = path.join(stage, 'certs');
    const r = ensureCertFiles(certDir, { force: true, log: (s) => log(s.trimEnd()) });
    certFingerprint = r.fingerprint;
    log('  根证书指纹 ' + r.fingerprint);
  }

  // 3) 运行时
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

  // 4) 目录骨架 + 只带「不含个人数据」的两份元数据
  for (const d of ['data', 'out', 'covers']) fs.mkdirSync(path.join(stage, d), { recursive: true });
  for (const f of ['ids.txt', 'songs-meta.json']) {
    const src = path.join(HERE, 'data', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, 'data', f));
  }

  // 5) 文档：README.md + 使用说明（.md 原样 + .txt 带 BOM，Windows 记事本直接可读）
  for (const doc of ['README.md', '使用说明.md']) {
    const src = path.join(HERE, doc);
    if (!fs.existsSync(src)) continue;
    const text = fs.readFileSync(src, 'utf8');
    fs.copyFileSync(src, path.join(stage, doc));
    if (doc === '使用说明.md') fs.writeFileSync(path.join(stage, '使用说明.txt'), '\uFEFF' + text, 'utf8');
  }

  // 6) 使用说明（整包用的纯文本；源码包用上面的 使用说明.md）
  const usage = `音游街 游玩 & jubility 透视 —— Windows 使用说明
================================================

【第一次用】三步
1. 双击 run.bat。
2. 窗口里提示「请在微信里打开音游街…」时，在微信里打开「音游街 → 音乐魔方」，
   点开任意一首曲子的详情页。看到「已截到登录态」就不用管了。
   —— 第一次会先问你要不要信任根证书（Windows 会弹一个安全警告，选「是」）。
      这个证书只用来拦截 wahlap.net 的流量，不装它截不到登录态。
3. 等 2~4 分钟。跑完会自动打开 out\\report.html（透视板），
   同一目录下还有 out\\jubility-curve.png 和 out\\pivot\\*.csv。

【以后每次】
直接双击 run.bat 就行（会重新抓一份最新数据，覆盖 data\\records.json）。
只想用现有数据重出图/重出透视板：双击 run.bat 后按提示，或者命令行跑
    run.bat --report-only

【必须注意】
- 抓取那 2~4 分钟不要动小程序：登录 token 只活十几分钟，小程序自己会刷新掉。
- 如果一直等不到登录态，先确认 Shadowrocket / Clash / Tailscale 这类 VPN 已经停掉
  （它们会盖掉系统代理）；还不行就跑 run.bat --doctor 把输出发出来。

【系统改动与还原】
- 根证书：装进当前用户的信任区，撤回用：  runtime\\${opt.plat}\\${isWin ? 'node.exe' : 'node'} fetch.mjs --ca-uninstall
- 系统代理：只在等登录态的那几分钟打开，跑完自动还原；
  万一被强杀（关窗口/断电）导致没还原，跑 run.bat --restore。

【目录说明】
  run.bat            双击入口（抓数据 → 出图 → 出透视板）
  out\\report.html    透视板：游玩数据交叉表、jubility 拆解、目标规划、谱面库、明细
  out\\jubility-curve.png   多面板看板图
  out\\pivot\\*.csv   明细 / 谱面库 / best60 / 交叉表，Excel 直接开
  data\\records.json  抓下来的原始快照
  runtime\\           内置的 Node 运行时（不用另装 Node）
  certs\\             本工具自己的 MITM 证书（私钥就在里面，别外传）

根证书指纹：${certFingerprint || '（源码包未生成，首次运行会自动生成）'}
`;
  // 文件名保持 ASCII（Windows 资源管理器对 zip 里的中文名偶尔会乱码），内容用 BOM 让记事本正确识别
  if (!opt.srcOnly) fs.writeFileSync(path.join(stage, 'README-zh.txt'), '\uFEFF' + usage, 'utf8');

  // 6) 打包
  fs.mkdirSync(opt.out, { recursive: true });
  const zipPath = path.join(opt.out, pkgName + '.zip');
  try { fs.unlinkSync(zipPath); } catch {}
  // 打包器优先级：python3 的 zipfile（中文文件名会正确写 UTF-8 标志位，Windows 资源管理器认得）
  //   → ditto（macOS 自带）→ zip。用 /usr/bin/zip 直接打，中文名在 Windows 上会变乱码。
  const zipPy = path.join(stageRoot, '_zip.py');
  let zipped = false;
  try {
    execFileSync('python3', ['-c', `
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
    log('解压后双击 ' + (isWin ? 'run.bat' : 'run.command') + ' 即可；里面已带运行时和证书。');
  }
} finally {
  rmInside(stageRoot, [os.tmpdir()]);
}
