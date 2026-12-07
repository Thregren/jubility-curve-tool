// 音游街 best60 jubility 数据抓取器
// 流程：截 token → 逐月抓游玩记录 → 逐条抓详情拿 rating → 归类 → 写 data/records.json
// 用法：node fetch.mjs            正常抓取（需要你在微信里点开一次曲目详情）
//       node fetch.mjs --token xxx 用现成 token
//       node fetch.mjs --restore   还原上次没还原完的系统代理后退出
//       node fetch.mjs --ca-only   只做根证书自检
//
// 平台差异全在 lib/ 里：系统代理走 lib/sysproxy.mjs（macOS=networksetup，Windows=注册表 PAC），
// 根证书走 lib/cacert.mjs（macOS=security，Windows=certutil）。本文件只管抓取逻辑。
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { MitmProxy } from './lib/proxy.mjs';
import { createSysProxy, restoreFromBackup, describePlatform, platform } from './lib/sysproxy.mjs';
import { createRootCA } from './lib/cacert.mjs';
import { ensureCertFiles, certsPresent } from './lib/certgen.mjs';
import { findBrowser, hasQuickLook } from './lib/browser.mjs';
import { emit } from './lib/progress.mjs';
import { extractProfile } from './lib/player.mjs';

// 版本闸门：脚本用到 import.meta.dirname（Node 20.11 起才有），太旧的版本给句人话
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 11)) {
  console.error('需要 Node.js 20.11 或更新版本（现在跑的是 ' + process.versions.node + '）。');
  console.error('装好后重试，或者直接双击 run.command 让它自己挑一个。');
  process.exit(1);
}

const HOST = 'wamusic.wahlap.net';
const API_PATH = '/api/info/mp';
let ROLEID = '';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf2541f38) XWEB/25799';
const REF = 'https://servicewechat.com/wx133c9dfee00bbfec/60/page-frame.html';
let PAC_PORT = 45931;
const MITM_PORT = 8899;
// 上游代理（clash 之类）。原版写死 127.0.0.1:7897；这里默认自动探测，
// 找不到就 null（其余流量直连），显式 --upstream none 也是直连。
let UPSTREAM = null;
// GUI 宿主会把证书放到固定的用户数据目录（YYJ_CERT_DIR），这样升级程序版本、
// 重新解包 payload 都不会让已经装进信任区的根证书失效。
const CERT_DIR = process.env.YYJ_CERT_DIR || path.join(import.meta.dirname, 'certs');
const CA_FILE = path.join(CERT_DIR, 'ca.crt');
const PROBE_CERT = path.join(CERT_DIR, HOST + '.crt');
const BOUND = new Date('2026-06-30T00:00:00+08:00').getTime() / 1000;
const TYPE = 2;
const HERE = import.meta.dirname;
// 运行期数据放稳定目录（GUI 会注入 YYJ_STATE_DIR），这样升级程序、换 payload 目录时
// 代理快照和上次抓取快照都还在，--restore 不会因为找不到快照把系统代理留在半路。
const STATE_DIR = process.env.YYJ_STATE_DIR || path.join(HERE, 'data');
const SONGS = path.join(HERE, 'data', 'songs-meta.json');
const META = path.join(STATE_DIR, 'fetch-meta.json');
const RECORDS = path.join(STATE_DIR, 'records.json');
const PLAYER = path.join(STATE_DIR, 'player.json');
const PROXY_BACKUP = path.join(STATE_DIR, '.sysproxy-backup.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 命令行参数 ----
function parseArgs(argv) {
  const o = {
    token: '', caOnly: false, restore: false, help: false,
    noCa: false, caUninstall: false, proxyMode: '', upstream: undefined,
    mitmPort: 0, pacPort: 0, services: [], allServices: false, waitSeconds: 0, doctor: false,
    statusJson: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const key = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => {
      if (inline !== null) return inline;
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(key + ' 需要跟一个值');
      return v;
    };
    switch (key) {
      case '--token': o.token = val(); break;
      case '--restore': o.restore = true; break;
      case '--doctor': o.doctor = true; break;
      case '--status-json': o.statusJson = true; break;
      case '--ca-only': o.caOnly = true; break;
      case '--ca-uninstall': o.caUninstall = true; break;
      case '--no-ca': o.noCa = true; break;
      case '--fetch-only': break; // 启动器用的，抓取脚本这边不用管
      case '--all-services': o.allServices = true; break;
      case '--proxy': o.proxyMode = val(); break;
      case '--service': o.services.push(val()); break;
      case '--wait': o.waitSeconds = Number(val()) || 0; break;
      case '--mitm-port': o.mitmPort = Number(val()) || 0; break;
      case '--pac-port': o.pacPort = Number(val()) || 0; break;
      case '--upstream': { const v = val(); o.upstream = v === 'none' ? null : v; break; }
      case '--help': case '-h': o.help = true; break;
      default:
        if (a.startsWith('--')) throw new Error('不认识的参数：' + a + '（--help 看用法）');
    }
  }
  return o;
}

function printHelp() {
  console.log([
    '用法：node fetch.mjs [选项]',
    '',
    '  --token <t>       直接用现成 token 抓，跳过截包',
    '  --restore         按快照还原上次没还原完的系统代理后退出',
    '  --doctor          体检：把 node/证书/代理/上游/浏览器/数据 各环节状态打出来',
    '  --status-json     输出一行 @@YYJ@@ 前缀的 JSON 状态（GUI 用）',
    '  --ca-only         只检查（缺了会装）根证书，不抓数据',
    '  --ca-uninstall    撤销本工具装的根证书',
    '  --no-ca           跳过根证书检查（你自己保证微信信任这张 CA）',
    '  --proxy <mode>    pac（默认，只把 wahlap.net 导进本机代理）或 http（整段网页代理）',
    '  --service <name>  只改这个网络服务（macOS，可重复；默认改主用服务）',
    '  --all-services    改所有启用的网络服务（macOS）',
    '  --upstream <hp>   上游代理 host:port（默认自动探测本机 clash 端口；none=直连）',
    '  --wait <s>        等 token 的秒数（默认 300）',
    '  --mitm-port <n>   本机 MITM 端口（默认 8899）',
    '  --pac-port <n>    本机 PAC 端口（默认 45931）',
  ].join('\n'));
}

// ---- 上游代理探测 ----
// 原版写死 127.0.0.1:7897（clash verge）。macOS 上端口常是 7890/7897，也可能压根没开，
// 所以探一下：探不到就走直连，免得「其余流量交给一个不存在的代理」把网搞断。
const UPSTREAM_PORTS = [7897, 7890, 1087, 6152, 8118, 8888];

function probePort(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
    s.setTimeout(400);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function detectUpstream() {
  for (const port of UPSTREAM_PORTS) {
    if (await probePort(port)) return '127.0.0.1:' + port;
  }
  return null;
}

// ---- 根证书自检 ----
// 微信小程序会校验证书链：certs/ca.crt 没进信任区时，握手被静默丢弃，
// 表现就是一直等 token 却一条连接都收不到。换台机器最容易撞上，所以开跑前先查。
// 装哪个信任区由平台后端决定（macOS 用户域优先，不一定要管理员）。
function makeCA() {
  // 没有证书就现生成（纯 Node，不需要 openssl —— 换台 Windows 也能直接双击跑）
  if (!certsPresent(CERT_DIR)) {
    console.log('  没有可用证书，先现生成一套 MITM 证书（纯 Node，不需要 openssl）');
    ensureCertFiles(CERT_DIR, { force: false, log: (s) => console.log(s) });
  }
  if (!fs.existsSync(CA_FILE)) throw new Error('找不到证书文件 ' + CA_FILE);
  return createRootCA({ caFile: CA_FILE, probeCert: PROBE_CERT, log: (s) => console.log(s) });
}

function ensureRootCA(skip) {
  if (skip) {
    console.log('  已按 --no-ca 跳过根证书检查');
    return;
  }
  const ca = makeCA();
  if (ca.isInstalled()) {
    console.log('  根证书已在信任区（' + ca.describe() + '）');
    return;
  }
  const r = ca.ensure();
  if (r.status !== 'already') {
    console.log('  根证书已装好（' + ca.describe() + '），以后不会再问。');
    console.log('  不想留着可以撤：node fetch.mjs --ca-uninstall');
  }
}

let session = null;
let proxy = null;
let sysproxy = null;
let restoredOnce = false;
let activeOpts = { proxyMode: '', mitmPort: 0, pacPort: 0, services: [], allServices: false };

// 接管系统代理（幂等）：PAC 服务 + 系统代理开关都由平台后端负责
async function takeOverSystemProxy() {
  if (!sysproxy) {
    sysproxy = createSysProxy({
      mode: activeOpts.proxyMode || 'pac',
      mitmPort: activeOpts.mitmPort || MITM_PORT,
      pacPort: activeOpts.pacPort || PAC_PORT,
      upstream: UPSTREAM,
      services: activeOpts.services || [],
      allServices: !!activeOpts.allServices,
      backupFile: PROXY_BACKUP,
    });
  }
  if (sysproxy.applied) return;
  await sysproxy.capture();
  if (sysproxy.targets.length) console.log('  改动的网络服务：' + sysproxy.targets.join('、'));
  emit('proxy', { phase: 'on', mode: activeOpts.proxyMode || 'pac', targets: sysproxy.targets || [] });
}

// 只用还原一次，避免截到 token 后已还原、最后又写回残留值
function releaseSystemProxy(quiet) {
  if (!sysproxy || restoredOnce) return;
  restoredOnce = true;
  const cur = sysproxy;
  sysproxy = null;
  try {
    cur.release();
    if (!quiet) console.log('  已还原系统代理设置');
    emit('proxy', { phase: 'off' });
  } catch (e) {
    console.error('  !! ' + e.message);
    console.error('  !! 之后可以跑：node fetch.mjs --restore');
  }
}

function cleanup() {
  try { if (proxy) proxy.stop(); } catch {}
  try { releaseSystemProxy(true); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
process.on('SIGHUP', () => { cleanup(); process.exit(129); });

// GUI 宿主被任务管理器强杀 / 崩溃时，父进程持有的 stdin 写端会关闭。
// 这里收到 EOF 就赶紧还原系统代理再退出，避免 node 成了孤儿还占着 PAC。
if (process.env.YYJ_PARENT_WATCH === '1') {
  try {
    process.stdin.resume();
    let leaving = false;
    const bye = () => {
      if (leaving) return;
      leaving = true;
      cleanup();
      process.exit(0);
    };
    process.stdin.on('end', bye);
    process.stdin.on('close', bye);
    process.stdin.on('error', bye);
  } catch { /* 没有 stdin 就算了 */ }
}

// 微信在不在跑：macOS 上先提一句，省得人对着空窗口干等
function wechatHint() {
  if (platform === 'win32') return;
  try {
    execFileSync('pgrep', ['-x', 'WeChat'], { stdio: 'ignore' });
  } catch {
    console.log('  (没检测到微信进程，确认一下微信开着没有)');
  }
}

// 等不到 token 的排查清单：第一次超时就打出来，省得人干等 25 分钟
function tokenHelp() {
  console.log('');
  console.log('  没等到 token，按顺序排查：');
  console.log('   1) 小程序要在「微信」里打开（不是浏览器），点开任意曲目详情那一下才会发登录请求');
  console.log('   2) 换手动代理模式再试：./run.command --proxy http');
  console.log('   3) 开着 Shadowrocket / Tailscale / Clash 这类 VPN 时，主用服务可能不是 Wi-Fi：./run.command --all-services');
  console.log('   4) 根证书没被信任会表现为「连上了但握手就断」：./run.command --ca-only');
  console.log('   5) 还是不行就跑 ./run.command --doctor，把输出贴出来看');
  console.log('');
}

// 体检：把每个环节的状态一次打全（排查用，不改任何设置）
async function doctor(opts) {
  console.log('  ---- 体检 ----');
  console.log('  Node.js：' + process.versions.node);
  try {
    const rm = JSON.parse(fs.readFileSync(path.join(HERE, 'runtime', 'manifest.json'), 'utf8'));
    const plats = Object.keys(rm.plats || {});
    console.log('  内嵌运行时：' + (plats.length ? plats.map((k) => k + '（' + (rm.plats[k].ver || '?') + '）').join('、') : 'runtime/ 是空的'));
  } catch {
    console.log('  内嵌运行时：没有（会退回系统 Node；有网可跑 node scripts/fetch-runtime.mjs）');
  }
  console.log('  平台：' + describePlatform());
  try {
    const ca = makeCA();
    const st = ca.state ? ca.state() : {};
    console.log('  根证书：' + (ca.isInstalled() ? '已装且受信任' : '没装 / 没被信任') + ' — ' + ca.describe());
    if (st.userKeychain) {
      console.log('    login.keychain：' + (st.inUserKeychain ? '有这张证书' : '没有') +
        '；System.keychain：' + (st.inSystemKeychain ? '有' : '没有'));
    }
  } catch (e) {
    console.log('  根证书：检查失败（' + e.message + '）');
  }
  try {
    const sp = createSysProxy({
      mode: opts.proxyMode || 'pac', mitmPort: opts.mitmPort || MITM_PORT, pacPort: opts.pacPort || PAC_PORT,
      upstream: null, services: opts.services, allServices: !!opts.allServices, backupFile: PROXY_BACKUP, log: () => {},
    });
    console.log('  系统代理：' + (sp.statusText ? sp.statusText() : '（无）'));
  } catch (e) {
    console.log('  系统代理：检查失败（' + e.message + '）');
  }
  const stale = fs.existsSync(PROXY_BACKUP);
  console.log('  代理快照：' + (stale ? '有残留（跑 --restore 还原）' : '干净'));
  const up = opts.upstream === undefined ? await detectUpstream() : opts.upstream;
  console.log('  上游代理：' + (up || '直连（没探到本机代理）'));
  const mp = opts.mitmPort || MITM_PORT;
  const pp = opts.pacPort || PAC_PORT;
  console.log('  MITM/PAC 端口：' + mp + (await probePort(mp) ? ' 已被占用' : ' 空闲') +
    '，' + pp + (await probePort(pp) ? ' 已被占用' : ' 空闲'));
  const browser = findBrowser();
  console.log('  出图渲染器：' + (browser || (hasQuickLook() ? 'Quick Look（系统自带）' : '没有可用渲染器（先装 Chrome）')));
  console.log('  微信进程：' + wechatRunning());
  try {
    const m = JSON.parse(fs.readFileSync(META, 'utf8'));
    console.log('  数据快照：' + m.records + ' 条 / ' + m.charts + ' 谱面 / ' + m.days + ' 个游玩日（' + m.first + ' ~ ' + m.last + '）');
  } catch {
    console.log('  数据快照：还没有 data/fetch-meta.json');
  }
}

// 微信在不在跑（Windows 上新版客户端叫 Weixin.exe，旧版叫 WeChat.exe）
function wechatRunning() {
  try {
    if (platform === 'darwin') {
      execFileSync('pgrep', ['-x', 'WeChat'], { stdio: 'ignore' });
      return true;
    }
    if (platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq WeChat.exe', '/NH'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
      if (/WeChat\.exe/i.test(out)) return true;
      const out2 = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Weixin.exe', '/NH'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
      return /Weixin\.exe/i.test(out2);
    }
  } catch {}
  return false;
}

// GUI 的环境检查：只读，不接管代理、不改信任区。
// 没有证书时**不生成**（生成是安装那一步的事），只汇报现状。
async function statusJson() {
  const out = {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    platformText: describePlatform(),
    certDir: CERT_DIR,
    cert: { present: false, installed: false, desc: '还没有生成证书' },
    proxy: { text: '', staleBackup: fs.existsSync(PROXY_BACKUP) },
    ports: { mitmBusy: false, pacBusy: false, mitm: MITM_PORT, pac: PAC_PORT },
    browser: '',
    quickLook: hasQuickLook(),
    wechat: wechatRunning(),
    data: null,
  };
  try {
    out.cert.present = certsPresent(CERT_DIR);
    if (out.cert.present) {
      const ca = makeCA();
      out.cert.installed = ca.isInstalled();
      out.cert.desc = ca.describe();
    }
  } catch (e) {
    out.cert.error = e.message;
  }
  try {
    const sp = createSysProxy({
      mode: 'pac', mitmPort: MITM_PORT, pacPort: PAC_PORT, upstream: null,
      services: [], allServices: false, backupFile: PROXY_BACKUP, log: () => {},
    });
    out.proxy.text = sp.statusText ? sp.statusText() : '';
  } catch (e) {
    out.proxy.error = e.message;
  }
  const ov = proxyOverride();
  out.proxy.foreign = ov.active;
  out.proxy.foreignText = ov.text;
  out.proxy.foreignKind = ov.kind;
  out.ports.mitmBusy = await probePort(MITM_PORT);
  out.ports.pacBusy = await probePort(PAC_PORT);
  const browser = findBrowser();
  out.browser = browser || '';
  try {
    const m = JSON.parse(fs.readFileSync(META, 'utf8'));
    out.data = {
      records: m.records, charts: m.charts, days: m.days, first: m.first, last: m.last,
      fetchedAt: m.fetchedAt || '', detailFailed: m.detailFailed ?? null,
    };
  } catch {}
  fs.writeSync(1, '@@YYJ@@' + JSON.stringify({ type: 'status', status: out }) + '\n');
}

// 系统代理是否被 VPN / 第三方代理接管。
//
// 这是这套工具最容易踩的坑：VPN（Shadowrocket / Tailscale / Clash 的 Network Extension）
// 会在系统层下发自己的代理，networksetup 改 Wi-Fi 的 PAC 完全不生效，表现就是
// 「一条连接都收不到」。networksetup 只能看到单个网络服务，scutil --proxy 才是生效值。
function proxyOverride() {
  const ours = `http://127.0.0.1:${PAC_PORT}/commands/pac`;
  if (platform === 'darwin') {
    let out = '';
    try {
      out = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return { active: false, text: '', kind: '' };
    }
    const kv = {};
    for (const line of String(out).split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9]+)\s*:\s*(.*)$/);
      if (m) kv[m[1]] = m[2].trim();
    }
    const pacOn = kv.ProxyAutoConfigEnable === '1';
    const pacUrl = kv.ProxyAutoConfigURLString || '';
    const httpOn = kv.HTTPEnable === '1';
    const httpsOn = kv.HTTPSEnable === '1';
    const socksOn = kv.SOCKSEnable === '1';
    const http = httpOn ? `${kv.HTTPProxy || '?'}:${kv.HTTPPort || '?'}` : '';
    const https = httpsOn ? `${kv.HTTPSProxy || '?'}:${kv.HTTPSPort || '?'}` : '';
    const socks = socksOn ? `${kv.SOCKSProxy || '?'}:${kv.SOCKSPort || '?'}` : '';
    // PAC 开着时它优先：只要指向的是我们的 PAC，就不算被接管。
    if (pacOn && pacUrl) {
      if (pacUrl === ours) return { active: false, text: '本工具 PAC', kind: 'ours' };
      return { active: true, text: 'PAC：' + pacUrl, kind: 'pac' };
    }
    if (httpOn || httpsOn || socksOn) {
      const detail = [http && 'HTTP ' + http, https && 'HTTPS ' + https, socks && 'SOCKS ' + socks].filter(Boolean).join(' · ');
      const localOurs = httpOn && kv.HTTPProxy === '127.0.0.1' && Number(kv.HTTPPort) === MITM_PORT;
      if (localOurs && !socksOn && !httpsOn) return { active: false, text: '本工具代理', kind: 'ours' };
      return { active: true, text: detail, kind: 'http' };
    }
    return { active: false, text: '没有第三方代理', kind: '' };
  }
  if (platform === 'win32') {
    const REG = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
    const q = (name) => {
      try {
        const t = execFileSync('reg', ['query', REG, '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        const m = t.match(new RegExp(name + '\\s+REG_\\w+\\s+(.*)'));
        return m ? m[1].trim() : '';
      } catch { return ''; }
    };
    const enabled = /^0x1$/i.test(q('ProxyEnable')) || q('ProxyEnable') === '1';
    const server = q('ProxyServer');
    const pacUrl = q('AutoConfigURL');
    if (pacUrl) {
      if (pacUrl === ours) return { active: false, text: '本工具 PAC', kind: 'ours' };
      return { active: true, text: 'PAC：' + pacUrl, kind: 'pac' };
    }
    if (enabled && server && !/^127\.0\.0\.1:(8899|45931)$/.test(server)) {
      return { active: true, text: 'HTTP ' + server, kind: 'http' };
    }
    return { active: false, text: '没有第三方代理', kind: '' };
  }
  return { active: false, text: '', kind: '' };
}

// 起一次 MITM 等新 token；截到就停代理并还原系统设置，返回 token
async function waitToken(seconds) {
  tokenAttempts++;
  emit('login', { phase: 'attempt', attempt: tokenAttempts });
  proxy = new MitmProxy({ port: MITM_PORT, certDir: CERT_DIR, upstream: UPSTREAM });
  proxy.on('token', (t) => { if (!session) session = { token: t }; });
  proxy.on('roleid', (r) => {
    if (!ROLEID) {
      ROLEID = r;
      console.log('  已从抓包里取到 roleid', r);
      emit('roleid', { roleid: r });
    }
  });
  // 诊断：任何一次握手/连接目标都打出来，能立刻看出小程序有没有走代理、证书有没有加载上
  proxy.on('connect', (h) => {
    if (h.includes('wahlap')) {
      console.log('  连接', h);
      emit('connect', { host: h });
    }
  });
  if (!proxy.loadCert(HOST)) console.log('  !! 证书没加载：' + CERT_DIR);
  await proxy.start();
  const ov = proxyOverride();
  if (ov.active) {
    console.log('  !! 系统生效的代理不是本工具：' + ov.text);
    console.log('  !! 请先停止 Shadowrocket / Tailscale / Clash 这类 VPN，再重新开始');
    emit('proxy', { phase: 'on', mode: activeOpts.proxyMode || 'pac', targets: sysproxy ? sysproxy.targets || [] : [], foreign: true, foreignText: ov.text });
  }
  console.log('>>> 请在微信里打开「音游街 → 音乐魔方」并点开任意曲目详情（等待 token，最多 ' + seconds + ' 秒）<<<');
  emit('login', { phase: 'waiting', seconds });
  const t0 = Date.now();
  let lastRemind = 0;
  let lastWaitEmit = 0;
  while (!session && Date.now() - t0 < seconds * 1000) {
    const left = seconds - Math.floor((Date.now() - t0) / 1000);
    if (left > 0 && Date.now() - lastWaitEmit > 14000) {
      lastWaitEmit = Date.now();
      emit('login', { phase: 'waiting', seconds, left, proxy: (() => { try { return sysproxy ? sysproxy.diagnose() : ''; } catch { return ''; } })() });
    }
    if (left <= 240 && Date.now() - lastRemind > 60000) {
      lastRemind = Date.now();
      const state = (() => {
        try { return sysproxy ? sysproxy.diagnose() : '（未接管）'; } catch { return '读不出来'; }
      })();
      console.log('  等 token 中，还剩 ' + left + ' 秒；系统代理：' + state);
    }
    await sleep(200);
  }
  // token 与 roleid 是一起来自同一份抓包，roleid 可能晚一条请求才出现，给 5 秒宽限
  if (session && !ROLEID) {
    const t1 = Date.now();
    while (!ROLEID && Date.now() - t1 < 5000) await sleep(100);
  }
  try { proxy.stop(); } catch {}
  proxy = null;
  // 没截到（或只截到 token 没截到 roleid）：系统代理留着不动，
  // 重试时 new 一次 MITM 就接着用（端口还是同一个，PAC 不用重建）
  if (!session || !ROLEID) {
    const why = session ? '没从抓包里取到 roleid' : 'TIMEOUT';
    session = null;
    emit('login', { phase: why === 'TIMEOUT' ? 'timeout' : 'no-roleid', seconds });
    throw new Error(why);
  }
  // 先喊一声，别让人以为窗口卡住了（主人 m02260）
  const hhmmss = new Date().toTimeString().slice(0, 8);
  console.log('');
  console.log('==================================================');
  console.log('  已截到登录态（' + hhmmss + '），微信那边可以退出去了');
  console.log('  脚本开始抓取，约 1-3 分钟（视记录数），进度会在下面实时打出来');
  console.log('  抓取期间请不要关闭这个窗口');
  console.log('==================================================');
  console.log('');
  emit('login', { phase: 'captured', roleid: ROLEID });
  // 两样都齐了才还原系统代理：MITM 已停，代理还指着会造成后续请求卡到超时
  releaseSystemProxy();
  return session.token;
}

async function recoverToken() {
  console.log('!! token 过期，重新等一次');
  emit('token', { phase: 'expired', count: expired });
  session = null;
  // 抓取阶段系统代理已经还原过了；不重新接管的话，新起的 MITM 根本收不到任何流量
  restoredOnce = false;
  await takeOverSystemProxy();
  for (let i = 0; i < 5; i++) {
    try { await waitToken(300); return; } catch (e) { console.log('  这次没等到（' + e.message + '），继续等'); }
  }
  throw new Error('一直没等到 token');
}

function sign(nonce) {
  const ts = Math.floor(Date.now() / 1000);
  const s = crypto.createHash('sha256').update(session.token + String(ts) + String(nonce)).digest('hex');
  return JSON.stringify({ timestamp: ts, nonce, sign: s });
}

let nonce = Math.floor(Math.random() * 900000) + 100000;

function post(body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      host: HOST, path: API_PATH, method: 'POST', timeout: 25000,
      headers: {
        atk: sign(nonce), 'User-Agent': UA, xweb_xhr: '1',
        'Content-Type': 'application/json', Referer: REF,
        'Accept-Encoding': 'gzip', 'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        let b = Buffer.concat(ch);
        if (res.headers['content-encoding'] === 'gzip') b = zlib.gunzipSync(b);
        resolve({ status: res.statusCode, text: b.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.end(payload);
  });
}

let expired = 0;
let tokenAttempts = 0;
let dumpedDetail = false;

// 原始响应归档：data/raw/details-<时间>.ndjson，一行一条。
// 存的是接口给的 musicDetail 原文（含 musicGraph/likeCount/have_score 这些还没用上的字段），
// 以后想换口径、加指标，直接从归档里重算，不用再抓一遍。默认开，--no-raw 关。
let rawFile = null;
function rawDump(rec, md) {
  if (process.env.YYJ_NO_RAW === '1') return;
  try {
    if (!rawFile) {
      const dir = path.join(STATE_DIR, 'raw');
      fs.mkdirSync(dir, { recursive: true });
      rawFile = path.join(dir, 'details-' + new Date().toISOString().replace(/[:.]/g, '-') + '.ndjson');
      console.log('  原始响应归档：' + path.relative(HERE, rawFile));
    }
    fs.appendFileSync(rawFile, JSON.stringify({ id: rec.id, playTime: rec.playTime, musicDetail: md }) + '\n');
  } catch (e) { /* 归档失败不影响主流程 */ }
}

// 一条详情里真正值得存的字段。musicDetail 里还有 musicGraph（120 段密度直方图，求和=物量）、
// have_score、isLike/likeCount 等，先不存（会显著撑大快照），需要时再加。
function pickDetail(md, ss) {
  return {
    rating: ss.rating, musicRate: ss.musicRate, pic: md.pic || '',
    radar: md.radarData || null, notes: md.noteCount, length: md.songLength,
    // 模式：isHard 在 musicDetail 上，easyMode 在 song_score 上（两个都记，别猜）
    isHard: md.isHard, easyMode: ss.easyMode,
    // 判定：真实计数是 perfect/great/good/poor/miss；ex* 是另一套（这些谱面上全是 0）
    perfect: ss.perfect, great: ss.great, good: ss.good, poor: ss.poor, miss: ss.miss,
    fast: ss.fastCount, slow: ss.slowCount,
    maxCombos: ss.maxCombos, isExc: ss.isExc, isFc: ss.isFc, clear: ss.isClear,
    exScore: ss.exScore, markerId: ss.markerId,
    newRecord: [ss.newRecordCombo, ss.newRecordDelta, ss.newRecordEx],
    like: md.isLike, likeCount: md.likeCount, haveScore: md.have_score,
    // 判定延迟：judgeErrors 是「每个音符的偏差」数组，取平均才是界面上那个数
    delay: judgeDelayOf(ss.judgeErrors),
  };
}

// judgeErrors 在接口里是数组（每个音符的判定偏差）。空数组 = 这一局没记录，不能当 0。
function judgeDelayOf(je) {
  if (je == null) return null;
  if (typeof je === 'number') return Number.isFinite(je) ? je : null;
  if (Array.isArray(je)) {
    const v = je.map(Number).filter((x) => Number.isFinite(x));
    if (!v.length) return null;
    return Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100;
  }
  return null;
}

// 只在排查字段名时用：把一条 play_record_detail 的原始结构落盘，别在生产流程里开
function dumpDetailOnce(md, ss) {
  if (!process.env.YYJ_DUMP_DETAIL || dumpedDetail) return;
  dumpedDetail = true;
  try {
    fs.writeFileSync(path.join(STATE_DIR, '.detail-sample.json'), JSON.stringify({
      at: new Date().toISOString(),
      musicDetailKeys: Object.keys(md || {}),
      songScore: ss || null,
      songScoreKeys: ss ? Object.keys(ss) : [],
      radarData: (md && md.radarData) || null,
      musicGraphLen: ((md && md.musicGraph) || []).length,
    }, null, 1));
    console.log('  (已把一条详情响应存到 data/.detail-sample.json —— 用来核对字段名)');
  } catch (e) { console.log('  (详情样本没存成：' + e.message + ')'); }
}

async function api(action, extra = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    if (!session) await recoverToken();
    let r;
    const base = { action, project: 'jubeat_release' };
    if (ROLEID) base.roleid = ROLEID;
    try { r = await post(Object.assign(base, extra)); }
    catch { await sleep(600); continue; }
    if (r.status === 401) { expired++; await recoverToken(); continue; }
    if (r.status !== 200) { await sleep(400); continue; }
    let j;
    try { j = JSON.parse(r.text); } catch { await sleep(300); continue; }
    if (j.ok === false && /token/i.test(String(j.message || ''))) { expired++; await recoverToken(); continue; }
    return j;
  }
  throw new Error(action + ' 连续失败');
}

// ---------- 玩家资料（昵称 + 头像） ----------
// player_info 的字段名没有公开文档，lib/player.mjs 里用候选键递归提取；
// 这里只负责发请求、下载头像、把结果落到 <state>/player.json。

function getBinary(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('头像地址无效')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('头像地址不是 http(s)'));
    const mod = u.protocol === 'http:' ? http : https;
    let req;
    try {
      req = mod.get(u, {
        headers: { 'User-Agent': UA, Referer: REF, Accept: 'image/*,*/*;q=0.8' },
        timeout: 15000,
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 4) {
          res.resume();
          return getBinary(new URL(res.headers.location, u).toString(), redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            req.destroy(new Error('头像太大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({
          data: Buffer.concat(chunks),
          type: String(res.headers['content-type'] || '').toLowerCase(),
        }));
      });
    } catch (e) {
      return reject(e);
    }
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.on('error', reject);
  });
}

function avatarExt(buf, type = '') {
  if (type.includes('png') || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return '.png';
  if (type.includes('jpeg') || type.includes('jpg') || (buf[0] === 0xff && buf[1] === 0xd8)) return '.jpg';
  if (type.includes('webp') || (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')) return '.webp';
  if (type.includes('gif') || buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  return '';
}

async function downloadAvatar(url) {
  let data, type = '';
  if (/^data:image\//i.test(url)) {
    const m = url.match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
    if (!m) throw new Error('头像 data URI 无法解析');
    data = Buffer.from(m[2], 'base64');
    type = 'image/' + m[1];
  } else {
    const got = await getBinary(url);
    data = got.data;
    type = got.type;
  }
  if (!data || data.length < 32) throw new Error('头像内容为空');
  const ext = avatarExt(data, type);
  if (!ext) throw new Error('头像格式不认识（content-type: ' + (type || '?') + '）');
  for (const f of fs.readdirSync(STATE_DIR)) {
    if (/^avatar\.(png|jpe?g|webp|gif)$/i.test(f)) {
      try { fs.unlinkSync(path.join(STATE_DIR, f)); } catch {}
    }
  }
  const name = 'avatar' + ext;
  fs.writeFileSync(path.join(STATE_DIR, name), data, { mode: 0o644 });
  return { file: name, bytes: data.length };
}

let PLAYER_PROFILE = null;

async function fetchPlayer() {
  try {
    const j = await api('player_info', { playerId: 0 }, 5);
    if (!j || j.ok === false) throw new Error((j && j.message) || 'player_info 返回失败');
    const p = extractProfile(j, ROLEID);
    const name = p.name || (ROLEID ? '玩家 ' + ROLEID : '音游街玩家');
    let avatarFile = '';
    if (p.avatarUrl) {
      try {
        const got = await downloadAvatar(p.avatarUrl);
        avatarFile = got.file;
        console.log('  头像已下载：' + avatarFile + '（' + (got.bytes / 1024).toFixed(0) + ' KB）');
      } catch (e) {
        console.log('  !! 头像没下载成（' + e.message + '），报告里会用名字首字徽标');
      }
    }
    fs.writeFileSync(PLAYER, JSON.stringify({
      roleid: ROLEID || null,
      name,
      avatarUrl: p.avatarUrl || '',
      avatarFile,
      fetchedAt: new Date().toISOString(),
      raw: j.data || j,
    }, null, 1));
    console.log('  玩家：' + name + (avatarFile ? '（含头像）' : ''));
    PLAYER_PROFILE = { name, avatarFile };
    emit('player', { name, hasAvatar: !!avatarFile });
    return PLAYER_PROFILE;
  } catch (e) {
    console.log('  !! 玩家资料没取到：' + e.message);
    try {
      fs.writeFileSync(PLAYER, JSON.stringify({
        roleid: ROLEID || null,
        name: ROLEID ? '玩家 ' + ROLEID : '音游街玩家',
        avatarUrl: '',
        avatarFile: '',
        fetchedAt: new Date().toISOString(),
        error: e.message,
      }, null, 1));
    } catch {}
  }
  PLAYER_PROFILE = { name: ROLEID ? '玩家 ' + ROLEID : '音游街玩家', avatarFile: '' };
  return PLAYER_PROFILE;
}

function monthRange() {
  const out = [];
  const now = new Date();
  const end = now.getFullYear() * 100 + now.getMonth() + 1;
  let y = 2025, m = 11;
  while (true) {
    const v = y * 100 + m;
    out.push(String(v));
    if (v >= end) break;
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

async function crawl() {
  const all = [];
  const months = monthRange();
  let seen = 0;
  emit('crawl-start', { months: months.length });
  for (let mi = 0; mi < months.length; mi++) {
    const yymm = months[mi];
    let page = 1, total = 0, got = 0;
    for (;;) {
      let j = await api('play_record_list', { page, page_size: 100, type: TYPE, yymm });
      // 「请求太快了」是限流，退避重来；其它错误才算这一月失败
      for (let r = 0; !j.ok && /快/.test(String(j.message || '')) && r < 6; r++) {
        await sleep(700 + r * 500);
        j = await api('play_record_list', { page, page_size: 100, type: TYPE, yymm });
      }
      if (!j.ok) { console.log(yymm, 'ERR', j.message); break; }
      total = j.data.total_count || 0;
      const list = j.data.list || [];
      all.push(...list);
      got += list.length;
      if (got >= total || !list.length) break;
      page++;
      if (page > 30) break;
      await sleep(80);
    }
    if (got !== total) console.log(yymm, '记录', got, '应', total);
    seen += got;
    emit('crawl', { month: yymm, index: mi + 1, months: months.length, records: got, total, cumulative: seen });
    await sleep(80);
  }
  return all;
}

async function details(records) {
  const out = new Array(records.length);
  let i = 0, done = 0;
  emit('details-start', { total: records.length });
  const worker = async () => {
    while (i < records.length) {
      const idx = i++;
      const r = records[idx];
      let got = null;
      for (let t = 0; t < 4 && !got; t++) {
        let j;
        try { j = await api('play_record_detail', { id: r.id, playTime: r.playTime }, 4); }
        catch { await sleep(400); continue; }
        const md = j && j.data && j.data.musicDetail;
        const ss = md && md.song_score;
        if (ss && ss.rating != null) {
          dumpDetailOnce(md, ss);
          rawDump(r, md);
          got = pickDetail(md, ss);
        }
        else await sleep(250);
      }
      out[idx] = got ? Object.assign({}, r, got) : Object.assign({}, r, { err: 'nodetail' });
      done++;
      if (done % 100 === 0) console.log('详情', done, '/', records.length);
      if (done % 10 === 0 || done === records.length) emit('details', { done, total: records.length });
      await sleep(55);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

// 详情在并发下会成片回 nodetail（服务端像是有个短时黑名单），串行重试能把绝大多数补回来，
// 所以失败不是丢掉，而是降速再来一遍，最多三轮。
async function repair(list) {
  for (let round = 1; round <= 3; round++) {
    const bad = list.filter((r) => r.err);
    if (!bad.length) return list;
    console.log('补抓第', round, '轮，剩', bad.length);
    emit('repair', { round, remaining: bad.length });
    for (const r of bad) {
      for (let t = 0; t < 3; t++) {
        let j;
        try { j = await api('play_record_detail', { id: r.id, playTime: r.playTime }, 4); }
        catch { await sleep(500); continue; }
        const md = j && j.data && j.data.musicDetail;
        const ss = md && md.song_score;
        if (ss && ss.rating != null) {
          dumpDetailOnce(md, ss);
          rawDump(r, md);
          Object.assign(r, pickDetail(md, ss));
          delete r.err;
          break;
        }
        await sleep(400);
      }
      await sleep(100);
    }
  }
  return list;
}

// 同一时刻只允许一个实例：两个实例会抢 8899 和 PAC 端口，抓出来的东西互相踩
function takeLock() {
  const lock = path.join(STATE_DIR, '.fetching');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8').trim());
    let alive = false;
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); alive = true; } catch {}
    }
    if (alive) throw new Error('上一轮还在跑（PID ' + pid + '），等它结束再试。');
  }
  fs.writeFileSync(lock, String(process.pid));
  const drop = () => {
    try { if (fs.readFileSync(lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lock); } catch {}
  };
  process.on('exit', drop);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (opts.statusJson) { await statusJson(); return; }
  if (opts.doctor) { await doctor(opts); return; }
  if (opts.restore) {
    const r = restoreFromBackup(PROXY_BACKUP);
    console.log(r.restored ? '已按快照还原系统代理：' + (r.items || []).join('、') : '无需还原：' + (r.reason || ''));
    return;
  }
  if (opts.caUninstall) { console.log(makeCA().uninstall()); return; }
  if (opts.proxyMode && !/^(pac|http)$/.test(opts.proxyMode)) throw new Error('--proxy 只认 pac 或 http');
  if (opts.token) session = { token: opts.token };
  // 只做证书自检，不抓数据（排查用）
  if (opts.caOnly) { ensureRootCA(opts.noCa); console.log('证书检查通过'); return; }

  activeOpts = opts;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  takeLock();
  emit('start', { platform: process.platform, arch: process.arch, node: process.versions.node });
  console.log('  平台：' + describePlatform());
  UPSTREAM = opts.upstream === undefined ? await detectUpstream() : opts.upstream;
  console.log('  上游代理：' + (UPSTREAM || '直连（没探到本机代理，其余流量直接出）'));
  ensureRootCA(opts.noCa);
  if (!session) {
    // 上一轮可能被强杀（关窗口/断电），先按快照还原，别在脏配置上再叠一层
    if (fs.existsSync(PROXY_BACKUP)) {
      const r = restoreFromBackup(PROXY_BACKUP);
      console.log('  发现上一轮没还原完的代理快照' + (r.items ? '（' + r.items.join('、') + '）' : '') + '，已先还原');
    }
    wechatHint();
    emit('phase', { name: 'login' });
    await takeOverSystemProxy();
    for (let i = 0; i < 5 && !session; i++) {
      try {
        await waitToken(opts.waitSeconds || 300);
      } catch (e) {
        console.log('  这次没等到（' + e.message + '），继续等');
        if (i === 0) tokenHelp();
      }
    }
    if (!session) throw new Error('一直没等到 token');
  } else {
    console.log('  用命令行给的 token 直接开抓');
  }

  emit('phase', { name: 'player' });
  await fetchPlayer();

  emit('phase', { name: 'crawl' });
  const raw = await crawl();
  console.log('记录合计', raw.length);
  if (!raw.length) throw new Error('没抓到任何记录');

  emit('phase', { name: 'details', total: raw.length });
  let detailed = await details(raw);
  emit('phase', { name: 'repair' });
  detailed = await repair(detailed);
  const bad = detailed.filter((r) => r.err);
  console.log('详情失败', bad.length, '过期次数', expired);

  const meta = fs.existsSync(SONGS) ? JSON.parse(fs.readFileSync(SONGS, 'utf8')) : {};
  const scopeOf = (sid, t) => {
    const s = meta[sid] || {};
    const g = s.gen || '';
    const u = s.unlock || '';
    if (g === '音乐魔方' || g === 'Ave.') return 'pick';
    if (t < BOUND) return u.startsWith('解禁I ') ? 'pick' : 'common';
    return u.startsWith('解禁II ') ? 'pick' : 'common';
  };
  // rating 直接用服务端算好的值（musicDetail.song_score.rating），不在本地复算
  const recs = detailed.filter((r) => r.rating != null).map((r) => {
    const out = {
      t: r.playTime, sid: String(r.songId), d: r.diff, lv: r.lv, rate: r.musicRate,
      sc: r.score, g: r.grade, name: r.name, rating: r.rating, pic: r.pic || '',
      radar: r.radar || null, notes: r.notes, len: r.length,
      title: (meta[String(r.songId)] || {}).title || r.name,
      artist: (meta[String(r.songId)] || {}).artist || r.artist || '',
      scope: scopeOf(String(r.songId), r.playTime),
    };
    // 判定/模式数据按需带上：接口没给就不写字段，别留一堆 0 让人误会
    if (r.isHard === 1) out.hard = 1;
    if (r.easyMode === 1) out.easy = 1;
    if (r.exScore != null) out.ex = r.exScore;
    if (r.isFc === true || r.isFc === 1) out.fc = 1;
    if (r.isExc === 1) out.exc = 1;
    if (r.clear === false) out.clear = 0;
    if (r.perfect != null) out.jud = { p: r.perfect, g: r.great, gd: r.good, po: r.poor, ms: r.miss };
    if (r.fast != null) out.fast = r.fast;
    if (r.slow != null) out.slow = r.slow;
    if (r.maxCombos != null) out.combo = r.maxCombos;
    if (r.markerId != null) out.marker = r.markerId;
    if (r.delay != null) out.err = r.delay;
    return out;
  });
  recs.sort((a, b) => a.t - b.t);
  emit('save', { records: recs.length, failed: bad.length });
  fs.writeFileSync(RECORDS, JSON.stringify(recs));
  const days = new Set(recs.map((r) => new Date(r.t * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10)));
  fs.writeFileSync(META, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    records: recs.length,
    charts: new Set(recs.map((r) => r.sid + '_' + r.d)).size,
    days: days.size,
    first: recs[0] ? new Date(recs[0].t * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10) : null,
    last: recs.length ? new Date(recs[recs.length - 1].t * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10) : null,
    detailFailed: bad.length,
    tokenRecoveries: expired,
    roleid: ROLEID || null,
    playerName: PLAYER_PROFILE ? PLAYER_PROFILE.name : '',
    playerAvatar: PLAYER_PROFILE ? PLAYER_PROFILE.avatarFile : '',
    fcCount: recs.filter((r) => r.fc).length,
    hasJudgments: recs.some((r) => r.jud),
    hasDelay: recs.filter((r) => r.err != null).length,
    hardPlays: recs.filter((r) => r.hard).length,
    easyPlays: recs.filter((r) => r.easy).length,
    fcPlays: recs.filter((r) => r.fc).length,
    excPlays: recs.filter((r) => r.exc).length,
    fastSum: recs.reduce((a, r) => a + (r.fast || 0), 0),
    slowSum: recs.reduce((a, r) => a + (r.slow || 0), 0),
  }, null, 1));
  cleanup();
  console.log('已写入', RECORDS, recs.length, '条；详情失败', bad.length);
  if (bad.length) console.log('详情失败的记录已跳过，可再跑一次补齐');
  emit('done', {
    records: recs.length,
    charts: new Set(recs.map((r) => r.sid + '_' + r.d)).size,
    days: days.size,
    detailFailed: bad.length,
    tokenRecoveries: expired,
    roleid: ROLEID || null,
  });
}

process.on('uncaughtException', (e) => {
  cleanup();
  console.error('失败：', e && e.message ? e.message : e);
  emit('fatal', { message: e && e.message ? e.message : String(e) });
  process.exit(1);
});

main().then(() => process.exit(0)).catch((e) => {
  cleanup();
  console.error('失败：', e.message);
  emit('fatal', { message: e.message });
  process.exit(1);
});
