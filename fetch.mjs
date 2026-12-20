// 音游街 best60 jubility 数据抓取器
// 流程：截 token → 逐月抓游玩记录 → 逐条抓详情拿 rating → 归类 → 写 data/records.json
// 用法：node fetch.mjs            正常抓取（首次需要你在微信里冷启动一次「音游街」）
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
import { emit as emitProgressEvent } from './lib/progress.mjs';
import { extractProfile } from './lib/player.mjs';
import { GRADE_ORDER, loadGradeIcons } from './lib/grade-icons.mjs';
import { isEPlay, isZeroPlay, splitEPlays } from './lib/model.mjs';
// 抓取核心（月份/列表/详情并发/补抓/scope）在 lib/crawl.mjs，缓存与日志在 lib/store.mjs。
// 这里只留 api() 注入、运行编排和环境状态。
import {
  MONTHS, crawlRecords, fetchDetails, repairDetails, makeScopeAt,
  makeRawDumper, makeSampleDumper, HARD_MAX_CONCURRENCY,
} from './lib/crawl.mjs';
import * as store from './lib/store.mjs';
import { backfillPlayAnalysis, PLAY_ANALYSIS_FIELDS } from './lib/ex-judgments.mjs';
import { makeThrottle } from './lib/log-throttle.mjs';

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

// ---- v1.2 新增落盘位置（需求 6 + 8） ----
// 都挂在 STATE_DIR 下：GUI 宿主注入 YYJ_STATE_DIR 后，缓存/日志跟着快照走，不会散在 payload 目录里。
const CACHE_DIR = path.join(STATE_DIR, 'cache');     // data/cache/{details.json, lists/}
const LOGS_DIR = path.join(STATE_DIR, 'logs');       // data/logs/fetch-<ts>.ndjson + fetch.log
const RATING_INFO = path.join(STATE_DIR, 'rating-info.json');   // rating_info 原始响应
const AUTO_META = path.join(HERE, 'data', 'songs-meta.auto.json');  // --library 的产物（只读不改 songs-meta.json）
const UNLOCK_MAP = path.join(HERE, 'data', 'unlock-map.json');      // music_map 原样（{mapId,list,at}）
const MAP_DIR = path.join(HERE, 'data', 'maps');                    // 解禁跑图水果图标
const FIRST_MONTH = '202511';                        // 本项目第一份快照所在的月份
const DEFAULT_CONCURRENCY = 50;                      // --concurrency 默认值：50 起步，服务端一有压力就自适应降半
const COVER_CONCURRENCY = 6;                         // 曲绘站是 CDN，并发别太高（契约 §2.3）
let LOG = null;                                      // createLogger() 建出来的运行日志

function summarizeSnapshot(plays) {
  const { records, ePlays, zeroPlays } = splitEPlays(plays);
  const day = (r) => new Date(r.t * 1000 + 8 * 3600e3).toISOString().slice(0, 10);
  return {
    records,
    counts: {
      records: records.length,
      ePlays,
      zeroPlays,
      charts: new Set(records.map((r) => r.sid + '_' + r.d)).size,
      days: new Set(records.map(day)).size,
      first: records.length ? day(records[0]) : null,
      last: records.length ? day(records.at(-1)) : null,
    },
  };
}

function snapshotCounts(meta) {
  const raw = (meta.ePlays == null || meta.zeroPlays == null) ? store.readJson(RECORDS, null) : null;
  return Array.isArray(raw) ? summarizeSnapshot(raw).counts : meta;
}

// 所有进度事件统一从这里出去：一路 emit()（GUI 宿主解析 @@YYJ@@），一路写 data/logs 的两套日志。
// 用「包装同名函数」而不是改每个调用点 —— token/代理/证书那些代码一个字都不用动，事件却全进日志。
function emit(type, data = {}) {
  emitProgressEvent(type, data);
  if (LOG) LOG.event(type, data);
}

// 相对项目根显示路径（日志/体检里读起来短一点）
function rel(p) {
  try {
    const r = path.relative(HERE, p);
    return r && !r.startsWith('..') ? r : p;
  } catch { return p; }
}

// 人类日志的分隔行：每次运行 start 一段、done/fail 收尾（契约 §3.3）
function logSection(kind) {
  if (!LOG) return;
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  LOG.text('===== ' + kind + ' ' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) +
    ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + ' =====');
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(0) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
}

// ---- 命令行参数 ----
function parseArgs(argv) {
  const o = {
    token: '', caOnly: false, restore: false, help: false,
    noCa: false, caUninstall: false, proxyMode: '', upstream: undefined,
    mitmPort: 0, pacPort: 0, services: [], allServices: false, waitSeconds: 0, doctor: false,
    statusJson: false, backfillAnalysis: false,
    // v1.2（需求 5 + 8）
    concurrency: 0, rate: 0, cooldown: 5, fresh: false, noCovers: false, coversOnly: false, since: '', sleepMs: 0,
    library: true,   // 默认补全曲库（约 150 次请求 / 20 秒）；--no-library 关掉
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
      case '--backfill-analysis': o.backfillAnalysis = true; break;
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
      case '--concurrency': o.concurrency = Number(val()) || 0; break;
      case '--rate': o.rate = Number(val()) || 0; break;
      case '--cooldown': o.cooldown = Number(val()) || 0; break;
      case '--fresh': o.fresh = true; break;
      case '--no-covers': o.noCovers = true; break;
      case '--covers-only': o.coversOnly = true; break;
      case '--since': o.since = val(); break;
      case '--sleep': o.sleepMs = Math.max(0, Number(val()) || 0); break;
      case '--library': o.library = true; break;
      case '--no-library': o.library = false; break;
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
    '  --concurrency <n> 详情并发数（默认 50，最大 ' + HARD_MAX_CONCURRENCY + '；连续空详情/限流会自动降半）',
    '  --rate <n>      每秒最多发几个详情请求（默认 7；实测持续 10/s 就会回「请求太快了」，收到限流会自动再降）',
    '  --cooldown <秒> 截到 token 后先等几秒再抓（默认 5，给小程序把在途请求跑完，别抢它的配额）',
    '  --since <YYYYMM>  只抓这个月及以后的记录（默认 ' + FIRST_MONTH + ' 起全部）',
    '  --fresh           忽略详情/月度缓存重抓一遍（缓存文件保留，不删）',
    '  --no-covers       跳过曲绘同步',
    '  --covers-only     只跑曲绘同步，不抓游玩数据',
    '  --backfill-analysis  从 data/raw 的详情归档给已有记录补 segments/timing/exJud，不联网',
    '  --sleep <ms>      每抓完一条详情睡这么多毫秒（默认 0，不睡）',
    '  --library         （默认已开）顺带把整个曲库抓成 data/songs-meta.auto.json（约 150 次请求 / 20 秒）',
    '  --no-library      关掉曲库补全（只抓游玩记录，省 20 秒）',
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
    console.log('  证书缺失或损坏，先补齐 MITM 证书（纯 Node，不需要 openssl）');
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
let activeOpts = { proxyMode: '', mitmPort: 0, pacPort: 0, services: [], allServices: false };

// ---- 热加载：一次起 MITM，全程复用；token 过期直接换，不重启抓取 ----
let proxyStarted = false;
let pendingToken = null;            // 最近一次抓到的 token
let pendingAt = 0;                  // 抓到的时间（ms）
const badTokens = new Set();        // 已经 401 过的 token，别再拿来热加载
const TOKEN_STORE = path.join(STATE_DIR, 'token-store.json');

// 等 token 的提示节流：截到 → 401 → 再截会来回好几轮，不节流就会一秒一行刷屏。
// GUI 看的是 emit 事件（进度条/状态），这里只节流人看的 stdout。
const hintEvery = makeThrottle(60 * 1000);      // 「等 token 中，还剩 N 秒」
const promptEvery = makeThrottle(60 * 1000);    // 「请重开小程序」
const bannerEvery = makeThrottle(60 * 1000);    // 「已截到登录态」
const expireEvery = makeThrottle(10 * 1000);    // 「token 过期」/「热加载」
let tokenCycles = 0;                            // 本轮运行第几次截 token

function saveTokenStore(token, roleid) {
  if (!token) return;
  try {
    let st = store.readJson(TOKEN_STORE, null);
    if (!st || typeof st !== 'object') st = { history: [] };
    const rec = { token, at: new Date().toISOString(), roleid: roleid || null };
    st.latest = rec;
    st.history = [rec, ...(Array.isArray(st.history) ? st.history : [])].slice(0, 50);
    store.atomicWriteJson(TOKEN_STORE, st, 1);
  } catch {}
}

// 优先用内存里新抓到的；没有再读 token-store.json（broker 或上一次运行留下的）
function freshToken(maxAgeMs) {
  const max = maxAgeMs || 12 * 60 * 1000;
  if (pendingToken && Date.now() - pendingAt < max && !badTokens.has(pendingToken)) return pendingToken;
  try {
    const st = JSON.parse(fs.readFileSync(TOKEN_STORE, 'utf8'));
    if (st.latest) {
      const at = Date.parse(st.latest.at);
      if (at && Date.now() - at < max && !badTokens.has(st.latest.token)) {
        pendingToken = st.latest.token; pendingAt = at;
        if (st.latest.roleid && !ROLEID) ROLEID = String(st.latest.roleid);
        return pendingToken;
      }
    }
  } catch {}
  return null;
}

async function ensureProxy() {
  if (proxyStarted && proxy) return proxy;
  proxy = new MitmProxy({ port: MITM_PORT, certDir: CERT_DIR, upstream: UPSTREAM });
  proxy.on('token', (t) => {
    pendingToken = t; pendingAt = Date.now();
    saveTokenStore(t, ROLEID);
    if (!session) session = { token: t };
  });
  proxy.on('roleid', (r) => {
    if (!ROLEID) {
      ROLEID = r;
      if (pendingToken) saveTokenStore(pendingToken, ROLEID);
      console.log('  已从抓包里取到 roleid', r); emit('roleid', { roleid: r });
    }
  });
  proxy.on('mitm-error', (ev) => {
    const msg = ev && ev.error && ev.error.message ? ev.error.message : String((ev && ev.error) || ev);
    console.log('  !! ' + ((ev && ev.host) || '目标域名') + ' 的 MITM 证书不可用（' + msg + '），该连接已直通');
  });
  proxy.on('connect', (h) => { if (h.includes('wahlap')) { console.log('  连接', h); emit('connect', { host: h }); } });
  if (!proxy.loadCert(HOST)) console.log('  !! 证书没加载：' + CERT_DIR);
  await proxy.start();
  proxyStarted = true;
  return proxy;
}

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

// 还原成功后 sysproxy 置空（幂等）；失败时保留它，退出钩子/后续清理还能再试，
// 快照文件也会留在磁盘上，下一次启动的 --restore 仍可恢复。
function releaseSystemProxy(quiet) {
  if (!sysproxy) return;
  const cur = sysproxy;
  sysproxy = null;
  try {
    cur.release();
    if (!quiet) console.log('  已还原系统代理设置');
    emit('proxy', { phase: 'off' });
  } catch (e) {
    sysproxy = cur;
    console.error('  !! ' + e.message);
    console.error('  !! 之后可以跑：node fetch.mjs --restore');
  }
}

function cleanup() {
  const p = proxy;
  proxy = null;
  proxyStarted = false;
  try { if (p) p.stop(); } catch {}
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
    const m = snapshotCounts(JSON.parse(fs.readFileSync(META, 'utf8')));
    console.log('  数据快照：' + m.records + ' 条 / ' + m.charts + ' 谱面 / ' + m.days + ' 个游玩日'
      + (m.ePlays == null ? '' : ' · E ' + m.ePlays + ' 局 / 0 分 ' + (m.zeroPlays ?? 0) + ' 局另计')
      + (m.first && m.last ? '（' + m.first + ' ~ ' + m.last + '）' : ''));
  } catch {
    console.log('  数据快照：还没有 data/fetch-meta.json');
  }
  // 服务器口径（对账用）：fetch-meta.json 优先，其次 player.json
  const fm = store.readJson(META, null) || {};
  const pj = store.readJson(PLAYER, null) || {};
  const ps = (fm.player && typeof fm.player === 'object') ? fm.player : {};
  let norm = (pj.normalized && typeof pj.normalized === 'object') ? pj.normalized : {};
  if (!Object.keys(norm).length) {
    // 老/手写的 player.json 没有 normalized 块（比如直接从截包落的），现算一份
    try {
      const mod = await import('./lib/player-profile.mjs');
      const p = mod.normalizePlayer(pj);
      if (p) norm = p;
    } catch { /* 没有就算了 */ }
  }
  const firstNum = (...vals) => {
    for (const v of vals) { const n = Number(v); if (Number.isFinite(n) && v !== null && v !== '') return n; }
    return null;
  };
  let tagInfo = { count: 0, tags: null, file: null };
  try { tagInfo = await loadSongTags(); } catch (e) { console.log('  分类标签：读失败（' + e.message + '）'); }
  const jub = firstNum(fm.jubilityServer, SERVER_TOTALS.jubility, ps.rating, pj.rating, norm.rating);
  const rname = fm.ratingName || ps.ratingName || pj.ratingName || norm.ratingName || '';
  const jrank = firstNum(fm.jubilityRank, ps.jubilityRank, pj.jubilityRank,
    norm.rank && norm.rank.jubility);
  const songs = firstNum(ps.songs, pj.songNum, fm.songNumServer, norm.songs);
  console.log('  服务器 jubility ' + (jub == null ? '—' : jub) + '（' + (rname || '?') + '）/ 本地 tag ' + (tagInfo.count || 0) + ' 张');
  const lv = firstNum(ps.lv, norm.lv);
  const exp = firstNum(ps.exp, norm.exp);
  const expMax = firstNum(ps.expMax, norm.expMax);
  const achieves = firstNum(ps.achieves, norm.achieves);
  const badges = firstNum(ps.badges, norm.badges);
  console.log('  玩家概览：Lv ' + (lv ?? '?') + ' · exp ' + (exp ?? '?') + '/' + (expMax ?? '?') +
    ' · 曲库 ' + (songs == null ? '?' : songs) + ' · 成就 ' + (achieves ?? '?') + ' · 徽章 ' + (badges ?? '?') +
    ' · jubility rank ' + (jrank == null ? '?' : jrank));
  // 评级图标 / 封面 / 缓存命中
  const gradeHave = loadGradeIcons().byGrade.size;
  let coverOk = '—';
  let coverAll = '—';
  try {
    const mod = await import('./lib/covers.mjs');
    if (typeof mod.readManifest === 'function') {
      const mf = mod.readManifest();
      const entries = mf instanceof Map ? [...mf.values()] : (Array.isArray(mf) ? mf : Object.values(mf || {}));
      coverAll = entries.length;
      coverOk = entries.filter((e) => e && e.ok !== false).length;
    }
  } catch { /* 模块不在 */ }
  let mapRoutes = [];
  try {
    const um = store.readJson(UNLOCK_MAP, null);
    if (um && Array.isArray(um.list)) {
      mapRoutes = um.list.map((r) => String((r && r.name) || '?') + ' ' + (Number(r && r.curProg) || 0) + '/' + (Number(r && r.maxProg) || 0));
    }
  } catch { /* 没有就没有 */ }
  if (!mapRoutes.length) mapRoutes = (norm.unlockMap && Array.isArray(norm.unlockMap.routes))
    ? norm.unlockMap.routes.map((r) => r.name + ' ' + r.cur + '/' + r.max) : [];
  if (mapRoutes.length) console.log('  解禁跑图 ' + mapRoutes.join(' · '));
  let mapTotal = mapRoutes.length || 5;
  let mapHave = 0;
  try {
    if (fs.existsSync(MAP_DIR)) mapHave = fs.readdirSync(MAP_DIR).filter((n) => /\.png$/.test(n)).length;
  } catch { /* 读不到按 0 */ }
  console.log('  内置评级图标 ' + gradeHave + '/' + GRADE_ORDER.length + ' · 解禁图标 ' + mapHave + '/' + mapTotal +
    ' · 封面 ' + coverOk + '/' + coverAll + ' · 缓存命中 ' + store.cacheStats(CACHE_DIR).details);
  // v1.2：分类标签 / 缓存 / 日志三个新目录的状态（需求 6 + 8）
  if (tagInfo.tags) {
    const from = fm.tagsFrom && typeof fm.tagsFrom === 'object' ? JSON.stringify(fm.tagsFrom) : '';
    console.log('  分类标签：' + rel(tagInfo.file || '') + '（' + tagInfo.count + ' 张' +
      (tagInfo.tags.generatedAt ? '，生成于 ' + String(tagInfo.tags.generatedAt).replace('T', ' ').slice(0, 19) : '') +
      (tagInfo.tags.serverTotal != null ? '，服务器 TOTAL ' + tagInfo.tags.serverTotal : '') +
      (from ? '，来源 ' + from : '') + '）');
  } else {
    console.log('  分类标签：没有 data/song-tags.json（scope 只能靠启发式猜；跑一次抓取拿到 rating_info 就会生成）');
  }
  const cs = store.cacheStats(CACHE_DIR);
  console.log('  抓取缓存：' + (cs.exists
    ? '详情 ' + cs.details + ' 条（' + fmtBytes(cs.detailsBytes) + '）、月度列表 ' + cs.lists.length + ' 个（' + fmtBytes(cs.listsBytes) + '）' +
      (cs.lists.length ? '［' + cs.lists.map((x) => x.yymm + ':' + x.items).join(' ') + '］' : '')
    : '还没有（第一次抓取后生成）') + ' — ' + rel(CACHE_DIR));
  const ls = logsStats(LOGS_DIR);
  console.log('  抓取日志：' + (ls.exists
    ? ls.runs + ' 次运行、共 ' + fmtBytes(ls.bytes) + (ls.latest ? '，最近 ' + ls.latest.name : '')
    : '还没有') + ' — ' + rel(LOGS_DIR));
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
    const stats = snapshotCounts(m);
    out.data = {
      records: stats.records, ePlays: stats.ePlays, zeroPlays: stats.zeroPlays ?? 0, charts: stats.charts, days: stats.days,
      first: stats.first, last: stats.last,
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

// 起一次 MITM 等新 token；MITM 与系统代理保持开启（token 过期可热加载），返回 token
async function waitToken(seconds) {
  tokenAttempts++;
  emit('login', { phase: 'attempt', attempt: tokenAttempts });
  // 幂等：已经是本工具在管就直接复用，不重置
  await takeOverSystemProxy();
  await ensureProxy();
  const ov = proxyOverride();
  if (ov.active && ov.kind !== 'ours') {
    console.log('  !! 系统生效的代理不是本工具：' + ov.text);
    console.log('  !! 请先停止 Shadowrocket / Tailscale / Clash 这类 VPN，再重新开始');
    emit('proxy', { phase: 'on', mode: activeOpts.proxyMode || 'pac', targets: sysproxy ? sysproxy.targets || [] : [], foreign: true, foreignText: ov.text });
  }
  // 1) 已经有新鲜 token（broker 截的 / 上一轮留下的）→ 直接用，不重新截包
  const cached = freshToken();
  if (cached) {
    session = { token: cached };
    console.log('  ✅ 热加载已有 token（' + Math.round((Date.now() - pendingAt) / 1000) + ' 秒前抓到的），跳过截包');
    emit('login', { phase: 'captured', roleid: ROLEID });
  } else {
    if (promptEvery('prompt')) {
      console.log('>>> 请在微信里把「音游街」完全关掉再打开（进首页即可，不必点歌曲；等待 token，最多 ' + seconds + ' 秒）<<<');
    }
    emit('login', { phase: 'waiting', seconds });
    const t0 = Date.now();
    let lastWaitEmit = 0;
    while (!session && Date.now() - t0 < seconds * 1000) {
      const left = seconds - Math.floor((Date.now() - t0) / 1000);
      if (left > 0 && Date.now() - lastWaitEmit > 14000) {
        lastWaitEmit = Date.now();
        emit('login', { phase: 'waiting', seconds, left, proxy: (() => { try { return sysproxy ? sysproxy.diagnose() : ''; } catch { return ''; } })() });
      }
      // 节流的是打印，不是等待：重复进入这个循环（token 过期后重截）不会再从头刷一遍
      if (left > 0 && hintEvery('token-wait')) {
        const state = (() => { try { return sysproxy ? sysproxy.diagnose() : '（未接管）'; } catch { return '读不出来'; } })();
        console.log('  等 token 中，还剩 ' + left + ' 秒；系统代理：' + state);
      }
      await sleep(200);
    }
    // token 与 roleid 是一起来自同一份抓包，roleid 可能晚一条请求才出现，给 5 秒宽限
    if (session && !ROLEID) {
      const t1 = Date.now();
      while (!ROLEID && Date.now() - t1 < 5000) await sleep(100);
    }
  }
  if (!session || !ROLEID) {
    const why = session ? '没从抓包里取到 roleid' : 'TIMEOUT';
    session = null;
    emit('login', { phase: why === 'TIMEOUT' ? 'timeout' : 'no-roleid', seconds });
    throw new Error(why);
  }
  // 先喊一声，别让人以为窗口卡住了。
  // 一分钟内反复截到（旧 token 被 401 → 重新截包）只留一行：那时候横幅已经看过一遍了，
  // 再刷全屏只会把「详情 xxx/1145」的进度挤走。
  tokenCycles++;
  const hhmmss = new Date().toTimeString().slice(0, 8);
  const loud = bannerEvery('banner');
  if (loud) {
    console.log('');
    console.log('==================================================');
    console.log('  ✅ 已截到登录态（' + hhmmss + '）');
    console.log('  ⚠ 现在请退出小程序（返回微信首页即可）');
    console.log('     原因：服务端每秒只放行约 7~8 个请求，抓取和它抢同一份配额，');
    console.log('     小程序留在前台会拿到「请求太快了」，表现出来就是界面加载不全。');
    console.log('  ⏱ 抓取约 1-3 分钟（视记录数），进度会在下面实时打出来；期间别关这个窗口');
    console.log('  ♻ MITM 与系统代理保持开启：抓取途中 token 过期会自动热加载，不用重启');
    console.log('==================================================');
    console.log('');
  } else {
    console.log('  ✅ 已重新截到登录态（' + hhmmss + '，本轮第 ' + tokenCycles + ' 次），继续抓取');
  }
  emit('login', { phase: 'captured', roleid: ROLEID });
  // 让小程序把手上那批在途请求跑完再开始抢配额（否则它会被我们挤成「加载不全」）
  const cd = Number(activeOpts && activeOpts.cooldown);
  const wait = Number.isFinite(cd) && cd >= 0 ? cd : 5;
  if (wait > 0) {
    if (loud) console.log('  冷却 ' + wait + ' 秒，等小程序的请求先跑完…');
    await sleep(wait * 1000);
  }
  return session.token;
}

// 并发详情请求同时遇到 401 时，只能有一个恢复流程在跑：其余调用方等同一个 Promise。
// 旧版每个 worker 各跑一遍 recoverToken()/waitToken()：50 个并发就会把「第 N 轮等待登录态」
// 和「本轮第 N 次截到登录态」刷几十遍，还会互相把对方刚拿到的新 token 写进 badTokens。
let recoveryPromise = null;
async function recoverToken() {
  if (recoveryPromise) return recoveryPromise;
  recoveryPromise = (async () => {
    emit('token', { phase: 'expired', count: expired });
    if (session && session.token) badTokens.add(session.token);
    session = null;
    // 2) 热加载：MITM 一直活着，新 token 可能是刚才小程序自己刷的，也可能是 token-store 里的
    const cached = freshToken();
    if (cached) {
      session = { token: cached };
      if (expireEvery('reload')) {
        console.log('!! token 过期 → 热加载新 token（' + Math.round((Date.now() - pendingAt) / 1000) + ' 秒前抓到的），抓取继续，不重启');
      }
      return;
    }
    if (expireEvery('expired')) {
      console.log('!! token 过期（本轮第 ' + expired + ' 次），等小程序刷新（MITM / 系统代理保持不动，不重新截包）');
    }
    const perTry = (activeOpts && activeOpts.waitSeconds) || 300;
    for (let i = 0; i < 5; i++) {
      try { await waitToken(perTry); return; } catch (e) { console.log('  这次没等到（' + e.message + '），继续等'); }
    }
    throw new Error('一直没等到 token');
  })().finally(() => { recoveryPromise = null; });
  return recoveryPromise;
}

// 请求是用 usedToken 签发的。如果别的 worker 已经把 session 换成新 token，就不要再触发一次
// 恢复：旧请求的 401 晚到不能把新 token 拉黑。正在恢复时直接等同一次恢复结果。
async function afterAuthFailure(usedToken) {
  if (recoveryPromise) { await recoveryPromise; return; }
  if (usedToken && session && session.token && session.token !== usedToken) return;
  await recoverToken();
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
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error('RESPONSE_ABORTED')); });
      res.on('end', () => {
        let b = Buffer.concat(ch);
        try {
          if (String(res.headers['content-encoding'] || '').toLowerCase().includes('gzip')) b = zlib.gunzipSync(b);
        } catch (e) { reject(e); return; }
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
// ---- 原始响应归档 / 详情字段提取 ----
// rawDump()/pickDetail()/judgeDelayOf() 已挪到 lib/crawl.mjs（那边是唯一实现），这里只做两个工厂：
//   rawDump  → data/raw/details-<时间>.ndjson（musicDetail 原文，默认开，YYJ_NO_RAW=1 关）
//   sample   → data/.detail-sample.json（核对字段名用，YYJ_DUMP_DETAIL=1 才开）
const rawDetailsDir = path.join(STATE_DIR, 'raw');
const rawDump = makeRawDumper({
  dir: rawDetailsDir,
  log: (s) => console.log(s),
  display: (f) => path.relative(HERE, f),
});
const sampleDump = makeSampleDumper({ dir: STATE_DIR, log: (s) => console.log(s) });

async function api(action, extra = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    if (!session) await recoverToken();
    const usedToken = session ? session.token : '';
    let r;
    const base = { action, project: 'jubeat_release' };
    if (ROLEID) base.roleid = ROLEID;
    try { r = await post(Object.assign(base, extra)); }
    catch { await sleep(600); continue; }
    if (r.status === 401) { expired++; await afterAuthFailure(usedToken); continue; }
    if (r.status !== 200) { await sleep(400); continue; }
    let j;
    try { j = JSON.parse(r.text); } catch { await sleep(300); continue; }
    if (j.ok === false && /token/i.test(String(j.message || ''))) { expired++; await afterAuthFailure(usedToken); continue; }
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
  const name = 'avatar' + ext;
  const dest = path.join(STATE_DIR, name);
  const tmp = dest + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
  try {
    fs.writeFileSync(tmp, data, { mode: 0o644 });
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  // 新头像已经落盘再清旧扩展名，避免写失败时把旧头像也删掉
  for (const f of fs.readdirSync(STATE_DIR)) {
    if (f !== name && /^avatar\.(png|jpe?g|webp|gif)$/i.test(f)) {
      try { fs.unlinkSync(path.join(STATE_DIR, f)); } catch {}
    }
  }
  return { file: name, bytes: data.length };
}

let PLAYER_PROFILE = null;

// 服务器自己算的 TOTAL jubility / 曲库总数（player_info 的 data.rating / data.songNum）。
// 用途：给本地 best60 对账 —— 用户说的「算错」就是本地口径和这个数的差。
// 抓不到就全是 null（不抛、不猜），fetch-meta.json 里照样写这些字段。
let SERVER_TOTALS = { jubility: null, songNum: null, lv: null, ratingName: '', nickName: '', rank: null, at: null };
// fetch-meta.json 的 `player` 块（等级/经验/徽章/成就/排名…），fetchPlayer 里填
let PLAYER_STATS = null;
let PLAYER_EXTRAS = {};      // rank_role / music_map 的原始 data（player.json 的 extras）

// 可选接口：失败就是没有（1 次请求，不重试、不抛）
async function optionalInfo(action) {
  try {
    const j = await api(action, {}, 1);
    if (!j || j.ok === false) return null;
    const d = (j.data && typeof j.data === 'object') ? j.data : j;
    return { at: new Date().toISOString(), ok: true, data: d };
  } catch {
    return null;
  }
}

function pickServerTotals(j) {
  const d = j && j.data && typeof j.data === 'object' ? j.data : (j && typeof j === 'object' ? j : {});
  const num = (...keys) => {
    for (const k of keys) {
      const v = d[k];
      if (v == null || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  const text = (...keys) => {
    for (const k of keys) {
      const v = d[k];
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 40);
    }
    return '';
  };
  return {
    // data.rating 是 TOTAL jubility（截包实测 5300.9），不是某一局的单曲值
    jubility: num('rating', 'totalRating', 'jubility', 'totalJubility', 'total_rating', 'ratingValue'),
    songNum: num('songNum', 'song_num', 'songCount', 'songTotal', 'totalSong', 'musicNum'),
    lv: num('lv', 'level', 'playerLv'),
    ratingName: text('ratingName', 'rating_name', 'rankName'),
    nickName: text('nickName', 'nickname', 'name'),
    rank: num('jubilityRank', 'jubility_rank', 'rank'),
    at: new Date().toISOString(),
  };
}

async function fetchPlayer() {
  try {
    const j = await api('player_info', { playerId: 0 }, 5);
    if (!j || j.ok === false) throw new Error((j && j.message) || 'player_info 返回失败');
    const raw = j;                                       // 整份响应原样存（字段原名不变）
    const p = extractProfile(j, ROLEID);
    SERVER_TOTALS = pickServerTotals(j);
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

    // 两个可选接口（全网综合排名 / 解禁跑图进度），各 1 次，失败跳过
    const extras = {};
    const rankRole = await optionalInfo('rank_role');
    if (rankRole) extras.rankRole = rankRole;
    else console.log('  (rank_role 没取到，跳过综合排名)');
    const musicMap = await optionalInfo('music_map');
    if (musicMap) extras.musicMap = musicMap;
    else console.log('  (music_map 没取到，跳过解禁进度)');
    PLAYER_EXTRAS = extras;

    // 概览交给 lib/player-profile.mjs 算（模块不在就退回自己抠的字段）
    let normalized = null;
    try {
      const mod = await import('./lib/player-profile.mjs');
      const base = mod.normalizePlayer(raw);
      normalized = base ? mod.mergeExtras(base, extras) : null;
    } catch { normalized = null; }

    PLAYER_STATS = {
      name: (normalized && normalized.name) || name,
      lv: (normalized && normalized.lv != null) ? normalized.lv : SERVER_TOTALS.lv,
      exp: normalized ? normalized.exp : null,
      expMax: normalized ? normalized.expMax : null,
      jubilityRank: normalized && normalized.rank && normalized.rank.jubility != null
        ? normalized.rank.jubility : SERVER_TOTALS.rank,
      songs: (normalized && normalized.songs != null) ? normalized.songs : SERVER_TOTALS.songNum,
      achieves: normalized ? normalized.achieves : null,
      badges: normalized ? normalized.badges : null,
      rating: SERVER_TOTALS.jubility,
      ratingName: SERVER_TOTALS.ratingName,
      rankRole: (normalized && normalized.rank && normalized.rank.role != null) ? normalized.rank.role : null,
      rankSize: (normalized && normalized.rank && normalized.rank.size != null) ? normalized.rank.size : null,
    };

    const payload = {
      at: new Date().toISOString(),
      roleid: ROLEID || null,
      name,
      avatarUrl: p.avatarUrl || '',
      avatarFile,
      fetchedAt: new Date().toISOString(),
      // 服务器口径（对账用；字段名照主控给的口径）
      rating: SERVER_TOTALS.jubility,
      songNum: SERVER_TOTALS.songNum,
      lv: SERVER_TOTALS.lv,
      ratingName: SERVER_TOTALS.ratingName,
      nickName: SERVER_TOTALS.nickName || name,
      raw,                 // player_info 整份响应（lib/player-profile.mjs 会自己剥 raw/data）
      extras,              // { rankRole: {at,ok,data}, musicMap: {at,ok,data} }
    };
    if (normalized) payload.normalized = normalized;
    store.atomicWriteJson(PLAYER, payload, 1);

    const ps = PLAYER_STATS;
    console.log('  玩家：' + name + (avatarFile ? '（含头像）' : '') +
      (ps.lv != null ? ' · Lv ' + ps.lv : '') +
      (ps.exp != null && ps.expMax != null ? '（' + ps.exp + '/' + ps.expMax + '）' : ''));
    console.log('  服务器 jubility：' + (SERVER_TOTALS.jubility == null ? '（接口没给）' : SERVER_TOTALS.jubility) +
      (ps.ratingName ? ' ' + ps.ratingName : '') +
      (ps.jubilityRank != null ? '，rank ' + ps.jubilityRank : '') +
      ' / 曲库 ' + (ps.songs == null ? '?' : ps.songs) + ' 首' +
      (ps.achieves != null ? ' / 成就 ' + ps.achieves : '') +
      (ps.badges != null ? ' / 徽章 ' + ps.badges : ''));
    if (ps.rankRole != null) console.log('  综合排名：#' + ps.rankRole + (ps.rankSize ? ' / ' + ps.rankSize : ''));
    const routes = normalized && normalized.unlockMap && Array.isArray(normalized.unlockMap.routes)
      ? normalized.unlockMap.routes : [];
    if (routes.length) console.log('  解禁跑图：' + routes.map((r) => r.name + ' ' + r.cur + '/' + r.max).join('  '));
    PLAYER_PROFILE = { name, avatarFile };
    emit('player', {
      name, hasAvatar: !!avatarFile, jubility: SERVER_TOTALS.jubility, songNum: ps.songs,
      lv: ps.lv, exp: ps.exp, expMax: ps.expMax, jubilityRank: ps.jubilityRank,
      achieves: ps.achieves, badges: ps.badges, rankRole: ps.rankRole, rankSize: ps.rankSize,
    });
    return PLAYER_PROFILE;
  } catch (e) {
    console.log('  !! 玩家资料没取到：' + e.message);
    SERVER_TOTALS = { jubility: null, songNum: null, lv: null, ratingName: '', nickName: '', rank: null, at: null };
    PLAYER_STATS = {
      name: ROLEID ? '玩家 ' + ROLEID : '音游街玩家', lv: null, exp: null, expMax: null,
      jubilityRank: null, songs: null, achieves: null, badges: null, rating: null,
      ratingName: '', rankRole: null, rankSize: null,
    };
    try {
      // 同一账号已经有上一轮玩家资料时，不要用占位内容覆盖（单个可选接口抖动不该让报告丢昵称）；
      // 换了账号（roleid 不同）则仍写占位，避免把旧账号资料带给新账号的报告。
      const prev = store.readJson(PLAYER, null);
      const sameAccount = !prev || !prev.roleid || !ROLEID || String(prev.roleid) === String(ROLEID);
      if (!prev || !sameAccount) {
        store.atomicWriteJson(PLAYER, {
          at: new Date().toISOString(),
          roleid: ROLEID || null,
          name: ROLEID ? '玩家 ' + ROLEID : '音游街玩家',
          avatarUrl: '',
          avatarFile: '',
          fetchedAt: new Date().toISOString(),
          rating: null,
          songNum: null,
          lv: null,
          ratingName: '',
          nickName: '',
          raw: null,
          extras: {},
          error: e.message,
        }, 1);
      }
    } catch {}
  }
  PLAYER_PROFILE = { name: ROLEID ? '玩家 ' + ROLEID : '音游街玩家', avatarFile: '' };
  return PLAYER_PROFILE;
}

// ---------- v1.2 参数解析 / 数据源 ----------

// --concurrency：0/没给 → 默认 50；超过硬上限就按上限跑（50 起，限流时自适应降半）
function resolveConcurrency(v) {
  const n = Number(v) || 0;
  if (n <= 0) return DEFAULT_CONCURRENCY;
  if (n > HARD_MAX_CONCURRENCY) {
    console.log('  !! --concurrency 最大 ' + HARD_MAX_CONCURRENCY + '，这次按 ' + HARD_MAX_CONCURRENCY + ' 跑');
    return HARD_MAX_CONCURRENCY;
  }
  return Math.max(1, Math.floor(n));
}

// --since YYYYMM：只抓这个月及以后（配合增量合并，旧记录不会被丢掉）
function resolveMonths(since) {
  const now = new Date();
  const to = String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, '0');
  if (!since) return MONTHS(FIRST_MONTH, now);
  const m = String(since).match(/^(\d{4})(\d{2})$/);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new Error('--since 要写成 YYYYMM，例如 --since 202601');
  const from = String(since);
  if (from > to) throw new Error('--since ' + from + ' 比当前月份 ' + to + ' 还晚，没东西可抓');
  return MONTHS(from, now);
}

// 权威分类：先找项目 data/（capture.mjs 的落点），再找 GUI 状态目录。文件不存在/坏 JSON 都当没有。
async function loadSongTags() {
  const cands = [];
  if (process.env.YYJ_SONG_TAGS) cands.push(process.env.YYJ_SONG_TAGS);
  cands.push(path.join(HERE, 'data', 'song-tags.json'), path.join(STATE_DIR, 'song-tags.json'));
  for (const file of cands) {
    if (!fs.existsSync(file)) continue;
    let tags = null;
    // lib/song-tags.mjs 会规整各种写法和别名；模块不在就退回裸 JSON.parse
    try {
      const mod = await import('./lib/song-tags.mjs');
      tags = mod.loadTags(file);
    } catch { tags = null; }
    if (!tags) tags = store.readJson(file, null);
    if (tags && typeof tags === 'object') {
      const items = tags.items && typeof tags.items === 'object' ? tags.items : tags;
      return { file, tags, count: Object.keys(items).length };
    }
  }
  return { file: null, tags: null, count: 0, candidates: cands };
}

// 合并后的 song-tags.json 往哪写：已存在的那个文件 > YYJ_SONG_TAGS > 项目 data/
function tagsWriteTarget(tagsInfo) {
  if (tagsInfo && tagsInfo.file && fs.existsSync(tagsInfo.file)) return tagsInfo.file;
  if (process.env.YYJ_SONG_TAGS) return process.env.YYJ_SONG_TAGS;
  return path.join(HERE, 'data', 'song-tags.json');
}

// tags 里每一条的 by 字段 → 来源分布（tagsFrom: {api: 60}）
function tagsProvenance(tags) {
  const items = tags && typeof tags === 'object'
    ? (tags.items && typeof tags.items === 'object' ? tags.items : tags)
    : null;
  const out = {};
  if (!items) return out;
  for (const v of Object.values(items)) {
    const by = typeof v === 'string' ? '' : String((v && v.by) || '');
    const key = /^api/i.test(by) ? 'api'
      : (/^user-tab/i.test(by) ? 'user-tab' : (by === 'heuristic' ? 'heuristic' : (by ? 'other' : 'unknown')));
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

// ---------- rating_info：服务器算的 60 张榜 + TOTAL jubility（分类的唯一权威来源） ----------
// 不需要 MITM，普通 api() 就能拿。失败只 warn —— 分类退回启发式，主流程照跑。
async function fetchRatingInfo(tagsInfo, meta) {
  const at = new Date().toISOString();
  const out = {
    ok: false, at: null, serverTotal: null, ratingName: '', ratingLv: null, nextRatingValue: null,
    common: 0, pick: 0, tagsFile: '', tagCount: 0, tags: null, error: '',
  };
  let j;
  try { j = await api('rating_info', {}, 3); }
  catch (e) {
    out.error = (e && e.message) || String(e);
    console.log('  !! rating_info 没取到（' + out.error + '），分类只能用启发式');
    return out;
  }
  if (!j || j.ok === false) {
    out.error = String((j && j.message) || 'rating_info 返回失败');
    console.log('  !! rating_info 返回失败（' + out.error + '），分类只能用启发式');
    return out;
  }
  const d = (j.data && typeof j.data === 'object') ? j.data : {};
  const listCommon = Array.isArray(d.list_common) ? d.list_common : [];
  const listPick = Array.isArray(d.list_pickup) ? d.list_pickup : [];
  const numOr = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  out.ok = true;
  out.at = at;
  out.common = listCommon.length;
  out.pick = listPick.length;
  out.serverTotal = numOr(d.rating_value);
  out.ratingName = typeof d.rating_name === 'string' ? d.rating_name : '';
  out.ratingLv = numOr(d.rating_lv);
  out.nextRatingValue = numOr(d.next_rating_value);

  // 1) 原始响应落盘（以后想换口径/加指标，直接重算，不用再抓）
  try {
    store.atomicWriteJson(RATING_INFO, { at, roleid: ROLEID || null, ok: true, data: d }, 1);
    console.log('  服务器榜单已存：' + rel(RATING_INFO) + '（common ' + out.common + ' / pickup ' + out.pick + '）');
  } catch (e) { console.log('  !! rating-info.json 没写进去：' + e.message); }

  // 2) 合并进 data/song-tags.json（保持 capture.mjs 写的形状，字段名不改）
  const target = tagsWriteTarget(tagsInfo);
  const existing = (tagsInfo && tagsInfo.tags && typeof tagsInfo.tags === 'object') ? tagsInfo.tags : {};
  const items = Object.assign({}, (existing.items && typeof existing.items === 'object') ? existing.items : {});
  const bySid = new Map();
  const addPool = (arr, scope) => {
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      const sid = String(it.songId ?? it.sid ?? it.id ?? '');
      if (!sid) continue;
      const diff = Number(it.diff) || 0;
      const cur = bySid.get(sid) || { pools: new Map(), title: '', pic: '' };
      if (!cur.pools.has(diff)) cur.pools.set(diff, scope);
      if (!cur.title && typeof it.name === 'string') cur.title = it.name;
      if (!cur.pic && typeof it.pic === 'string') cur.pic = it.pic;
      bySid.set(sid, cur);
    }
  };
  addPool(listCommon, 'common');
  addPool(listPick, 'pick');

  let crossPool = 0;
  for (const [sid, info] of bySid) {
    const pools = [...info.pools.values()];
    const uniq = [...new Set(pools)];
    const songMeta = meta[sid] || {};
    const item = {
      scope: uniq[0],
      by: 'api:rating_info',
      title: info.title || songMeta.title || '',
      pic: info.pic || songMeta.pic || '',
      gen: songMeta.gen || '',
      at,
    };
    if (uniq.length > 1) {
      // 同一首歌两个池（不同难度）：写难度级覆盖，整首默认值取多数（打平算 common）
      const charts = {};
      for (const [diff, s] of info.pools) if (diff) charts[String(diff)] = s;
      if (Object.keys(charts).length) item.charts = charts;
      const pickN = pools.filter((s) => s === 'pick').length;
      item.scope = pickN > pools.length - pickN ? 'pick' : 'common';
      crossPool++;
    }
    items[sid] = item;
  }
  const merged = Object.assign({}, existing, {
    generatedAt: at,
    source: existing.source || 'capture',
    serverTotal: out.serverTotal != null ? out.serverTotal : (existing.serverTotal ?? null),
    items,
  });
  try {
    store.atomicWriteJson(target, merged);
    out.tagsFile = target;
    out.tagCount = Object.keys(items).length;
    out.tags = merged;
    console.log('  分类标签已合并：' + out.tagCount + ' 张（本次 api ' + (out.common + out.pick) + ' 条' +
      (crossPool ? '，跨池 ' + crossPool + ' 首' : '') + '）→ ' + rel(target));
  } catch (e) {
    out.error = 'song-tags.json 写入失败：' + e.message;
    console.log('  !! ' + out.error);
  }
  return out;
}

// data/logs 概况（--doctor 用）
function logsStats(dir) {
  const out = { dir, exists: fs.existsSync(dir), runs: 0, bytes: 0, latest: null };
  try {
    const names = fs.readdirSync(dir).sort();
    for (const n of names) {
      const p = path.join(dir, n);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      out.bytes += st.size;
      if (/^fetch-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.ndjson$/.test(n)) {
        out.runs++;
        if (!out.latest || st.mtime > out.latest.mtime) out.latest = { name: n, mtime: st.mtime };
      }
    }
  } catch { /* 没有就是没有 */ }
  return out;
}

// ---------- music_map：解禁跑图 5 条路线 → data/unlock-map.json + data/maps/*.png ----------
// 数据在 fetchPlayer 里已经拿到（extras.musicMap），这里只落盘 + 同步图标，不再发请求。
async function saveUnlockMap(opts) {
  const out = { ok: false, at: new Date().toISOString(), count: 0, routes: [], icons: null, error: '' };
  const mm = PLAYER_EXTRAS && PLAYER_EXTRAS.musicMap;
  if (!mm || !mm.data) { out.error = 'music_map 没取到'; return out; }
  const d = mm.data;
  const list = Array.isArray(d.list) ? d.list : [];
  if (!list.length) { out.error = 'music_map 没有 list'; return out; }
  out.ok = true;
  out.count = list.length;
  out.routes = list.map((r) => ({
    id: r && r.id, name: String((r && r.name) || ''),
    cur: Number(r && r.curProg) || 0, max: Number(r && r.maxProg) || 0,
  }));
  try {
    store.atomicWriteJson(UNLOCK_MAP, { mapId: d.mapId ?? null, list, at: out.at }, 1);
    console.log('  解禁跑图已存：' + rel(UNLOCK_MAP) + '（' + list.length + ' 条路线）');
  } catch (e) {
    out.error = 'unlock-map.json 写入失败：' + e.message;
    console.log('  !! ' + out.error);
  }
  if (opts && opts.noCovers) {
    console.log('  已按 --no-covers 跳过解禁图标下载');
    return out;
  }
  try {
    const mod = await import('./lib/unlock-map.mjs');
    if (typeof mod.syncMapIcons === 'function') {
      out.icons = await mod.syncMapIcons({ root: HERE });
      console.log('  解禁图标：新下 ' + (out.icons.ok || 0) + ' / 已有 ' + (out.icons.skipped || 0) + ' / 失败 ' + (out.icons.failed || 0));
    }
  } catch (e) {
    console.log('  (解禁图标没同步成：' + e.message + '，不影响抓取)');
  }
  return out;
}

// ---------- --library：一次性把曲库补全到 data/songs-meta.auto.json ----------
// 默认开启，--no-library 可关（要打几十次请求）。只读不改 data/songs-meta.json：产物是 songs-meta.auto.json，
// fetch 之后会拿它**补 songs-meta 缺的曲目**（只补空，不覆盖已有条目）。
// 口径按主控给的：filter_cfg 的 version_list 分组（filterType=2 + version），music_info 按 diff×page 翻页。
function genOfSid(sid) {
  const s = String(sid);
  if (s.startsWith('99')) return '音乐魔方';
  if (s.startsWith('11')) return 'Ave.';
  return 'jubeat';
}

async function fetchLibrary() {
  const out = { ok: false, at: new Date().toISOString(), songs: 0, versions: 0, requests: 0, error: '', file: AUTO_META };
  // 1) 版本列表（拿不到就按号段兜底 gen）
  let versions = [];
  try {
    const j = await api('filter_cfg', {}, 2);
    const list = (j && j.ok !== false && j.data && Array.isArray(j.data.version_list)) ? j.data.version_list : [];
    versions = list.filter((v) => v && v.id != null).map((v) => ({ id: v.id, name: String(v.name || '') }));
    if (versions.length) console.log('  曲库版本：' + versions.map((v) => v.name).join('、'));
  } catch (e) {
    console.log('  (filter_cfg 没取到，gen 按号段兜底：' + e.message + ')');
  }
  out.versions = versions.length;

  // 2) version × diff × page 扫 music_info
  const songs = new Map();
  const pageSize = 10;      // 实测小程序就是 10；50 会被服务端回「走丢了」
  const maxPages = 30;
  const groups = versions.length ? versions.map((v) => ({ version: v.id, gen: v.name })) : [{ version: null, gen: '' }];
  let aborted = false;
  outer:
  for (const g of groups) {
    for (const diff of [1, 2, 3]) {
      for (let page = 1; page <= maxPages; page++) {
        // 参数形状照截包抄：isHard/isCol 必须带上，filterType=2 才吃 version
        const payload = { isHard: 0, isCol: 0, diff, page, page_size: pageSize, filterType: g.version != null ? 2 : 0 };
        if (g.version != null) payload.version = g.version;
        let j;
        try { j = await api('music_info', payload, 2); } catch (e) { out.error = (e && e.message) || String(e); aborted = true; break outer; }
        out.requests++;
        await sleep(150);        // 曲库也走限速节奏，别把服务端打急
        if (!j || j.ok === false) { if (!out.error) out.error = String((j && j.message) || 'music_info 返回失败'); aborted = true; break outer; }
        const d = j.data || {};
        const list = Array.isArray(d.list) ? d.list : [];
        for (const it of list) {
          if (!it || typeof it !== 'object') continue;
          const sid = String(it.songId ?? it.sid ?? '');
          if (!sid) continue;
          const cur = songs.get(sid) || { title: '', artist: '', pic: '', gen: g.gen || '', diffs: [], lv: {}, isPlay: false, isCol: false };
          if (!cur.title && typeof it.name === 'string') cur.title = it.name;
          if (!cur.artist && typeof it.artist === 'string') cur.artist = it.artist;
          if (!cur.pic && typeof it.pic === 'string') cur.pic = it.pic;
          if (!cur.gen && g.gen) cur.gen = g.gen;
          const dd = Number(it.diff) || diff;
          if (!cur.diffs.includes(dd)) cur.diffs.push(dd);
          // levelList 实测形如 [0,30,80,91] —— 看起来是「定数×10」，除以 10 才是 3.0/8.0/9.1
          const rawLv = Array.isArray(it.levelList) ? it.levelList[dd] : null;
          const lv = Number(rawLv) > 10 ? Number(rawLv) / 10 : (Number(rawLv) || Number(it.lv));
          if (Number.isFinite(lv) && lv > 0) cur.lv[String(dd)] = Math.round(lv * 10) / 10;
          if (it.isPlay) cur.isPlay = true;
          if (it.isCol) cur.isCol = true;
          songs.set(sid, cur);
        }
        const totalPages = Number(d.total_page) || 0;
        if (!list.length || list.length < pageSize || (totalPages && page >= totalPages)) break;
      }
    }
  }

  // 3) 落盘（原子写，只读不改原 songs-meta.json）
  const items = {};
  for (const [sid, v] of songs) {
    items[sid] = Object.assign({}, v, { gen: v.gen || genOfSid(sid) });
    v.diffs.sort();
  }
  out.songs = Object.keys(items).length;
  out.ok = !aborted && out.songs > 0;
  try {
    if (aborted) {
      // 中途失败只拿到部分版本/难度：不能拿残缺结果覆盖上一份完整曲库
      console.log('  !! 曲库补全中途出错（' + (out.error || '未知错误') + '），保留已有曲库文件不覆盖');
    } else {
      store.atomicWriteJson(AUTO_META, {
        at: out.at, source: 'api:music_info', versions, count: out.songs, requests: out.requests, items,
      }, 1);
      console.log('  曲库已写入 ' + rel(AUTO_META) + '：' + out.songs + ' 首 / ' + out.requests + ' 次请求');
      emit('cache', { msg: 'library ' + out.songs + ' 首 → ' + rel(AUTO_META) });
    }
  } catch (e) {
    out.error = 'songs-meta.auto.json 写入失败：' + e.message;
    console.log('  !! ' + out.error);
  }
  return out;
}

// songs-meta.json + songs-meta.auto.json（auto 只补缺的曲目，不覆盖已有的）
function loadSongsMeta() {
  let base = {};
  try { base = JSON.parse(fs.readFileSync(SONGS, 'utf8')); } catch { base = {}; }
  const auto = store.readJson(AUTO_META, null);
  if (!auto || !auto.items || typeof auto.items !== 'object') return base;
  let filled = 0;
  for (const [sid, v] of Object.entries(auto.items)) {
    if (base[sid] || !v) continue;
    base[sid] = { title: v.title || '', artist: v.artist || '', gen: v.gen || '', unlock: '' };
    filled++;
  }
  if (filled) console.log('  曲库补全：songs-meta.auto.json 补了 ' + filled + ' 首缺的曲目');
  return base;
}

// ---------- 曲绘同步（需求 2 + 7，契约 §2.3） ----------
// lib/covers.mjs 由另一个代理在写：模块还没落地、或者 syncCovers 抛错，都只跳过封面，
// 绝不能让主流程挂掉（游玩数据比封面重要）。
async function runCovers({ recs, meta, opts }) {
  const skip = (reason, msg) => {
    console.log('  ' + msg);
    emit('cover-skip', { reason });
    return null;
  };
  if (opts.noCovers) return skip('no-covers', '已按 --no-covers 跳过曲绘同步');
  let mod;
  try {
    mod = await import('./lib/covers.mjs');
  } catch (e) {
    return skip('no-module', '曲绘模块不可用（lib/covers.mjs：' + (e && e.message) + '），跳过封面');
  }
  if (!mod || typeof mod.syncCovers !== 'function') {
    return skip('no-module', '曲绘模块没有 syncCovers()，跳过封面');
  }

  const pics = {};
  const sids = [];
  const seen = new Set();
  for (const r of recs || []) {
    const sid = String((r && (r.sid ?? r.songId)) ?? '');
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    sids.push(sid);
    const pic = (r && r.pic) || (meta[sid] && meta[sid].pic) || '';
    if (pic) pics[sid] = pic;
  }
  // 曲库清单（--library 的产物）：把「定数 ≥10 但还没玩过」的曲子也纳入封面同步，
  // 报告的「定数一览」才能给未游玩谱面显示封面（其余曲目不下，省流量）。
  let extra = 0;
  try {
    const auto = store.readJson(AUTO_META, null);
    for (const [sid, v] of Object.entries((auto && auto.items) || {})) {
      if (!sid || seen.has(sid) || !v) continue;
      const lvMax = Math.max(0, ...Object.values(v.lv || {}).map(Number).filter(Number.isFinite));
      if (!(lvMax >= 10)) continue;
      seen.add(sid);
      sids.push(sid);
      extra++;
      if (v.pic) pics[sid] = v.pic;
    }
    if (extra) console.log('  曲库清单里定数 ≥10 的 ' + extra + ' 首也一起补封面');
  } catch { /* 没有曲库清单就算了 */ }

  if (!sids.length) return skip('no-songs', '没有曲目需要同步封面');

  emit('phase', { name: 'covers' });
  emit('cover', { phase: 'start', total: sids.length, concurrency: COVER_CONCURRENCY });
  console.log('  同步曲绘：' + sids.length + ' 首（有地址 ' + Object.keys(pics).length + ' 首，并发 ' + COVER_CONCURRENCY + '）');
  try {
    const res = await mod.syncCovers({
      pics: Object.keys(pics).length ? pics : null,
      sids,
      meta,
      concurrency: COVER_CONCURRENCY,
      log: (s) => { console.log('  ' + s); if (LOG) LOG.text(s); },
      onProgress: (p) => {
        const done = Number(p && p.done) || 0;
        const total = Number(p && p.total) || sids.length;
        if (done % 20 === 0 || done === total) {
          emit('cover', { phase: 'progress', done, total, ok: Number(p && p.ok) || 0, failed: Number(p && p.failed) || 0, skipped: Number(p && p.skipped) || 0 });
        }
        if (LOG) LOG.ttyBar('曲绘 ' + done + '/' + total + '  ok ' + (Number(p && p.ok) || 0) + '  失败 ' + (Number(p && p.failed) || 0));
      },
    });
    if (LOG) LOG.ttyBarDone();
    const sum = {
      ok: Number(res && res.ok) || 0,
      failed: Number(res && res.failed) || 0,
      skipped: Number(res && res.skipped) || 0,
      thumbs: Number(res && res.thumbs) || 0,
    };
    emit('cover', { phase: 'done', ...sum });
    console.log('  曲绘：ok ' + sum.ok + ' / 失败 ' + sum.failed + ' / 跳过 ' + sum.skipped + '，缩略图 ' + sum.thumbs + ' 张');
    return sum;
  } catch (e) {
    if (LOG) LOG.ttyBarDone();
    return skip('error', '曲绘同步失败（' + (e && e.message) + '），不影响游玩数据');
  }
}

// 同一时刻只允许一个实例：两个实例会抢 8899 和 PAC 端口，抓出来的东西互相踩。
// 用 O_EXCL 原子建锁，避免「两边都看到没有锁、一起写进去」；残留锁（进程已死）才清理。
function takeLock() {
  const lock = path.join(STATE_DIR, '.fetching');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const readPid = () => { try { return Number(fs.readFileSync(lock, 'utf8').trim()) || 0; } catch { return 0; } };
  const alive = (pid) => {
    if (!pid || pid === process.pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      process.on('exit', () => {
        try { if (fs.readFileSync(lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lock); } catch {}
      });
      return;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const pid = readPid();
      if (alive(pid)) throw new Error('上一轮还在跑（PID ' + pid + '），等它结束再试。');
      try { fs.unlinkSync(lock); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    }
  }
  throw new Error('抢抓取锁失败：' + lock + ' 一直被占用');
}

// 旧记录补档：老快照里没有 segments/timing/exJud 的局，从 data/raw 的详情归档里补齐。
// 纯本地操作，不发请求；归档缺了就当没有（删掉 data/raw 的老用户不会因此报错）。
async function restorePlayAnalysis(records) {
  const filled = await backfillPlayAnalysis(records, rawDetailsDir, (file, error) => {
    console.warn('  游玩分析归档读取失败：' + file + '（' + (error.code || '读取错误') + '）');
  });
  if (filled) console.log('  从详情归档补齐游玩分析 ' + filled + ' 局');
  return filled;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (opts.statusJson) { await statusJson(); return; }
  // 只补档：不碰代理、证书、token，纯本地重算
  if (opts.backfillAnalysis) {
    takeLock();
    const snapshot = store.readJson(RECORDS, null);
    if (!Array.isArray(snapshot)) throw new Error('还没有 data/records.json，先正常跑一次抓取');
    const filled = await restorePlayAnalysis(snapshot);
    if (!filled) { console.log('没有需要补的游玩分析字段。'); return; }
    store.atomicWriteJson(RECORDS, snapshot);
    console.log('  已写回 ' + path.relative(HERE, RECORDS));
    return;
  }
  if (opts.doctor) { await doctor(opts); return; }
  if (opts.restore) {
    const r = restoreFromBackup(PROXY_BACKUP);
    console.log(r.restored ? '已按快照还原系统代理：' + (r.items || []).join('、') : '无需还原：' + (r.reason || ''));
    return;
  }
  if (opts.caUninstall) { console.log(makeCA().uninstall()); return; }
  if (opts.proxyMode && !/^(pac|http)$/.test(opts.proxyMode)) throw new Error('--proxy 只认 pac 或 http');
  // v1.2 参数先校验：别等截完 token 才告诉人参数写错了
  const concurrency = resolveConcurrency(opts.concurrency);
  const months = resolveMonths(opts.since);
  if (opts.token) session = { token: opts.token };
  else {
    const cached = freshToken(10 * 60 * 1000);
    if (cached) {
      session = { token: cached };
      console.log('  用 token-store 里的新鲜 token 直接开抓（' + Math.round((Date.now() - pendingAt) / 1000) + ' 秒前抓到的）');
    }
  }
  // 只做证书自检，不抓数据（排查用）
  if (opts.caOnly) { ensureRootCA(opts.noCa); console.log('证书检查通过'); return; }

  activeOpts = opts;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 运行日志（需求 6）：data/logs/fetch-<ts>.ndjson（机器读）+ fetch.log（人读，追加）
  LOG = store.createLogger({ dir: LOGS_DIR });
  const startedAt = Date.now();
  emit('start', {
    platform: process.platform, arch: process.arch, node: process.versions.node,
    concurrency, months: months.length, fresh: !!opts.fresh, covers: !opts.noCovers,
  });

  const meta = loadSongsMeta();

  // ---- 只跑封面（--covers-only）：不需要 token / 代理 / 证书 ----
  if (opts.coversOnly) {
    console.log('  只跑曲绘同步（--covers-only），不抓游玩数据');
    const oldRecs = store.readJson(RECORDS, []);
    const oldMeta = store.readJson(META, null) || {};
    if (!Array.isArray(oldRecs) || !oldRecs.length) throw new Error('还没有 data/records.json，先正常跑一次抓取再 --covers-only');
    const { records, counts } = summarizeSnapshot(oldRecs);
    const covers = await runCovers({ recs: records, meta, opts });
    if (covers) {
      try {
        const at = new Date().toISOString();
        store.atomicWriteJson(META, Object.assign({}, oldMeta, counts, {
          covers: { ok: covers.ok, failed: covers.failed, at },
          coversAt: at,
          durationMs: Date.now() - startedAt,
        }), 1);
      } catch (e) { console.log('  !! fetch-meta.json 没写进去：' + e.message); }
    }
    emit('done', {
      ...counts,
      detailFailed: oldMeta.detailFailed ?? 0, tokenRecoveries: 0, roleid: oldMeta.roleid || null, covers,
    });
    logSection('done');
    return;
  }

  takeLock();
  console.log('  平台：' + describePlatform());
  console.log('  限速：' + (opts.rate || 7) + ' 次/秒（实测服务端约 7-8/s 上限，撞到限流会自动再降）');
  console.log('  并发：' + concurrency + '；月份 ' + months[0] + ' ~ ' + months[months.length - 1] + '（' + months.length + ' 个）' +
    (opts.fresh ? '；--fresh 不读缓存' : '') + (opts.noCovers ? '；--no-covers' : ''));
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
    console.log('  已有 token，直接开抓（不再截包）');
  }

  emit('phase', { name: 'player' });
  await fetchPlayer();

  const unlockInfo = await saveUnlockMap(opts);

  // ---- 权威分类 + 服务器 TOTAL jubility：rating_info（普通 api，不需要 MITM） ----
  const tagsBefore = await loadSongTags();
  const ratingInfo = await fetchRatingInfo(tagsBefore, meta);
  const tagsInfo = (ratingInfo.ok && ratingInfo.tags)
    ? { file: ratingInfo.tagsFile, tags: ratingInfo.tags, count: ratingInfo.tagCount }
    : tagsBefore;
  // 服务器自己算的 TOTAL jubility 以 rating_info.rating_value 为准
  if (PLAYER_STATS) {
    if (ratingInfo.serverTotal != null) PLAYER_STATS.rating = ratingInfo.serverTotal;
    if (ratingInfo.ratingName) PLAYER_STATS.ratingName = ratingInfo.ratingName;
  }
  if (ratingInfo.serverTotal != null) SERVER_TOTALS.jubility = ratingInfo.serverTotal;

  // ---- scope：tag → 启发式 → common，按「被评估的那一天」算（scope 历史 / scopeNow 当前） ----
  // 分类规则只认 lib/model.mjs（heuristicScope/scopeAt/scopeAtChart/scopeSrcAt），这里只调它
  const scopeAt = makeScopeAt({ meta, tags: tagsInfo.tags });
  const guessAt = makeScopeAt({ meta, tags: null });                 // 只算启发式那一支（不看 tag）
  const nowTs = Math.floor(Date.now() / 1000);
  console.log('  分类来源：' + (tagsInfo.tags
    ? rel(tagsInfo.file || '') + '（' + tagsInfo.count + ' 张）'
    : '没有 song-tags.json，只能用启发式猜（rating_info 通了就会自动生成）'));
  // 缓存报告只读一次：口径过期的条目（缺 segments/timing/exJud 的老缓存）不算命中，
  // 下面 fetchDetails 会按未命中把它们重抓。
  const cacheReport = store.loadDetailsReport(CACHE_DIR);
  emit('cache', {
    msg: 'song-tags ' + (tagsInfo.tags ? tagsInfo.count + ' 张' : '无') +
      '；rating_info ' + (ratingInfo.ok ? 'ok（common ' + ratingInfo.common + ' / pickup ' + ratingInfo.pick + '）' : '失败') +
      '；详情缓存 ' + Object.keys(cacheReport.map).length + ' 条' +
      (cacheReport.stale ? '（' + cacheReport.stale + ' 条缺新字段待重抓）' : ''),
  });

  emit('phase', { name: 'crawl' });
  emit('crawl-start', { months: months.length });
  const raw = await crawlRecords({
    api,
    months,
    type: TYPE,
    // 月度列表缓存：当月 10 分钟、历史月 24 小时（TTL 在 lib/store.mjs 里判）
    cache: {
      read: (yymm) => store.readList(CACHE_DIR, yymm, { fresh: opts.fresh }),
      write: (yymm, data) => store.saveList(CACHE_DIR, yymm, data),
    },
    onProgress: (p) => {
      emit('crawl', p);
      if (!p.cached) console.log('  ' + p.month + '：' + p.records + ' / ' + (p.total || '?') + ' 条（累计 ' + p.cumulative + '）');
    },
    log: LOG,
  });
  console.log('记录合计', raw.length);
  if (!raw.length) throw new Error('没抓到任何记录');

  emit('phase', { name: 'details', total: raw.length });
  const cacheMap = cacheReport.map;
  const cacheTotal = Object.keys(cacheMap).length;
  if (cacheReport.total) {
    console.log('  详情缓存：' + cacheTotal + ' 条' +
      (cacheReport.stale ? '（' + cacheReport.stale + ' 条缺游玩分析字段，按未命中重抓）' : '') +
      (opts.fresh ? '（--fresh：这次不读缓存，抓完照写）' : ''));
  }
  emit('details-start', { total: raw.length, concurrency });
  let detailed = await fetchDetails({
    api,
    records: raw,
    concurrency,
    rate: opts.rate || undefined,
    fresh: opts.fresh,
    cache: cacheMap,
    sleepMs: opts.sleepMs,
    log: LOG,
    rawDump,
    sample: sampleDump,
    onProgress: (p) => {
      emit('details', p);
      if (p.done % 100 === 0 || p.done === p.total) console.log('详情', p.done, '/', p.total);
      if (LOG) LOG.ttyBar(store.humanizeEvent('details', p));    // 非 TTY 不打（函数内部自己判）
    },
  });
  if (LOG) LOG.ttyBarDone();
  try {
    const saved = store.saveDetails(CACHE_DIR, cacheMap);
    console.log('  详情缓存已更新：' + saved.count + ' 条（' + fmtBytes(saved.bytes) + '）');
  } catch (e) { console.log('  !! 详情缓存没写进去：' + e.message); }

  emit('phase', { name: 'repair' });
  detailed = await repairDetails({
    api,
    list: detailed,
    rounds: 3,
    cache: cacheMap,
    log: LOG,
    rawDump,
    sample: sampleDump,
    onProgress: (p) => { if (!p.done) emit('repair', { round: p.round, remaining: p.remaining }); },
  });
  try { store.saveDetails(CACHE_DIR, cacheMap); } catch { /* 缓存写不进去不影响主流程 */ }
  const bad = detailed.filter((r) => r.err && !isEPlay(r) && !isZeroPlay(r));
  console.log('详情失败', bad.length, '过期次数', expired);

  // rating 直接用服务端算好的值（musicDetail.song_score.rating），不在本地复算
  // 0 分记录（未完成/秒退）和 E 级一样都是真实快照的一部分，要保留进 records.json，
  // 但之后 splitEPlays 会把 0 分单独计 zeroPlays，不算成 E 局、也不参与统计。
  const recs = detailed.filter((r) => r.rating != null || isEPlay(r) || isZeroPlay(r)).map((r) => {
    const sid = String(r.songId);
    // 两个 scope：playTime → 历史口径（画曲线）；今天 → 当前口径（best60 / 对账）
    const sc = scopeAt(sid, r.playTime, r.diff);
    const scNow = scopeAt(sid, nowTs, r.diff);
    const guess = guessAt(sid, r.playTime, r.diff);
    const out = {
      // play_record 的唯一 id：增量合并按它去重（同一秒的多局靠它区分）
      ...(r.id != null ? { id: r.id } : {}),
      t: r.playTime, sid, d: r.diff, lv: r.lv, rate: r.musicRate,
      sc: r.score, g: r.grade, name: r.name, rating: r.rating, pic: r.pic || '',
      radar: r.radar || null, notes: r.notes, len: r.length,
      title: (meta[sid] || {}).title || r.name,
      artist: (meta[sid] || {}).artist || r.artist || '',
      scope: sc.scope,              // 按该局游玩日算的历史口径
      scopeNow: scNow.scope,        // 按今天算的当前口径（服务器口径）
      scopeSrc: scNow.scopeSrc,     // 'tag' | 'guess' | 'default'（来源跟日期无关，两个 scope 同一个）
      guessScope: guess.scope,      // 纯启发式口径（不看 tag），留给 model 的 scopeAudit 做对比
    };
    // 判定/模式数据按需带上：接口没给就不写字段，别留一堆 0 让人误会
    if (r.isHard === 1) out.hard = 1;
    if (r.easyMode === 1) out.easy = 1;
    if (r.exScore != null) out.ex = r.exScore;
    // 分段表现 / 判定偏差分布 / 完整 EX 判定（详情里没有的字段就不写）
    for (const field of PLAY_ANALYSIS_FIELDS) if (r[field] != null) out[field] = r[field];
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

  // ---- 增量合并（需求 8）：旧快照一条不丢、本轮覆盖、按 t 排序，原子写 ----
  const prev = store.readJson(RECORDS, []);
  const completeE = new Set((Array.isArray(prev) ? prev : [])
    .filter((r) => r && r.rating != null && (isEPlay(r) || isZeroPlay(r))).map(store.recordKey));
  // 列表就能确认 E 成绩。详情抓取失败时保留旧快照已有的完整记录。
  const mergedOut = store.mergeRecords(prev, recs.filter((r) => r.rating != null || !completeE.has(store.recordKey(r))));
  const all = mergedOut.records;
  // 本轮详情没覆盖到的老局，用 data/raw 的归档补分析字段（旧快照直接升级，不用重抓）
  await restorePlayAnalysis(all);
  const mergeInfo = mergedOut.merged;
  const { records, counts } = summarizeSnapshot(all);
  emit('save', { ...counts, failed: bad.length, merged: mergeInfo });
  store.atomicWriteJson(RECORDS, all);
  console.log('  合并：新增 ' + mergeInfo.added + ' / 更新 ' + mergeInfo.updated +
    ' / 保留 ' + mergeInfo.kept + '（旧快照 ' + mergeInfo.prev + ' 条）');

  // ---- 封面（需求 2 + 7）：模块不在/抛错都不影响主流程 ----
  const covers = await runCovers({ recs: records, meta, opts });
  if (LOG) LOG.ttyBarDone();

  // ---- 曲库补全（--library，默认开；--no-library 关） ----
  let library = null;
  if (opts.library) {
    emit('phase', { name: 'library' });
    try { library = await fetchLibrary(); } catch (e) { console.log('  !! 曲库补全失败（' + e.message + '），不影响本次抓取'); }
  }

  // scopeSrc 分布（§3.4）：记录数 + 谱面数
  const scopeSrcPlays = { tag: 0, guess: 0, default: 0 };
  const chartSrc = new Map();
  for (const r of records) {
    scopeSrcPlays[r.scopeSrc] = (scopeSrcPlays[r.scopeSrc] || 0) + 1;
    const k = r.sid + '_' + r.d;
    if (!chartSrc.has(k)) chartSrc.set(k, r.scopeSrc || 'guess');
  }
  const scopeSrcCharts = { tag: 0, guess: 0, default: 0 };
  for (const v of chartSrc.values()) scopeSrcCharts[v] = (scopeSrcCharts[v] || 0) + 1;

  store.atomicWriteJson(META, {
    fetchedAt: new Date().toISOString(),
    ...counts,
    detailFailed: bad.length,
    tokenRecoveries: expired,
    roleid: ROLEID || null,
    playerName: PLAYER_PROFILE ? PLAYER_PROFILE.name : '',
    playerAvatar: PLAYER_PROFILE ? PLAYER_PROFILE.avatarFile : '',
    // 服务器口径的 TOTAL jubility / 曲库总数（player_info 的 data.rating / data.songNum）。
    // 本地 best60 要和它对账：差得远说明分类口径或记录缺了。
    jubilityServer: SERVER_TOTALS.jubility,
    songNumServer: SERVER_TOTALS.songNum,
    jubilityServerAt: ratingInfo.at || SERVER_TOTALS.at,
    jubilityRank: PLAYER_STATS ? PLAYER_STATS.jubilityRank : null,
    ratingName: PLAYER_STATS ? PLAYER_STATS.ratingName : '',
    // 玩家概览（全网排名 / 拥有歌曲 / 成就 / 徽章 / 等级），给报告「综合能力图谱」用
    player: PLAYER_STATS || null,
    // tag 的来源分布（rating_info 合并 60 张 → {api: 60}）
    tagsFrom: tagsProvenance(tagsInfo.tags),
    library: library ? { songs: library.songs, versions: library.versions, requests: library.requests, at: library.at, file: rel(library.file) } : null,
    fcCount: records.filter((r) => r.fc).length,
    hasJudgments: records.some((r) => r.jud),
    hasDelay: records.filter((r) => r.err != null).length,
    hardPlays: records.filter((r) => r.hard).length,
    easyPlays: records.filter((r) => r.easy).length,
    fcPlays: records.filter((r) => r.fc).length,
    excPlays: records.filter((r) => r.exc).length,
    fastSum: records.reduce((a, r) => a + (r.fast || 0), 0),
    slowSum: records.reduce((a, r) => a + (r.slow || 0), 0),
    // ---- v1.2 新增（契约 §3.4） ----
    scopeSrc: { plays: scopeSrcPlays, charts: scopeSrcCharts },
    scopeTags: tagsInfo.tags ? { count: tagsInfo.count, file: rel(tagsInfo.file), generatedAt: tagsInfo.tags.generatedAt || null } : null,
    concurrency,
    cacheHits: detailed.stats ? detailed.stats.cache : 0,
    covers: covers ? { ok: covers.ok, failed: covers.failed } : { ok: 0, failed: 0, skipped: true },
    merged: mergeInfo,
    months,
    fresh: !!opts.fresh,
    since: opts.since || null,
    durationMs: Date.now() - startedAt,
  }, 1);
  cleanup();
  console.log('已写入', RECORDS, '· 计入统计 ' + counts.records + ' 局 · E ' + counts.ePlays + ' 局 · 0 分 ' + counts.zeroPlays + ' 局（单独计数）· 详情失败 ' + bad.length);
  if (bad.length) console.log('详情失败的记录已跳过，可再跑一次补齐');
  emit('done', {
    ...counts,
    detailFailed: bad.length,
    tokenRecoveries: expired,
    roleid: ROLEID || null,
    cacheHits: detailed.stats ? detailed.stats.cache : 0,
    merged: mergeInfo,
    covers: covers ? { ok: covers.ok, failed: covers.failed } : null,
    elapsedMs: Date.now() - startedAt,
  });
  logSection('done');
}

process.on('uncaughtException', (e) => {
  cleanup();
  console.error('失败：', e && e.message ? e.message : e);
  emit('fatal', { message: e && e.message ? e.message : String(e) });
  logSection('fail');
  process.exit(1);
});

main().then(() => process.exit(0)).catch((e) => {
  cleanup();
  console.error('失败：', e.message);
  emit('fatal', { message: e.message });
  logSection('fail');
  process.exit(1);
});
