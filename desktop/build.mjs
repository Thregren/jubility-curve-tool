// 打「单文件」桌面版：把 Node 运行时 + 抓取脚本 + 字体塞进 Go 可执行文件。
//
//   node desktop/build.mjs                         打 macOS arm64 + Windows x64
//   node desktop/build.mjs --plat darwin-arm64    只打一个
//   node desktop/build.mjs --plat darwin-x64 --plat win32-x64
//   node desktop/build.mjs --out dist --version 1.0.1
//
// 产物在 dist/<时间戳>/：macOS 是 .app（另附同内容的 zip），Windows 是 .exe + zip。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const DESKTOP = import.meta.dirname;
const ROOT = path.dirname(DESKTOP);
const argv = process.argv.slice(2);
const opt = {
  plats: [],
  out: path.join(ROOT, 'dist'),
  version: '1.0.0',
  stamp: new Date(),
  keepZip: true,
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--plat') opt.plats.push(argv[++i]);
  else if (a.startsWith('--plat=')) opt.plats.push(a.slice(7));
  else if (a === '--out') opt.out = path.resolve(argv[++i]);
  else if (a === '--version') opt.version = argv[++i];
  else if (a === '--help' || a === '-h') {
    console.log('用法：node desktop/build.mjs [--plat darwin-arm64] [--plat win32-x64] [--out dist] [--version 1.0.0]');
    process.exit(0);
  }
}
if (!opt.plats.length) opt.plats = ['darwin-arm64', 'win32-x64'];

const PLATS = {
  'darwin-arm64': { goos: 'darwin', goarch: 'arm64', node: 'node', label: 'macOS · Apple 芯片', zip: 'macOS-arm64' },
  'darwin-x64': { goos: 'darwin', goarch: 'amd64', node: 'node', label: 'macOS · Intel', zip: 'macOS-x64' },
  'win32-x64': { goos: 'windows', goarch: 'amd64', node: 'node.exe', label: 'Windows · x64', zip: 'Windows-x64' },
};
for (const p of opt.plats) {
  if (!PLATS[p]) {
    console.error('不认识的平台：' + p + '（可选：' + Object.keys(PLATS).join(' / ') + '）');
    process.exit(1);
  }
}

const stampText = fmtStamp(opt.stamp);
const distDir = path.join(opt.out, stampText);
const buildDir = path.join(DESKTOP, '.build');
const BUILD_STAMP = opt.stamp.toISOString();

function log(s) { console.log(s); }
function fmtStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
function rm(target) {
  const full = path.resolve(target);
  if (!full.startsWith(path.resolve(DESKTOP)) && !full.startsWith(path.resolve(opt.out))) {
    throw new Error('拒绝删除：' + full);
  }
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
function run(cmd, args, opts = {}) {
  log('  $ ' + [cmd, ...args].join(' '));
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}
function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}
function ensureRuntime(plat) {
  const cfg = PLATS[plat];
  const exe = path.join(ROOT, 'runtime', plat, cfg.node);
  if (fs.existsSync(exe)) return exe;
  log('  缺少运行时 ' + plat + '，先下载…');
  run(process.execPath, [path.join(ROOT, 'scripts', 'fetch-runtime.mjs'), '--plat', plat], { cwd: ROOT });
  if (!fs.existsSync(exe)) throw new Error('运行时下载失败：' + exe);
  return exe;
}

// 1) 把运行时要用的文件铺进 payload 目录，再压成一个 zip 给 Go embed。
function stagePayload(plat) {
  const cfg = PLATS[plat];
  const stage = path.join(buildDir, 'payload-' + plat);
  rm(stage);
  fs.mkdirSync(stage, { recursive: true });

  for (const f of ['fetch.mjs', 'report.mjs']) {
    fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));
  }
  copyDir(path.join(ROOT, 'lib'), path.join(stage, 'lib'));
  copyDir(path.join(ROOT, 'assets'), path.join(stage, 'assets'));
  fs.mkdirSync(path.join(stage, 'data'), { recursive: true });
  for (const f of ['ids.txt', 'songs-meta.json']) {
    fs.copyFileSync(path.join(ROOT, 'data', f), path.join(stage, 'data', f));
  }
  fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
  const runtime = ensureRuntime(plat);
  fs.copyFileSync(runtime, path.join(stage, 'runtime', cfg.node));
  fs.chmodSync(path.join(stage, 'runtime', cfg.node), 0o755);

  let nodeVer = '';
  try {
    const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime', 'manifest.json'), 'utf8'));
    nodeVer = man.plats[plat] && man.plats[plat].ver || '';
  } catch {}
  fs.writeFileSync(path.join(stage, 'payload-manifest.json'), JSON.stringify({
    version: opt.version,
    platform: plat,
    node: nodeVer,
    builtAt: BUILD_STAMP,
  }, null, 1));

  // 每个平台一个 zip，绝不能共用 desktop/payload.zip：那会让「先打 Windows、再编译 Mac」
  // 把 node.exe 嵌进 macOS 包里（或反过来）。Go 构建在独立的 .build/go-<plat>/ 里做。
  const zipPath = path.join(buildDir, 'payload-' + plat + '.zip');
  try { fs.unlinkSync(zipPath); } catch {}
  const py = process.env.YYJ_PYTHON || 'python3';
  execFileSync(py, ['-c', `
import os, sys, zipfile
root, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort(); filenames.sort()
        for name in filenames:
            full = os.path.join(dirpath, name)
            arc = os.path.relpath(full, root).replace(os.sep, '/')
            z.write(full, arc)
`, stage, zipPath], { stdio: 'inherit' });
  const mb = (fs.statSync(zipPath).size / 1048576).toFixed(1);
  log('  payload：' + mb + ' MB');
  return zipPath;
}

// 2) 编译 Go 单文件：源码 + 本平台 payload.zip 复制到独立目录，带 -tags yyjpayload。
function buildBinary(plat, zipPath) {
  const cfg = PLATS[plat];
  const srcDir = path.join(buildDir, 'go-' + plat);
  rm(srcDir);
  fs.mkdirSync(srcDir, { recursive: true });
  for (const name of fs.readdirSync(DESKTOP)) {
    if (name.endsWith('.go') || name === 'go.mod') {
      fs.copyFileSync(path.join(DESKTOP, name), path.join(srcDir, name));
    }
  }
  copyDir(path.join(DESKTOP, 'web'), path.join(srcDir, 'web'));
  if (cfg.goos === 'windows') {
    const syso = path.join(DESKTOP, 'rsrc_windows_amd64.syso');
    if (fs.existsSync(syso)) fs.copyFileSync(syso, path.join(srcDir, 'rsrc_windows_amd64.syso'));
  }
  fs.copyFileSync(zipPath, path.join(srcDir, 'payload.zip'));

  const outBin = path.join(buildDir, 'bin-' + plat, plat === 'win32-x64' ? 'YYJ.exe' : 'YYJ');
  fs.mkdirSync(path.dirname(outBin), { recursive: true });
  const ldflags = ['-s', '-w', '-X', 'main.buildVersion=' + opt.version, '-X', 'main.buildStamp=' + BUILD_STAMP];
  if (cfg.goos === 'windows') ldflags.push('-H=windowsgui');
  run('go', ['build', '-tags', 'yyjpayload', '-trimpath', '-buildvcs=false', '-ldflags', ldflags.join(' '), '-o', outBin, '.'], {
    cwd: srcDir,
    env: {
      ...process.env,
      GOOS: cfg.goos,
      GOARCH: cfg.goarch,
      CGO_ENABLED: '0',
    },
  });
  log('  可执行文件：' + (fs.statSync(outBin).size / 1048576).toFixed(1) + ' MB');
  return outBin;
}

function usageText(plat) {
  const cfg = PLATS[plat];
  const mac = cfg.goos === 'darwin';
  return `\uFEFF音游街抓取 · ${cfg.label}
========================================

这是一个自带运行时的单文件程序，目标电脑不需要安装 Node.js、Python 或其他东西。

【第一次打开】
${mac ? `1. 双击「音游街抓取.app」。如果 macOS 提示「无法验证开发者」：
   右键点 App →「打开」→ 在弹窗里再点「打开」；
   或打开「系统设置 → 隐私与安全性」，点「仍要打开」。
   如果提示「已损坏」或一直打不开，在终端执行：
     xattr -dr com.apple.quarantine "/Applications/音游街抓取.app"
2. 程序会打开一个操作窗口，跟着窗口里的步骤走。` : `1. 双击「音游街抓取.exe」。如果 SmartScreen 提示「Windows 已保护你的电脑」：
   点「更多信息」→「仍要运行」。
2. 程序会打开一个操作窗口，跟着窗口里的步骤走。`}

【每一步做什么】
  1. 准备      检查证书、代理、微信和浏览器
  2. 信任证书  第一次用需要装一次根证书（系统会弹授权窗口）
  3. 登录微信  确认微信已登录、VPN 已停止、小程序能打开
  4. 重开小程序 完全关掉「音游街」再重新打开，点开任意曲目详情
  5. 抓取      等 1~3 分钟，界面会实时显示进度
  6. 完成      产物按时间命名，放在程序旁边的文件夹里

【产物】
  report.html          透视报告（双击打开，断网也能看；含玩家昵称和头像）
  pivot/*.csv          明细 / 谱面库 / best60 / 交叉表
  data/records.json    原始快照
  data/player.json     玩家资料（昵称/roleid/原始响应）
  data/avatar.*        玩家头像

【注意】
- 抓取那几分钟不要动小程序：登录 token 只活十几分钟。
- 抓取需要临时接管系统代理，结束或取消时会自动还原。
- 根证书只用于 wahlap.net，装在当前用户信任区；不再使用时可在完成页撤销。
- 程序不读取聊天记录，也不会上传任何数据。
`;
}

async function main() {
  const py = process.env.YYJ_PYTHON || 'python3';
  try {
    execFileSync(py, ['-c', 'import zipfile'], { stdio: 'ignore' });
  } catch {
    throw new Error('打包需要 Python 3 的 zipfile（用于写 payload.zip）。没有 python3 时设置 YYJ_PYTHON 指向可用的解释器。');
  }
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(buildDir, { recursive: true });
  log('构建 ' + opt.version + ' → ' + distDir);
  const sums = [];

  for (const plat of opt.plats) {
    const cfg = PLATS[plat];
    log('');
    log('=== ' + plat + '（' + cfg.label + '）===');
    const payload = stagePayload(plat);
    const bin = buildBinary(plat, payload);
    const usagePath = path.join(buildDir, 'usage-' + plat + '.txt');
    fs.writeFileSync(usagePath, usageText(plat), 'utf8');
    const platDir = path.join(distDir, cfg.zip);
    fs.mkdirSync(platDir, { recursive: true });

    if (cfg.goos === 'darwin') {
      // 在 /tmp 里组装/签名/压 zip：工作区在 iCloud/FileProvider 下，
      // 系统会不断给 .app 加 FinderInfo，codesign --strict 会因此失败。
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-app-'));
      const app = path.join(work, '音游街抓取.app');
      const macos = path.join(app, 'Contents', 'MacOS');
      const res = path.join(app, 'Contents', 'Resources');
      fs.mkdirSync(macos, { recursive: true });
      fs.mkdirSync(res, { recursive: true });
      fs.copyFileSync(bin, path.join(macos, 'YYJ'));
      fs.chmodSync(path.join(macos, 'YYJ'), 0o755);
      fs.copyFileSync(path.join(DESKTOP, 'assets', 'AppIcon.icns'), path.join(res, 'AppIcon.icns'));
      fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>音游街抓取</string>
  <key>CFBundleName</key><string>音游街抓取</string>
  <key>CFBundleExecutable</key><string>YYJ</string>
  <key>CFBundleIdentifier</key><string>world.thregren.yyj-curve</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${opt.version}</string>
  <key>CFBundleVersion</key><string>${opt.version}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSRequiresAquaSystemAppearance</key><false/>
  <key>NSHumanReadableCopyright</key><string>数据只在本机处理</string>
</dict>
</plist>
`);
      fs.writeFileSync(path.join(app, 'Contents', 'PkgInfo'), 'APPL????');
      fs.writeFileSync(path.join(app, 'Contents', 'Resources', '使用说明.txt'), usageText(plat), 'utf8');
      // iCloud/FileProvider 目录会给 .app 加 FinderInfo，codesign --strict 会判成
      // "resource fork, Finder information, or similar detritus not allowed"。
      // 签名前和打包前各清一次；ditto 再用 --noextattr，保证 zip 里是干净的。
      try { execFileSync('/usr/bin/xattr', ['-cr', app], { stdio: 'ignore' }); } catch {}
      try {
        run('codesign', ['--force', '--deep', '--sign', '-', app]);
      } catch {
        log('  !! 临时签名失败（不影响本机运行；分发到别的 Mac 时可能被 Gatekeeper 拦）');
      }
      try { execFileSync('/usr/bin/xattr', ['-cr', app], { stdio: 'ignore' }); } catch {}
      const zip = path.join(platDir, '音游街抓取-' + cfg.zip + '.zip');
      try { fs.unlinkSync(zip); } catch {}
      run('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--keepParent', app, zip]);
      const finalApp = path.join(platDir, '音游街抓取.app');
      rm(finalApp);
      run('ditto', ['--norsrc', '--noextattr', app, finalApp]);
      log('  打包：' + path.basename(zip) + '（' + (fs.statSync(zip).size / 1048576).toFixed(1) + ' MB）');
      sums.push([path.relative(distDir, zip), sha256(zip)]);
      fs.rmSync(work, { recursive: true, force: true });
    } else {
      const exe = path.join(platDir, '音游街抓取-' + cfg.zip + '.exe');
      fs.copyFileSync(bin, exe);
      sums.push([path.relative(distDir, exe), sha256(exe)]);
      const zip = path.join(platDir, '音游街抓取-' + cfg.zip + '.zip');
      try { fs.unlinkSync(zip); } catch {}
      const py = process.env.YYJ_PYTHON || 'python3';
      execFileSync(py, ['-c', `
import sys, zipfile
out, exe, doc = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    z.write(exe, '音游街抓取.exe')
    z.write(doc, '使用说明.txt')
`, zip, exe, usagePath], { stdio: 'inherit' });
      log('  打包：' + path.basename(zip) + '（' + (fs.statSync(zip).size / 1048576).toFixed(1) + ' MB）');
      sums.push([path.relative(distDir, zip), sha256(zip)]);
    }
    log('  完成：' + cfg.label);
  }

  // 通用的文字说明 + 校验和
  fs.writeFileSync(path.join(distDir, '使用说明.txt'), usageText(opt.plats[0]), 'utf8');
  fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'),
    sums.map(([name, hash]) => hash + '  ' + name).join('\n') + '\n', 'utf8');

  log('');
  log('全部完成：' + distDir);
  for (const [name] of sums) log('  ' + name);
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
