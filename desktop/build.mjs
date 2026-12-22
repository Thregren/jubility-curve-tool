// 打「单文件」桌面版：把 Node 运行时 + 抓取脚本塞进 Go 可执行文件。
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
  modes: ['standard', 'qr'],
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
  if (a === '--standard-only') opt.modes = ['standard'];
  else if (a === '--plat') opt.plats.push(argValue(i++));
  else if (a.startsWith('--plat=')) opt.plats.push(a.slice(7));
  else if (a === '--out') opt.out = path.resolve(argValue(i++));
  else if (a === '--version') opt.version = argValue(i++);
  else if (a.startsWith('--version=')) opt.version = a.slice(10);
  else if (a === '--help' || a === '-h') {
    console.log('用法：node desktop/build.mjs [--plat darwin-arm64] [--plat win32-x64] [--standard-only] [--out dist] [--version X.Y.Z]（默认读 VERSION）');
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
const appNameFor = (mode) => mode === 'qr' ? `音游街扫码抓取-${versionTag}.app` : `音游街抓取-${versionTag}.app`;
const artifactName = ({ slug }, mode = 'standard') => `yyj${mode === 'qr' ? '-qr' : ''}-${versionTag}-${slug}`;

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
function stagePayload(plat, buildDir, mode = 'standard') {
  const cfg = PLATS[plat];
  const stage = path.join(buildDir, 'payload-' + plat + '-' + mode);
  fs.mkdirSync(stage, { recursive: true });

  for (const f of ['fetch.mjs', 'upload.mjs', ...(mode === 'qr' ? ['qr-capture.mjs'] : [])]) {
    fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));
  }
  fs.writeFileSync(path.join(stage, 'VERSION'), opt.version + '\n');
  copyDir(path.join(ROOT, 'lib'), path.join(stage, 'lib'));
  fs.mkdirSync(path.join(stage, 'data'), { recursive: true });
  for (const f of ['ids.txt', 'songs-meta.json', 'songs-meta.auto.json']) {
    fs.copyFileSync(path.join(ROOT, 'data', f), path.join(stage, 'data', f));
  }
  fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
  const runtime = ensureRuntime(plat);
  fs.copyFileSync(runtime, path.join(stage, 'runtime', cfg.node));
  fs.chmodSync(path.join(stage, 'runtime', cfg.node), 0o755);

  if (mode === 'qr') {
    // 扫码版内置 YYB-Go-Enhanced 原生 sidecar（每平台对应架构）与静态资源；不打包任何已有账号数据库。
    const yybName = cfg.goos === 'windows' ? 'yyb-go.exe' : 'yyb-go';
    const yybBin = path.join(ROOT, 'third_party', 'yyb', 'bin', plat, yybName);
    if (!fs.existsSync(yybBin)) throw new Error('缺少 YYB sidecar：' + yybBin);
    const yybDir = path.join(stage, 'yyb');
    fs.mkdirSync(yybDir, { recursive: true });
    fs.copyFileSync(yybBin, path.join(yybDir, yybName));
    fs.chmodSync(path.join(yybDir, yybName), 0o755);
    const resSrc = path.join(ROOT, 'third_party', 'yyb', 'resource');
    for (const sub of ['static', 'templates', '.web-assets']) {
      const src = path.join(resSrc, sub);
      if (fs.existsSync(src)) copyDir(src, path.join(yybDir, 'resource', sub));
    }
    for (const sub of ['db', 'avatars', 'qr']) fs.mkdirSync(path.join(yybDir, 'resource', sub), { recursive: true });
  }

  let nodeVer = '';
  try {
    const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime', 'manifest.json'), 'utf8'));
    nodeVer = man.plats[plat] && man.plats[plat].ver || '';
  } catch {}
  fs.writeFileSync(path.join(stage, 'payload-manifest.json'), JSON.stringify({
    version: opt.version,
    platform: plat,
    mode,
    node: nodeVer,
    builtAt: BUILD_STAMP,
  }, null, 1));

  // 每个平台一个 zip，绝不能共用 desktop/payload.zip：那会让「先打 Windows、再编译 Mac」
  // 把 node.exe 嵌进 macOS 包里（或反过来）。Go 构建在各自的临时目录里做。
  const zipPath = path.join(buildDir, 'payload-' + plat + '-' + mode + '.zip');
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
function buildBinary(plat, zipPath, buildDir, mode = 'standard') {
  const cfg = PLATS[plat];
  const srcDir = path.join(buildDir, 'go-' + plat + '-' + mode);
  fs.mkdirSync(srcDir, { recursive: true });
  for (const name of fs.readdirSync(DESKTOP)) {
    if ((name.endsWith('.go') && !name.endsWith('_test.go')) || name === 'go.mod') {
      fs.copyFileSync(path.join(DESKTOP, name), path.join(srcDir, name));
    }
  }
  copyDir(path.join(DESKTOP, 'web'), path.join(srcDir, 'web'));
  copyDir(path.join(DESKTOP, 'web-qr'), path.join(srcDir, 'web-qr'));
  if (cfg.goos === 'windows') {
    const syso = path.join(DESKTOP, 'rsrc_windows_amd64.syso');
    if (fs.existsSync(syso)) fs.copyFileSync(syso, path.join(srcDir, 'rsrc_windows_amd64.syso'));
  }
  fs.copyFileSync(zipPath, path.join(srcDir, 'payload.zip'));

  const outBin = path.join(buildDir, 'bin-' + plat + '-' + mode, plat === 'win32-x64' ? 'YYJ.exe' : 'YYJ');
  fs.mkdirSync(path.dirname(outBin), { recursive: true });
  const ldflags = ['-s', '-w', '-X', 'main.buildVersion=' + opt.version, '-X', 'main.buildStamp=' + BUILD_STAMP, '-X', 'main.appMode=' + mode];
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

function qrUsageText(plat) {
  const cfg = PLATS[plat];
  const mac = cfg.goos === 'darwin';
  return `\uFEFF音游街扫码抓取 ${versionTag} · ${cfg.label}
========================================

这是一个自带运行时的单文件程序，目标电脑不需要安装 Node.js、Python、Docker 或其他组件。

【使用流程】
  1. 打开程序，窗口第一屏会显示扫码抓取页面和一个二维码。
  2. 用手机微信扫描二维码，并在手机上确认授权（授权对象是本地内置的 YYB 组件）。
  3. 程序会自动获取你的绑定角色 roleid、换取音游街访问令牌、抓取全部游玩记录并补全详情；窗口实时显示日志和进度。
  4. 完成后自动归档当前玩家的数据包；完成页可上传到谱面查看器。
  5. 本机抓取多个玩家时按 roleid 分目录保存；页面可切换当前玩家，上传只使用选中的角色。

【产物】
  默认归档位置：用户目录/Documents/音游街抓取/归档/
  数据包：yyj-jubeat-<roleid>.json（玩家资料 + 游玩记录 + 内嵌头像）。

【上传到谱面查看器（可选）】
- 在完成页粘贴从 https://ub.thregren.world「我的账号 → 外部工具上传」生成的令牌并保存；
- 只有主动点击上传时才会发送当前选中角色的数据。

【注意】
- 二维码有效期有限，过期会自动刷新；扫码后请等待抓取完成。
- YYB 组件只监听本机 127.0.0.1 随机端口；账号数据保存在用户数据目录。
- 本项目使用非官方协议组件，存在微信风控/授权被吊销的风险；请仅用于本人授权账号并保持低频。
${mac ? '- 本版本使用临时签名，未经 Apple 公证。\n' : '- 本版本未签名，Windows 可能提示未知发布者。\n'}`;
}

function usageText(plat, mode = 'standard') {
  if (mode === 'qr') return qrUsageText(plat);
  const cfg = PLATS[plat];
  const mac = cfg.goos === 'darwin';
  return `\uFEFF音游街抓取 ${versionTag} · ${cfg.label}
========================================

这是一个自带运行时的单文件程序，目标电脑不需要安装 Node.js、Python 或其他东西。

【第一次打开】
${mac ? `1. 解压后双击「${appNameFor('standard')}」。本版本使用临时签名，未经 Apple 公证。` : `1. 解压后双击「${artifactName(cfg)}.exe」。本版本未签名。`}
2. 如果系统拦截，请先核对下载来源和 SHA-256 校验和。来源不明或校验不一致时不要运行。
3. 程序会打开引导窗口，可按界面提示检查状态。

【每一步做什么】
  1. 准备      检查证书、代理、微信和浏览器
  2. 信任证书  第一次用需要装一次根证书（系统会弹授权窗口）
  3. 登录微信  确认微信已登录、VPN 已停止、小程序能打开
  4. 重开小程序 完全关掉「音游街」再重新打开，点开任意曲目详情
  5. 抓取      等 1~3 分钟，界面会实时显示进度
  6. 完成      产物按时间和版本命名，默认保存在用户目录/Documents/音游街抓取/归档/

【产物】
  yyj-jubeat-<roleid>.json   玩家资料、游玩记录和可选头像
  运行日志.txt 和说明.txt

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

function packageMac({ bin, zip, platDir, scratch, minVersion, usage, appName }) {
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
    const platDir = path.join(distDir, cfg.dir);
    fs.mkdirSync(platDir, { recursive: true });
    for (const mode of opt.modes) {
      log(`-- ${mode === 'qr' ? '扫码版' : '标准版'} --`);
      const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-build-'));
      try {
        const { zipPath, runtime } = stagePayload(plat, buildDir, mode);
        const bin = buildBinary(plat, zipPath, buildDir, mode);
        const usage = usageText(plat, mode);
        const usagePath = path.join(platDir, (mode === 'qr' ? '扫码版-' : '标准版-') + '使用说明.txt');
        fs.writeFileSync(usagePath, usage, 'utf8');
        const stem = path.join(platDir, artifactName(cfg, mode));
        const zip = stem + '.zip';
        if (cfg.goos === 'darwin') {
          packageMac({ bin, zip, platDir, scratch: buildDir, minVersion: macOSMinimum(bin, runtime), usage, appName: appNameFor(mode) });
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
  }

  const downloads = opt.plats.flatMap((plat) => {
    const cfg = PLATS[plat];
    return [
      `${cfg.label} 标准版：${cfg.dir}/${artifactName(cfg, 'standard')}.zip`,
      ...(opt.modes.includes('qr') ? [`${cfg.label} 扫码版：${cfg.dir}/${artifactName(cfg, 'qr')}.zip（打开即显示二维码，扫码后自动抓取）`] : []),
    ];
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
