// 打「单文件」桌面版：把 Node 运行时 + 抓取脚本 + 字体塞进 Go 可执行文件。
//
//   node desktop/build.mjs                         打 macOS arm64 + Windows x64
//   node desktop/build.mjs --plat darwin-arm64    只打一个
//   node desktop/build.mjs --plat darwin-x64 --plat win32-x64
//   node desktop/build.mjs --out dist --version 1.0.1
//
// 产物在 dist/<时间戳>-v<版本>/：macOS 是 .app + zip，Windows 是 .exe + zip。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createDistDir, readVersion, validateVersion } from '../scripts/build-version.mjs';

const DESKTOP = import.meta.dirname;
const ROOT = path.dirname(DESKTOP);
const argv = process.argv.slice(2);
const opt = {
  plats: [],
  out: path.join(ROOT, 'dist'),
  version: undefined,
  stamp: new Date(),
};
function argValue(i) {
  const value = argv[i + 1];
  if (!value || value.startsWith('-')) throw new Error(`${argv[i]} 缺少参数`);
  return value;
}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--plat') opt.plats.push(argValue(i++));
  else if (a.startsWith('--plat=')) opt.plats.push(a.slice(7));
  else if (a === '--out') opt.out = path.resolve(argValue(i++));
  else if (a === '--version') opt.version = argValue(i++);
  else if (a.startsWith('--version=')) opt.version = a.slice(10);
  else if (a === '--help' || a === '-h') {
    console.log('用法：node desktop/build.mjs [--plat darwin-arm64] [--plat win32-x64] [--out dist] [--version X.Y.Z]（默认读 VERSION）');
    process.exit(0);
  } else throw new Error('不认识的参数：' + a);
}
opt.version = opt.version === undefined ? readVersion(ROOT) : validateVersion(opt.version);
opt.plats = opt.plats.length ? [...new Set(opt.plats)] : ['darwin-arm64', 'win32-x64'];

const PLATS = {
  'darwin-arm64': { goos: 'darwin', goarch: 'arm64', node: 'node', label: 'macOS · Apple 芯片', dir: 'macOS-arm64', slug: 'macos-arm64' },
  'darwin-x64': { goos: 'darwin', goarch: 'amd64', node: 'node', label: 'macOS · Intel', dir: 'macOS-x64', slug: 'macos-x64' },
  'win32-x64': { goos: 'windows', goarch: 'amd64', node: 'node.exe', label: 'Windows · x64', dir: 'Windows-x64', slug: 'windows-x64' },
};
for (const p of opt.plats) {
  if (!Object.hasOwn(PLATS, p)) {
    console.error('不认识的平台：' + p + '（可选：' + Object.keys(PLATS).join(' / ') + '）');
    process.exit(1);
  }
}

const BUILD_STAMP = opt.stamp.toISOString();
const PYTHON = process.env.YYJ_PYTHON || 'python3';
const versionTag = `v${opt.version}`;
const appName = `音游街抓取-${versionTag}.app`;
const artifactName = ({ slug }) => `yyj-${versionTag}-${slug}`;

function log(s) { console.log(s); }
function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: (p) => path.basename(p) !== '.DS_Store' });
}
function run(cmd, args, opts = {}) {
  log('  $ ' + [cmd, ...args].join(' '));
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}
async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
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
function stagePayload(plat, buildDir) {
  const cfg = PLATS[plat];
  const stage = path.join(buildDir, 'payload-' + plat);
  fs.mkdirSync(stage, { recursive: true });

  for (const f of ['fetch.mjs', 'upload.mjs', 'report.mjs', 'chart.mjs', 'poster.mjs']) {
    fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));
  }
  fs.writeFileSync(path.join(stage, 'VERSION'), opt.version + '\n');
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
  // 把 node.exe 嵌进 macOS 包里（或反过来）。Go 构建在各自的临时目录里做。
  const zipPath = path.join(buildDir, 'payload-' + plat + '.zip');
  execFileSync(PYTHON, ['-c', `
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
  return { zipPath, runtime };
}

// 2) 编译 Go 单文件：源码 + 本平台 payload.zip 复制到独立目录，带 -tags yyjpayload。
function buildBinary(plat, zipPath, buildDir) {
  const cfg = PLATS[plat];
  const srcDir = path.join(buildDir, 'go-' + plat);
  fs.mkdirSync(srcDir, { recursive: true });
  for (const name of fs.readdirSync(DESKTOP)) {
    if ((name.endsWith('.go') && !name.endsWith('_test.go')) || name === 'go.mod') {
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
  return `\uFEFF音游街抓取 ${versionTag} · ${cfg.label}
========================================

这是一个自带运行时的单文件程序，目标电脑不需要安装 Node.js、Python 或其他东西。

【第一次打开】
${mac ? `1. 解压后双击「${appName}」。本版本使用临时签名，未经 Apple 公证。` : `1. 解压后双击「${artifactName(cfg)}.exe」。本版本未签名。`}
2. 如果系统拦截，请先核对下载来源和 SHA-256 校验和。来源不明或校验不一致时不要运行。
3. 程序会打开引导窗口，可按界面提示检查状态。

【每一步做什么】
  1. 准备      检查证书、代理、微信和浏览器
  2. 信任证书  第一次用需要装一次根证书（系统会弹授权窗口）
  3. 登录微信  确认微信已登录、VPN 已停止、小程序能打开
  4. 重开小程序 完全关掉「音游街」再重新打开，点开任意曲目详情
  5. 抓取      等 1~3 分钟，界面会实时显示进度
  6. 完成      产物按时间和版本命名，放在程序旁边的文件夹里

【产物】
  report.html          透视报告（双击打开，断网也能看；含玩家昵称和头像）
  pivot/*.csv          明细 / 谱面库 / best60 / 交叉表
  data/records.json    原始快照
  data/player.json     玩家资料（昵称/roleid/原始响应）
  data/avatar.*        玩家头像

【上传到谱面查看器（可选）】
- 抓取完成后，完成页会显示「上传到谱面查看器」。
- 先在浏览器登录 https://ub.thregren.world，打开「我的账号 → 外部工具上传 → 生成令牌」。
- 把令牌粘贴到完成页保存，再点「上传到谱面查看器」；令牌存入系统凭据库，不写入导出文件。
- 只有主动点击上传时，才会把 records.json、player.json 和头像发到 ub.thregren.world。

【注意】
- 抓取那几分钟不要动小程序：登录 token 只活十几分钟。
- 抓取需要临时接管系统代理，结束或取消时会自动还原。
- 根证书只用于 wahlap.net，装在当前用户信任区；不再使用时可在完成页撤销。
- 程序不读取聊天记录；除了你主动触发的上传，不会发送游戏数据。
`;
}

function macOSMinimum(...binaries) {
  const versions = binaries.map((binary) => {
    const out = execFileSync('/usr/bin/vtool', ['-show-build', binary], { encoding: 'utf8' });
    const min = out.match(/^\s*(?:minos|version)\s+(\d+\.\d+(?:\.\d+)?)$/m)?.[1];
    if (!min) throw new Error('无法读取 macOS 最低系统版本：' + binary);
    return min;
  });
  return versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
}

function packageMac({ bin, zip, platDir, scratch, minVersion, usage }) {
  // 在系统临时目录里签名，避免 FileProvider 给 .app 加 FinderInfo。
  const app = path.join(scratch, appName);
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
  <key>LSMinimumSystemVersion</key><string>${minVersion}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSRequiresAquaSystemAppearance</key><false/>
  <key>NSHumanReadableCopyright</key><string>数据只在本机处理</string>
</dict>
</plist>
`);
  fs.writeFileSync(path.join(app, 'Contents', 'PkgInfo'), 'APPL????');
  fs.writeFileSync(path.join(res, '使用说明.txt'), usage, 'utf8');
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  run('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--keepParent', app, zip]);
  run('ditto', ['--norsrc', '--noextattr', app, path.join(platDir, appName)]);
}

function packageWindows(zip, exe, usagePath) {
  execFileSync(PYTHON, ['-c', `
import os, sys, zipfile
out, exe, doc = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    z.write(exe, os.path.basename(exe))
    z.write(doc, '使用说明.txt')
`, zip, exe, usagePath], { stdio: 'inherit' });
}

async function main() {
  try {
    execFileSync(PYTHON, ['-c', 'import zipfile'], { stdio: 'ignore' });
  } catch {
    throw new Error('打包需要 Python 3 的 zipfile；可用 YYJ_PYTHON 指定解释器。');
  }
  if (opt.plats.some((plat) => PLATS[plat].goos === 'darwin') && process.platform !== 'darwin') {
    throw new Error('macOS 包需要在 macOS 上构建，以完成系统兼容性检查与签名。');
  }
  const distDir = createDistDir(opt.out, opt.version, opt.stamp);
  log('构建 ' + versionTag + ' → ' + distDir);
  const sums = [];
  for (const plat of opt.plats) {
    const cfg = PLATS[plat];
    log(`\n=== ${plat}（${cfg.label}）===`);
    const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-build-'));
    try {
      const { zipPath, runtime } = stagePayload(plat, buildDir);
      const bin = buildBinary(plat, zipPath, buildDir);
      const platDir = path.join(distDir, cfg.dir);
      fs.mkdirSync(platDir);
      const usage = usageText(plat);
      const usagePath = path.join(platDir, '使用说明.txt');
      fs.writeFileSync(usagePath, usage, 'utf8');
      const stem = path.join(platDir, artifactName(cfg));
      const zip = stem + '.zip';
      if (cfg.goos === 'darwin') {
        packageMac({ bin, zip, platDir, scratch: buildDir, minVersion: macOSMinimum(bin, runtime), usage });
      } else {
        const exe = stem + '.exe';
        fs.copyFileSync(bin, exe);
        packageWindows(zip, exe, usagePath);
        sums.push([path.relative(distDir, exe), await sha256(exe)]);
      }
      sums.push([path.relative(distDir, zip), await sha256(zip)]);
      log(`  完成：${path.basename(zip)}（${(fs.statSync(zip).size / 1048576).toFixed(1)} MB）`);
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  }

  const downloads = opt.plats.map((plat) => {
    const cfg = PLATS[plat];
    return `${cfg.label}：${cfg.dir}/${artifactName(cfg)}.zip（详细说明在该平台目录）`;
  });
  fs.writeFileSync(path.join(distDir, '使用说明.txt'), `\uFEFF音游街抓取 ${versionTag}\n\n${downloads.join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'),
    sums.map(([name, hash]) => hash + '  ' + name.split(path.sep).join('/')).join('\n') + '\n', 'utf8');

  log('');
  log('全部完成：' + distDir);
  for (const [name] of sums) log('  ' + name);
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
