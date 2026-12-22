// 音游街 best60 jubility 数据抓取器
// 流程：截 token → 逐月抓游玩记录 → 逐条抓详情拿 rating → 归类 → 写入当前玩家数据包
// 用法：node fetch.mjs            正常抓取（首次需要你在微信里冷启动一次「音游街」）
//       node fetch.mjs --token xxx 用现成 token
//       node fetch.mjs --restore   还原上次没还原完的系统代理后退出
//       node fetch.mjs --ca-only   只做根证书自检
//
// 平台差异全在 lib/ 里：系统代理走 lib/sysproxy.mjs（macOS=networksetup，Windows=注册表 PAC），
// 根证书走 lib/cacert.mjs（macOS=security，Windows=certutil）。本文件只管抓取逻辑。
import fs from 'node:fs';
import os from 'node:os';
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
import { findBrowser } from './lib/browser.mjs';
import { emit as emitProgressEvent } from './lib/progress.mjs';
import { extractProfile } from './lib/player.mjs';
import { splitEPlays } from './lib/model.mjs';
// 抓取核心（月份/列表/详情并发/补抓/scope）在 lib/crawl.mjs，缓存与日志在 lib/store.mjs。
// 这里只留 api() 注入、运行编排和环境状态。
import {
  MONTHS, crawlRecords, fetchDetails, repairDetails,
  makeRawDumper, HARD_MAX_CONCURRENCY,
} from './lib/crawl.mjs';
import * as store from './lib/store.mjs';
import { backfillPlayAnalysis } from './lib/ex-judgments.mjs';
import { makeThrottle } from './lib/log-throttle.mjs';
import { summarizeAuthExchange, redactObject } from './lib/auth-meta.mjs';
import { parseJsonLossless } from './lib/lossless-json.mjs';
import {
  BUNDLE_FORMAT, BUNDLE_VERSION, buildSpecRecord, buildPlayerSnapshot, mergeSpecRecords,
  bundleSummary, validateBundle,
} from './lib/bundle.mjs';
import * as profiles from './lib/profile-store.mjs';
import { prepareAvatarUpload } from './lib/uploader.mjs';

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
const AUTO_META = path.join(HERE, 'data', 'songs-meta.auto.json');  // 只补缺失的曲目
const FIRST_MONTH = '202511';                        // 本项目第一份快照所在的月份
const DEFAULT_CONCURRENCY = 50;                      // --concurrency 默认值：50 起步，服务端一有压力就自适应降半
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
    concurrency: 0, rate: 0, cooldown: 5, fresh: false, since: '', sleepMs: 0,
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
      case '--since': o.since = val(); break;
      case '--sleep': o.sleepMs = Math.max(0, Number(val()) || 0); break;
      case '--no-open': case '--fetch-only': break;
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
    '  --backfill-analysis  从 data/raw 的详情归档给已有记录补 segments/timing/exJud，不联网',
    '  --sleep <ms>      每抓完一条详情睡这么多毫秒（默认 0，不睡）',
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
let roleLocked = false;                         // 本次抓取已确定 roleid 后锁定，防止抓到一半混入其他玩家
const NO_LOGIN = process.env.YYJ_NO_LOGIN === '1'; // 无人值守模式：token 失效就直接失败，绝不启动微信抓包/代理
let lastTrafficRoleid = '';                     // 最近一次请求流量里的 roleid（用于校验热加载 token 是否同一玩家）
if (process.env.YYJ_ROLEID && /^[0-9]{1,20}$/.test(String(process.env.YYJ_ROLEID))) ROLEID = String(process.env.YYJ_ROLEID);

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

// 登录接口结构脱敏归档：确认有没有 refresh_token / expires_in / 可重放字段。
// 只写字段名、类型、长度、脱敏指纹与过期数值；任何 token/code/openid 的值不落盘。
function archiveAuthMeta(ev) {
  try {
    if (!ev || !ev.text) return;
    const isLogin = /access_token|refresh_token|expires_in/.test(ev.text) || /token|login/i.test(String(ev.action || '')) || /token|login/i.test(String(ev.url || ''));
    if (!isLogin) return;
    const summary = summarizeAuthExchange(ev);
    const dir = path.join(STATE_DIR, 'login-meta');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = summary.at.replace(/[:.]/g, '-');
    const file = path.join(dir, 'login-' + stamp + '.json');
    fs.writeFileSync(file, JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(summary, null, 2));
    console.log('  登录接口结构（已脱敏）：' + rel(file));
  } catch (e) { console.error('登录接口结构记录失败：' + (e && e.message)); }
}

// 接口审计（仅 YYJ_API_AUDIT=1）：记录小程序启动/抓取期间每个 wamusic API 的 action、
// 请求字段（脱敏）与响应结构（脱敏），用来寻找「不带 roleid 就能拿角色列表」的接口。
let apiAuditFile = null;
function auditApi(ev) {
  if (process.env.YYJ_API_AUDIT !== '1' || !ev || ev.host !== HOST || !ev.reqBody) return;
  try {
    let req; try { req = parseJsonLossless(ev.reqBody); } catch { return; }
    if (!req || !req.action) return;
    const dir = path.join(STATE_DIR, 'api-audit');
    fs.mkdirSync(dir, { recursive: true });
    if (!apiAuditFile) apiAuditFile = path.join(dir, 'audit-' + new Date().toISOString().replace(/[:.]/g, '-') + '.ndjson');
    const row = { at: new Date().toISOString(), action: String(req.action), status: ev.status ?? null, request: redactObject(req) };
    if (ev.text) {
      try {
        const res = parseJsonLossless(ev.text);
        row.response = redactObject(res);
      } catch { row.response = { __nonJsonLen: String(ev.text).length }; }
    }
    fs.appendFileSync(apiAuditFile, JSON.stringify(row) + '\n');
    if (/role|account|user|player/i.test(String(req.action))) console.log('  接口审计：' + req.action + '（结构已脱敏）');
  } catch { /* 审计失败不影响抓取 */ }
}

// 仅 YYJ_API_AUDIT=1：缓存被清空后小程序会重新拉取 wx133c9dfee00bbfec 的脚本资源，
// 把 servicewechat.com 下的 JS/JSON 响应留档，供搜索角色/登录接口名（不改变原响应）。
function auditWechatResource(ev) {
  if (process.env.YYJ_API_AUDIT !== '1' || !ev || !ev.host || !/servicewechat\.com$/i.test(ev.host) || ev.status !== 200 || !ev.text) return;
  try {
    const p = String(ev.url || '').split('?')[0];
    if (!/wx133c9dfee00bbfec/.test(p) || !/\.(js|json)$/i.test(p)) return;
    const buf = Buffer.from(ev.text, 'utf8');
    if (!buf.length || buf.length > 25 * 1024 * 1024) return;
    const dir = path.join(STATE_DIR, 'api-audit', 'wechat');
    fs.mkdirSync(dir, { recursive: true });
    const safe = p.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '').slice(0, 160) || 'resource.txt';
    fs.writeFileSync(path.join(dir, safe), buf);
    console.log('  小程序资源审计：' + ev.host + p + '（' + buf.length + ' 字节）');
  } catch { /* 审计失败不影响抓取 */ }
}

async function ensureProxy() {
  if (proxyStarted && proxy) return proxy;
  proxy = new MitmProxy({ port: MITM_PORT, certDir: CERT_DIR, upstream: UPSTREAM });
  proxy.on('body', archiveAuthMeta);
  proxy.on('body', auditApi);
  proxy.on('body', auditWechatResource);
  proxy.on('token', (t) => {
    // 抓取途中如果另一个玩家的微信也在发请求，它的新 token 不能替换当前会话的 token
    if (roleLocked && lastTrafficRoleid && lastTrafficRoleid !== ROLEID) {
      if (process.env.YYJ_DEBUG === '1') process.stderr.write('[token] 忽略其他玩家的 token（流量 roleid=' + lastTrafficRoleid + '，当前=' + ROLEID + '）\n');
      return;
    }
    pendingToken = t; pendingAt = Date.now();
    saveTokenStore(t, ROLEID);
    if (!session) session = { token: t };
  });
  proxy.on('roleid', (r) => {
    if (!r) return;
    lastTrafficRoleid = r;
    if (roleLocked) {
      if (r !== ROLEID) console.log('  !! 检测到其他玩家的请求流量（roleid ' + r + '），本次抓取仍锁定玩家 ' + ROLEID + '，不会混入');
      return;
    }
    // 同一台电脑可能换不同玩家的微信账号：等待登录态阶段以实时流量里的 roleid 为准。
    if (r !== ROLEID) {
      const had = !!ROLEID;
      ROLEID = r;
      console.log(had ? '  已切换当前 roleid' : '  已从抓包里取到 roleid', r); emit('roleid', { roleid: r });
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
  console.log('  浏览器：' + (findBrowser() || '未找到'));
  console.log('  微信进程：' + wechatRunning());
  try {
    const role = profiles.readActiveRoleid(STATE_DIR);
    const ps = role ? profiles.readProfileState(STATE_DIR, role) : null;
    if (ps && ps.bundleFile) {
      console.log('  玩家数据包：' + role + '（' + (ps.playerName || '未命名') + '）· 计入统计 ' + (ps.records || 0) + ' 局 / E ' + (ps.ePlays || 0) + ' / 0 分 ' + (ps.zeroPlays || 0) +
        ' · ' + (ps.charts || 0) + ' 谱面 / ' + (ps.days || 0) + ' 天' + (ps.first && ps.last ? '（' + ps.first + ' ~ ' + ps.last + '）' : ''));
      const all = profiles.listProfiles(STATE_DIR);
      if (all.length > 1) console.log('  本机角色：' + all.map((x) => x.roleid + (x.name ? '（' + x.name + '）' : '')).join('、'));
    } else {
      const m = snapshotCounts(JSON.parse(fs.readFileSync(META, 'utf8')));
      console.log('  数据快照：' + m.records + ' 条 / ' + m.charts + ' 谱面 / ' + m.days + ' 个游玩日'
        + (m.ePlays == null ? '' : ' · E ' + m.ePlays + ' 局 / 0 分 ' + (m.zeroPlays ?? 0) + ' 局另计')
        + (m.first && m.last ? '（' + m.first + ' ~ ' + m.last + '）' : ''));
    }
  } catch {
    console.log('  数据快照：还没有玩家数据包或 data/fetch-meta.json');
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
  const jub = firstNum(fm.jubilityServer, ps.rating, pj.rating, norm.rating);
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
    wechat: wechatRunning(),
    data: null,
    activeRoleid: null,
    profiles: [],
  };
  try {
    out.profiles = profiles.listProfiles(STATE_DIR).map(({ bundle, ...rest }) => rest);
    out.activeRoleid = profiles.readActiveRoleid(STATE_DIR);
  } catch { /* 没有 profiles 就是空 */ }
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
  let gotBundle = false;
  try {
    const ps = out.activeRoleid ? profiles.readProfileState(STATE_DIR, out.activeRoleid) : null;
    const activeBundle = out.activeRoleid ? path.join(profiles.profileDir(STATE_DIR, out.activeRoleid), profiles.bundleName(out.activeRoleid)) : '';
    if (ps && (ps.bundleFile || (activeBundle && fs.existsSync(activeBundle)))) {
      out.data = {
        records: Number(ps.records) || 0, totalRecords: Number(ps.totalRecords) || 0,
        ePlays: Number(ps.ePlays) || 0, zeroPlays: Number(ps.zeroPlays) || 0,
        charts: Number(ps.charts) || 0, days: Number(ps.days) || 0,
        first: ps.first || '', last: ps.last || '',
        fetchedAt: ps.fetchedAt || ps.updatedAt || '', detailFailed: ps.detailFailed ?? null,
        playerName: ps.playerName || '', roleid: out.activeRoleid, rating: ps.rating ?? null,
      };
      gotBundle = true;
    }
  } catch { /* 回退旧版快照 */ }
  if (!gotBundle) {
    try {
      const m = JSON.parse(fs.readFileSync(META, 'utf8'));
      const stats = snapshotCounts(m);
      out.data = {
        records: stats.records, ePlays: stats.ePlays, zeroPlays: stats.zeroPlays ?? 0, charts: stats.charts, days: stats.days,
        first: stats.first, last: stats.last,
        fetchedAt: m.fetchedAt || '', detailFailed: m.detailFailed ?? null,
      };
    } catch {}
  }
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
    if (NO_LOGIN) throw new Error('token 已失效，且当前是无人值守模式（YYJ_NO_LOGIN=1），不启动微信抓包登录');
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
const rawDetailsDir = path.join(STATE_DIR, 'raw');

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
    // 429/503 直接交回调用方按「限流/繁忙」退避（详情阶段会走全局 rate gate，而不是这里盲重试）
    if (r.status === 429) return { ok: false, message: '请求太快了（HTTP 429）' };
    if (r.status === 503) return { ok: false, message: '服务繁忙（HTTP 503）' };
    if (r.status !== 200) { await sleep(400); continue; }
    let j;
    try { j = parseJsonLossless(r.text); } catch { await sleep(300); continue; }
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

// 取头像原始字节（http/https 或 data URI），不落旧版的 data/avatar.* 全局文件
async function fetchAvatarSource(url) {
  if (/^data:image\//i.test(url)) {
    const m = url.match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
    if (!m) throw new Error('头像 data URI 无法解析');
    return { data: Buffer.from(m[2], 'base64'), type: 'image/' + m[1] };
  }
  return getBinary(url);
}

// 把下载到的头像字节（可能是 JPG/WebP/APNG/超限 PNG）转成规范要求的静态 PNG
async function convertAvatarBytes(data, type) {
  const ext = avatarExt(data, type);
  if (!ext) throw new Error('头像格式不认识（' + (type || '?') + '）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-avatar-src-'));
  try {
    fs.writeFileSync(path.join(tmp, 'avatar' + ext), data);
    const prep = prepareAvatarUpload(tmp);
    if (!prep) return null;
    const buf = prep.body;
    try { prep.cleanup && prep.cleanup(); } catch {}
    return buf;
  } finally {
    try {
      const abs = path.resolve(tmp);
      if (abs.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(abs).startsWith('yyj-avatar-src-')) {
        fs.rmSync(abs, { recursive: true, force: true });
      }
    } catch { /* 临时目录清不掉不影响 */ }
  }
}

// 新规范玩家同步：player_info 每次一次，rank_role / music_map 可选各一次，头像单独下载转 PNG。
// 返回 { player: {fetchedAt, normalized白名单}, avatarPng: Buffer|null }；player_info 失败返回 null（不写空档案）。
async function fetchPlayer() {
  let j;
  try {
    j = await api('player_info', { playerId: 0 }, 5);
  } catch (e) {
    console.log('  !! 玩家资料没取到：' + ((e && e.message) || e));
    return null;
  }
  if (!j || j.ok === false) {
    console.log('  !! 玩家资料没取到：' + String((j && j.message) || 'player_info 返回失败'));
    return null;
  }
  const p = extractProfile(j, ROLEID);
  const extras = {};
  const rankRole = await optionalInfo('rank_role');
  if (rankRole) extras.rankRole = rankRole;
  const musicMap = await optionalInfo('music_map');
  if (musicMap) extras.musicMap = musicMap;
  let normalized = null;
  try {
    const mod = await import('./lib/player-profile.mjs');
    const base = mod.normalizePlayer(j);
    normalized = base ? mod.mergeExtras(base, extras) : null;
  } catch { normalized = null; }
  if (!normalized) normalized = {};
  if (!normalized.name) normalized.name = p.name || (ROLEID ? '玩家 ' + ROLEID : '音游街玩家');
  const player = buildPlayerSnapshot(normalized, new Date().toISOString());
  if (!player) throw new Error('玩家资料缺少有效昵称，无法写入 bundle');
  let avatarPng = null;
  if (p.avatarUrl) {
    try {
      const got = await fetchAvatarSource(p.avatarUrl);
      avatarPng = await convertAvatarBytes(got.data, got.type);
      if (avatarPng) console.log('  头像已获取并转为静态 PNG（' + fmtBytes(avatarPng.length) + '）');
      else console.log('  !! 头像无法转成合规的静态 PNG，已跳过（下次同步会重试）');
    } catch (e) {
      console.log('  !! 头像没取到/转换失败（' + e.message + '），跳过');
    }
  }
  emit('player', {
    name: player.normalized.name, hasAvatar: !!avatarPng,
    jubility: player.normalized.rating ?? null, songNum: player.normalized.songs ?? null, lv: player.normalized.lv ?? null,
  });
  return { player, avatarPng };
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
  else if (process.env.YYJ_TOKEN) {
    session = { token: String(process.env.YYJ_TOKEN) };
    console.log('  用 YYJ_TOKEN 环境变量里的 token 直接开抓（无人值守模式，无系统代理）');
  } else if (process.env.YYJ_FORCE_LOGIN !== '1') {
    const cached = freshToken(10 * 60 * 1000);
    if (cached) {
      session = { token: cached };
      console.log('  用 token-store 里的新鲜 token 直接开抓（' + Math.round((Date.now() - pendingAt) / 1000) + ' 秒前抓到的）');
    }
  }
  if (process.env.YYJ_IGNORE_CACHED_TOKEN === '1') {
    // 调试/审计用：忽略 token-store 里已有的 token，必须从本轮微信流量里重新截到一个新 token
    try {
      const st = JSON.parse(fs.readFileSync(TOKEN_STORE, 'utf8'));
      if (st && st.latest && st.latest.token) badTokens.add(st.latest.token);
    } catch {}
    pendingToken = null; pendingAt = 0;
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
    concurrency, months: months.length, fresh: !!opts.fresh,
  });

  takeLock();
  console.log('  平台：' + describePlatform());
  console.log('  限速：' + (opts.rate || 7) + ' 次/秒（实测服务端约 7-8/s 上限，撞到限流会自动再降）');
  console.log('  并发：' + concurrency + '；月份 ' + months[0] + ' ~ ' + months[months.length - 1] + '（' + months.length + ' 个）' +
    (opts.fresh ? '；--fresh 不读缓存' : ''));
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

  if (!ROLEID || !/^[0-9]{1,20}$/.test(String(ROLEID))) {
    throw new Error('没有拿到当前玩家的 roleid，无法建立独立的玩家目录；请在微信里重新进入「音游街」后再试');
  }
  ROLEID = String(ROLEID);
  roleLocked = true;   // 本次数据包归属已确定：后续热加载只接受同一玩家的 token
  emit('phase', { name: 'player' });
  const playerRes = await fetchPlayer();
  const prof = profiles.openProfile(STATE_DIR, ROLEID);
  console.log('  当前玩家目录：' + rel(prof.dir));
  const prevBundle = profiles.readBundleFile(prof.bundleFile);
  const prevOk = prevBundle && prevBundle.format === BUNDLE_FORMAT && prevBundle.version === BUNDLE_VERSION && prevBundle.roleid === ROLEID;
  const prev = prevOk ? prevBundle : null;

  let player = (playerRes && playerRes.player) || (prev && prev.player) || null;
  if (!player) console.log('  !! 没有可用的玩家资料：本次 bundle 将只有游玩记录；下次同步成功获取资料后再补上');
  let avatarPng = (playerRes && playerRes.avatarPng) || null;
  if (!avatarPng && prev && typeof prev.avatarPngBase64 === 'string') {
    try { avatarPng = Buffer.from(prev.avatarPngBase64, 'base64'); } catch { avatarPng = null; }
  }
  if (avatarPng) {
    try {
      const tmp = prof.avatarFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, avatarPng, { mode: 0o644 });
      fs.renameSync(tmp, prof.avatarFile);
    } catch (e) { console.log('  !! avatar.png 写入失败：' + e.message); }
  }

  // 仅从本地曲库补全曲名和艺术家。
  const localMeta = loadSongsMeta();
  // 原始详情归档默认关（规范不要求）；显式 YYJ_KEEP_RAW=1 时才写到该角色目录的 raw/ 供调试/补档
  const rawDump = process.env.YYJ_KEEP_RAW === '1'
    ? makeRawDumper({ dir: path.join(prof.dir, 'raw'), enabled: true, log: (s) => console.log(s) })
    : null;
  // 详情/月度缓存都在该角色自己的目录下：不会和电脑上其他玩家的缓存/快照混在一起
  const cacheReport = store.loadDetailsReport(prof.cacheDir);
  emit('cache', { msg: '详情缓存 ' + Object.keys(cacheReport.map).length + ' 条' + (cacheReport.stale ? '（' + cacheReport.stale + ' 条口径过期待重抓）' : '') });

  emit('phase', { name: 'crawl' });
  emit('crawl-start', { months: months.length });
  const monthState = {};
  const raw = await crawlRecords({
    api, months, type: TYPE,
    cache: {
      read: (yymm) => store.readList(prof.cacheDir, yymm, { fresh: opts.fresh }),
      write: (yymm, data) => { store.saveList(prof.cacheDir, yymm, data); monthState[yymm] = { complete: true, total: Number(data.total) || (data.items ? data.items.length : 0) }; },
    },
    // 月度列表也按同一安全速率翻页（默认 7/s → 143ms），避免一开始就把 IP 额度打满
    sleepMs: Math.max(80, Math.round(1000 / (opts.rate || 7))),
    onProgress: (p) => {
      monthState[p.month] = { complete: true, total: Number(p.total) || Number(p.records) || 0 };
      emit('crawl', p);
      console.log('  ' + p.month + '：' + p.records + ' / ' + (p.total || '?') + ' 条（累计 ' + p.cumulative + '）' + (p.cached ? '［缓存］' : ''));
    },
    log: LOG,
  });
  console.log('记录合计', raw.length);

  const detailedTotal = raw.length;
  let detailed = [];
  const cacheMap = cacheReport.map;
  if (detailedTotal > 0) {
    emit('phase', { name: 'details', total: detailedTotal });
    emit('details-start', { total: detailedTotal, concurrency });
    detailed = await fetchDetails({
      api, records: raw, concurrency, rate: opts.rate || undefined, fresh: opts.fresh,
      cache: cacheMap, sleepMs: opts.sleepMs, log: LOG,
      rawDump, sample: null,
      onProgress: (p) => {
        emit('details', p);
        if (p.done % 100 === 0 || p.done === p.total) console.log('详情', p.done, '/', p.total);
        if (LOG) LOG.ttyBar(store.humanizeEvent('details', p));
      },
    });
    if (LOG) LOG.ttyBarDone();
    try {
      const saved = store.saveDetails(prof.cacheDir, cacheMap);
      console.log('  详情缓存已更新：' + saved.count + ' 条（' + fmtBytes(saved.bytes) + '）');
    } catch (e) { console.log('  !! 详情缓存没写进去：' + e.message); }
    emit('phase', { name: 'repair' });
    detailed = await repairDetails({
      api, list: detailed, rounds: 3, cache: cacheMap, log: LOG,
      sleepMs: Math.max(100, Math.round(1000 / (opts.rate || 7))),
      rawDump, sample: null,
      onProgress: (p) => { if (!p.done) emit('repair', { round: p.round, remaining: p.remaining }); },
    });
    try { store.saveDetails(prof.cacheDir, cacheMap); } catch { /* 缓存写不进去不影响主流程 */ }
  }
  const bad = detailed.filter((r) => r.err);
  console.log('详情失败', bad.length, '过期次数', expired);

  // 详情合并对象 → 规范记录（核对 songId/基础难度/普通分/评级；缺必需字段或冲突的留在待补队列）
  const fresh = [];
  const pending = [];
  for (const r of detailed) {
    if (r.err) { pending.push({ id: String(r.id ?? ''), playTime: r.playTime ?? null, reason: '详情失败' }); continue; }
    const sid = String(r.songId ?? '');
    const me = localMeta[sid] || {};
    const built = buildSpecRecord({ ...r, specTitle: me.title || r.title || r.name || '', specArtist: me.artist || r.artist || '' });
    if (built.record) fresh.push(built.record);
    else {
      pending.push({ id: String(r.id ?? ''), playTime: r.playTime ?? null, reason: built.reason });
      if (pending.length <= 8) console.log('  !! 第 ' + (pending.length) + ' 条不合格，留在待补队列：' + built.reason);
    }
  }
  if (pending.length > 8) console.log('  ... 共 ' + pending.length + ' 条留在待补队列');

  // 完整记录只写入数据包，避免进度管道截断 done 事件或把玩家明细写入日志。
  const { records: mergedRecords, ...merged } = mergeSpecRecords(prev ? prev.records : [], fresh, { source: profiles.SOURCE, roleid: ROLEID });
  const nowIso = new Date().toISOString();
  const bundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    source: profiles.SOURCE,
    roleid: ROLEID,
    fetchedAt: nowIso,
    exportedAt: nowIso,
    player: player || null,
    ...(avatarPng ? { avatarPngBase64: avatarPng.toString('base64') } : {}),
    records: mergedRecords,
  };
  validateBundle(bundle);
  store.atomicWriteJson(prof.bundleFile, bundle);
  profiles.writeActiveProfile(STATE_DIR, ROLEID);
  const bs = bundleSummary(bundle);
  const summary = {
    records: bs.active, totalRecords: bs.records,
    ePlays: bs.ePlays, zeroPlays: bs.zeroPlays,
    charts: bs.charts, days: bs.days, first: bs.first, last: bs.last,
  };
  try {
    // 待补/待核查队列留在该角色目录本地，下一次同步会按复合键重试并自动落盘
    store.atomicWriteJson(path.join(prof.dir, 'pending.json'), pending.slice(0, 50000), 1);
  } catch (e) { console.log('  !! pending.json 写入失败：' + e.message); }
  try {
    profiles.writeProfileState(prof, {
      ...summary, playerName: player && player.normalized ? player.normalized.name : '',
      rating: player && player.normalized && typeof player.normalized.rating === 'number' ? player.normalized.rating : null,
      months: monthState, pendingDetailCount: pending.length, pendingUploadCount: merged.added + merged.updated,
      detailFailed: bad.length, conflicts: merged.conflicts,
      bundleFile: path.basename(prof.bundleFile), bundleBytes: fs.statSync(prof.bundleFile).size,
      fetchedAt: nowIso,
    });
  } catch (e) { console.log('  !! state.json 写入失败：' + e.message); }
  emit('save', { ...summary, failed: bad.length, merged });
  cleanup();
  const bundleBytes = (() => { try { return fs.statSync(prof.bundleFile).size; } catch { return 0; } })();
  console.log('已写入单文件数据包：' + prof.bundleFile + '（' + fmtBytes(bundleBytes) + '；玩家 ' + (player && player.normalized ? player.normalized.name : '未获取') + '；共 ' + bs.records + ' 局）');
  console.log('  合并：新增 ' + merged.added + ' / 更新 ' + merged.updated + ' / 保留 ' + merged.kept + ' / 冲突 ' + merged.conflicts + '（旧 bundle ' + merged.prev + ' 条）' +
    '；计入统计 ' + summary.records + ' 局 · E ' + summary.ePlays + ' 局 · 0 分 ' + summary.zeroPlays + ' 局另计');
  if (pending.length) console.log('  待补/待核查 ' + pending.length + ' 条未写入本次 bundle（详情缺失或字段冲突），下次同步会自动重试');
  emit('done', {
    ...summary,
    detailFailed: bad.length, pendingRecords: pending.length,
    tokenRecoveries: expired, roleid: ROLEID,
    playerName: player && player.normalized ? player.normalized.name : '',
    cacheHits: detailed.stats ? detailed.stats.cache : 0,
    merged, bundleFile: prof.bundleFile, elapsedMs: Date.now() - startedAt,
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
