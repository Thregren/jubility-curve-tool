#!/usr/bin/env node
// capture.mjs —— 截微信小程序的包，找出 COMMON / PICK UP 的**真实分类**
//
// 背景：fetch.mjs 原来按 data/songs-meta.json 的 gen（世代）+ unlock（解禁标签）猜分类，
// 还带一个 2026-06-30 分界日。猜错了 → best60 的两个榜池装错歌 → jubility 合计跟着错。
// 权威口径在游戏/小程序那边，所以这里不猜：临时接管系统代理 + MITM，把小程序发出的
// 每个接口响应**原样落盘**，再从里面把「曲目 id → 分类」的字段认出来，落成 data/song-tags.json。
//
// 用法：
//   node capture.mjs                                     抓 300 秒（边抓边落盘）
//   node capture.mjs --seconds 600                       多翻一会儿
//   node capture.mjs --proxy http                        小程序不认 PAC 时换 HTTP 代理
//   node capture.mjs --analyze                           分析最近一次抓包
//   node capture.mjs --analyze <目录>                     分析指定目录
//   node capture.mjs --analyze --field musicType --map "1=common,2=pick" --write
//   node capture.mjs --analyze --auto --write            让工具自己判（会打印判断依据）
//
// 产物（都含登录态，别外传，抓完可删）：data/capture/<时间>/{bodies,requests}.ndjson + run.json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const HERE = import.meta.dirname;
const DATA = path.join(HERE, 'data');
const CAP_ROOT = path.join(DATA, 'capture');
const CERT_DIR = process.env.YYJ_CERT_DIR || path.join(HERE, 'certs');
const RECORDS = path.join(DATA, 'records.json');
const SONGS = path.join(DATA, 'songs-meta.json');
const TAGS = path.join(DATA, 'song-tags.json');
const STATE_BACKUP = path.join(DATA, '.sysproxy-backup.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const loadJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const stamp = (d = new Date()) => {
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' +
    p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
};

// ---------------------------------------------------------------- 参数
function parseArgs(argv) {
  const o = {
    seconds: 300, mitmPort: 8899, pacPort: 45931, proxyMode: 'pac', out: '', analyze: undefined,
    field: '', map: '', write: false, auto: false, fromPools: false, hosts: '', noCa: false, noSysproxy: false, verbose: false,
    maxBytes: 8 * 1024 * 1024, maxCaptureMB: 400, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const next = () => (inline != null ? inline : (argv[++i] || ''));
    switch (key) {
      case '--seconds': case '-s': o.seconds = Math.max(10, Number(next()) || 300); break;
      case '--port': o.mitmPort = Number(next()) || 8899; break;
      case '--pac-port': o.pacPort = Number(next()) || 45931; break;
      case '--proxy': o.proxyMode = /^http$/i.test(next()) ? 'http' : 'pac'; break;
      case '--out': o.out = next(); break;
      case '--analyze': o.analyze = inline != null ? inline : (argv[i + 1] && !argv[i + 1].startsWith('--') && fs.existsSync(argv[i + 1]) ? argv[++i] : ''); break;
      case '--field': o.field = next(); break;
      case '--map': o.map = next(); break;
      case '--write': o.write = true; break;
      case '--auto': o.auto = true; break;
      case '--from-pools': o.fromPools = true; break;
      case '--hosts': o.hosts = next(); break;
      case '--no-ca': o.noCa = true; break;
      case '--no-sysproxy': o.noSysproxy = true; break;
      case '--verbose': o.verbose = true; break;
      case '--max-capture-mb': o.maxCaptureMB = Number(next()) || 400; break;
      case '--help': case '-h': o.help = true; break;
      default: break;
    }
  }
  return o;
}

function printHelp() {
  console.log(`
capture.mjs —— 截微信小程序的包，找 COMMON / PICK UP 的真实分类

  node capture.mjs [--seconds 300] [--proxy pac|http] [--hosts '*.wahlap.net,别的域名']
      接管系统代理并起 MITM（默认 8899），把小程序里每个接口响应落盘到 data/capture/<时间>/。
      抓的过程中请在微信里：①「音游街」→ 音乐魔方曲目列表从头滚到底；
      ② 进 jubility / 排行榜 / 我的成绩页；③ 点开 2-3 首曲子详情；④ 有分析/排行入口也点一遍。

  node capture.mjs --analyze [目录]
      分析抓包：列出「曲目对象」里所有字段与取值分布、所有像「30 首一组榜池」的数组。

  node capture.mjs --analyze --field <字段名> --map "取值=common,取值=pick" [--write]
      按确认的字段+映射写出 data/song-tags.json（fetch.mjs 会优先用它）。

  node capture.mjs --analyze --auto [--write]
      工具自己从候选里挑字段和方向（会打印依据）。

  node capture.mjs --analyze --from-pools [--write]
      直接用小程序自己算 best30 的那两个数组（COMMON / PICK UP 各一组）落盘，
      只覆盖出现在榜池里的曲目；和 --field 一起用时逐曲字段优先、榜池补空缺。

其它：--no-ca 跳过根证书检查；--max-capture-mb 限制落盘总量（默认 400）。
`);
}

function latestRun() {
  try {
    const dirs = fs.readdirSync(CAP_ROOT).filter((d) => fs.statSync(path.join(CAP_ROOT, d)).isDirectory()).sort();
    return dirs.length ? path.join(CAP_ROOT, dirs[dirs.length - 1]) : '';
  } catch { return ''; }
}

// ---------------------------------------------------------------- 抓包
async function capture(opts) {
  // 拦截范围必须在 import lib/proxy.mjs 之前定好（它在模块加载时读 env）
  const hosts = (opts.hosts || 'wamusic.wahlap.net,platform.wahlap.net,*.wahlap.net')
    .split(',').map((s) => s.trim()).filter(Boolean);
  process.env.YYJ_INTERCEPT = hosts.join(',');

  const log = (s) => console.log(s);
  const runDir = opts.out ? path.resolve(opts.out) : path.join(CAP_ROOT, stamp());
  fs.mkdirSync(runDir, { recursive: true });
  const bodiesFile = path.join(runDir, 'bodies.ndjson');
  const reqFile = path.join(runDir, 'requests.ndjson');
  fs.writeFileSync(bodiesFile, '');
  fs.writeFileSync(reqFile, '');

  log('=== 截包：抓 COMMON / PICK UP 分类 ===');
  log('  落盘目录：' + path.relative(HERE, runDir));

  const { ensureCertFiles, certPaths } = await import('./lib/certgen.mjs');
  ensureCertFiles(CERT_DIR, { force: false, log });
  const paths = certPaths(CERT_DIR);
  const x509 = await import('./lib/x509.mjs');           // 同步使用，别在 Proxy 里 await
  const caPrivate = crypto.createPrivateKey(fs.readFileSync(paths.caKey, 'utf8'));
  // generateLeaf 要的是 x509.newKey() 那个形状（{privateKey,publicKey,pem}），裸 KeyObject 会炸
  const caObj = {
    cn: process.env.YYJ_CA_CN || 'YYJ Extractor Root CA',
    key: { privateKey: caPrivate, publicKey: crypto.createPublicKey(caPrivate), pem: caPrivate.export({ type: 'pkcs8', format: 'pem' }) },
  };

  if (!opts.noCa) {
    const { createRootCA } = await import('./lib/cacert.mjs');
    const ca = createRootCA({ caFile: paths.ca, probeCert: paths.leaf('wamusic.wahlap.net'), log });
    if (ca.isInstalled()) log('  根证书已在信任区（' + ca.describe() + '）');
    else { ca.ensure(); log('  根证书已装好（' + ca.describe() + '）'); }
  } else {
    log('  已按 --no-ca 跳过根证书检查（小程序可能因证书不受信直接报网络错误）');
  }

  const { createSysProxy } = await import('./lib/sysproxy.mjs');
  const { MitmProxy } = await import('./lib/proxy.mjs');

  // MitmProxy.loadCert 是同步取证书的：用 Proxy 对象给任意主机现签一张（SAN 带 *.wahlap.net）
  const certCache = new Map();
  const certDir = new Proxy({}, {
    get(_t, host) {
      if (typeof host !== 'string') return undefined;
      if (certCache.has(host)) return certCache.get(host);
      let out = null;
      try {
        const crt = paths.leaf(host), key = paths.leafKey(host);
        if (fs.existsSync(crt) && fs.existsSync(key)) {
          out = { crt: fs.readFileSync(crt), key: fs.readFileSync(key) };
        } else {
          const leaf = x509.generateLeaf({ host, hosts: [host, '*.wahlap.net'], ca: caObj });
          fs.writeFileSync(crt, leaf.certPem, { mode: 0o644 });
          fs.writeFileSync(key, leaf.keyPem, { mode: 0o600 });
          out = { crt: leaf.certPem, key: leaf.keyPem };
          console.log('  现签叶子证书 ' + host);
        }
      } catch (e) {
        console.log('  !! 给 ' + host + ' 签证书失败：' + e.message + '（该域名会直通，看不到内容）');
        out = null;
      }
      certCache.set(host, out);
      return out;
    },
  });

  const stat = {
    startedAt: new Date().toISOString(), bodies: 0, bytes: 0, hosts: {}, actions: {},
    sids: new Set(), tokens: 0, roleid: '', truncated: 0, maxed: false, hostsSeen: new Set(),
  };

  // --no-sysproxy：只起本机 MITM，不动系统代理（自测/手动配代理时用）
  const proxy = opts.noSysproxy ? null : createSysProxy({
    mode: opts.proxyMode, mitmPort: opts.mitmPort, pacPort: opts.pacPort,
    upstream: null, backupFile: STATE_BACKUP,
  });
  const mitm = new MitmProxy({ port: opts.mitmPort, certDir, upstream: null });
  const overLimit = () => stat.bytes > opts.maxCaptureMB * 1024 * 1024;

  mitm.on('body', (e) => {
    const text = e.text || '';
    stat.hosts[e.host] = (stat.hosts[e.host] || 0) + 1;
    const actKey = e.action || '(no-action) ' + e.host + String(e.url || '');
    stat.actions[actKey] = (stat.actions[actKey] || 0) + 1;
    try {
      fs.appendFileSync(reqFile, JSON.stringify({
        at: new Date().toISOString(), host: e.host, path: e.url, action: e.action || '',
        reqLen: (e.reqBody || '').length, reqHead: String(e.reqBody || '').slice(0, 400),
      }) + '\n');
    } catch {}
    // 图片/视频/字体这些二进制没必要落盘（一个曲库滚下来能有几十 MB 封面），只统计
    const ct = String(e.contentType || '');
    if (/^(image|video|audio|font)\//i.test(ct)) { stat.binaries = (stat.binaries || 0) + 1; return; }
    if (!text) return;
    if (overLimit()) {
      if (!stat.maxed) { stat.maxed = true; console.log('  !! 落盘总量超过 --maxCaptureMB，后面只统计不写盘'); }
      return;
    }
    const cut = text.length > opts.maxBytes ? text.slice(0, opts.maxBytes) : text;
    if (cut.length !== text.length) stat.truncated++;
    try {
      fs.appendFileSync(bodiesFile, JSON.stringify({
        at: new Date().toISOString(), host: e.host, path: e.url, action: e.action || '',
        status: e.status, len: text.length, truncated: cut.length !== text.length, text: cut,
      }) + '\n');
      stat.bodies++;
      stat.bytes += cut.length;
    } catch {}
    for (const m of text.matchAll(/"(?:songId|musicId|song_id)"\s*:\s*"?(\d{5,10})/g)) stat.sids.add(m[1]);
  });
  mitm.on('token', () => { stat.tokens++; });
  mitm.on('body', (e) => {
    // player_info 里的 rating 就是服务器算出来的 TOTAL jubility —— 拿来对账最有说服力
    if (!/player_info|"rating"\s*:/.test(String(e.text || ''))) return;
    try {
      const o = JSON.parse(e.text);
      const d = o && o.data;
      if (d && typeof d.rating === 'number') {
        stat.jubilityServer = d.rating;
        stat.jubilityServerAt = new Date().toISOString();
        console.log('  拿到服务器 jubility：' + d.rating + '（用来核对我们本地算的 best60 合计）');
      }
      if (d && typeof d.songNum === 'number') stat.songNumServer = d.songNum;
    } catch {}
  });
  mitm.on('roleid', (r) => { if (r) stat.roleid = r; });
  mitm.on('connect', (h) => { stat.hostsSeen.add(h); if (opts.verbose) console.log('  连接 ' + h); });

  let applied = false;
  let stopping = false;

  function writeRunJson() {
    try {
      fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
        startedAt: stat.startedAt, endedAt: new Date().toISOString(), seconds: opts.seconds,
        intercepted: hosts, hostsSeen: [...stat.hostsSeen].sort(), hosts: stat.hosts,
        actions: stat.actions, bodies: stat.bodies, bytes: stat.bytes, songIds: stat.sids.size,
        tokenSeen: stat.tokens > 0, roleid: stat.roleid, truncatedBodies: stat.truncated,
        jubilityServer: stat.jubilityServer || null, songNumServer: stat.songNumServer || null,
      }, null, 1));
    } catch {}
  }
  function restore() {
    try { mitm.stop(); } catch {}
    if (applied && proxy) {
      try { proxy.release(); console.log('  已还原系统代理'); } catch (e) { console.error('  !! ' + e.message); }
      applied = false;
    }
  }
  const bye = (code) => {
    if (stopping) return;
    stopping = true;
    restore();
    writeRunJson();
    finishHint(runDir);
    process.exit(code);
  };
  process.on('SIGINT', () => bye(130));
  process.on('SIGTERM', () => bye(143));
  process.on('exit', () => { if (!stopping) restore(); });

  if (proxy) {
    await proxy.capture();
    applied = true;
    console.log('  改动的网络服务：' + (proxy.targets || []).join('、'));
  } else {
    console.log('  --no-sysproxy：只起本机 MITM 127.0.0.1:' + opts.mitmPort + '，系统代理没动');
  }
  await mitm.start();
  if (process.platform === 'darwin') {
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('pgrep', ['-x', 'WeChat'], { stdio: 'ignore' });
    } catch {
      console.log('  ⚠ 没看到微信在跑 —— 截包靠微信里的小程序发包，先把微信打开。');
    }
  }
  console.log('');
  console.log('>>> 现在请在微信里按顺序操作（最多 ' + opts.seconds + ' 秒，Ctrl-C 可提前结束）<<<');
  console.log('  ① 打开小程序「音游街」→「音乐魔方」曲目列表，从一个 tab 滚到最后一个 tab');
  console.log('  ② 回「我的」/ 成绩页，看 jubility（总分/评级）那块，找有没有两个榜池的列表');
  console.log('  ③ 随便点开 2-3 首曲子详情（详情里有 pic / song_score）');
  console.log('  ④ 小程序里如果有「排行榜 / 数据分析」入口，也进去点一遍');
  console.log('');

  const t0 = Date.now();
  let lastTick = 0;
  while (!stopping && Date.now() - t0 < opts.seconds * 1000) {
    await sleep(300);
    const now = Date.now();
    if (now - lastTick > 3000) {
      lastTick = now;
      const left = Math.max(0, Math.round((opts.seconds * 1000 - (now - t0)) / 1000));
      const acts = Object.entries(stat.actions).sort((a, b) => b[1] - a[1]).slice(0, 4)
        .map(([k, v]) => k + '×' + v).join('  ');
      console.log('  响应 ' + stat.bodies + ' 个 / ' + Math.round(stat.bytes / 1024) + ' KB · 曲目 id ' +
        stat.sids.size + ' 个 · 剩 ' + left + 's' + (acts ? ' · ' + acts : ''));
    }
  }
  stopping = true;
  restore();
  writeRunJson();
  finishHint(runDir);
}

function finishHint(runDir) {
  console.log('');
  console.log('  抓包落盘：' + path.relative(HERE, runDir));
  const j = loadJson(path.join(runDir, 'run.json'), null);
  if (j) {
    console.log('  摘要：响应 ' + j.bodies + ' 个 · ' + Math.round((j.bytes || 0) / 1024) + ' KB · 主机 ' +
      (Object.keys(j.hosts || {}).join('、') || '（无）') + ' · 曲目 id ' + j.songIds + ' 个');
    const top = Object.entries(j.actions || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([k, v]) => k + '×' + v).join('  ');
    console.log('  动作：' + (top || '一个都没抓到 —— 小程序没走代理？先停 VPN，或换 --proxy http'));
  }
  console.log('');
  console.log('  下一步：node capture.mjs --analyze ' + JSON.stringify(path.relative(HERE, runDir)));
}

// ---------------------------------------------------------------- 分析：抠曲目对象
const SID_KEYS = ['songId', 'musicId', 'music_id', 'song_id', 'sid'];
const NAME_KEYS = ['name', 'title', 'musicName', 'songName', 'music_name'];
const PIC_KEYS = ['pic', 'jacket', 'cover', 'jacketUrl', 'musicPic'];
const HINT = /type|kind|cat|tag|scope|pick|common|group|class|new|old|pool|zone|area|series|ver|gen|stage|mode|route|unlock|exchange|guest|login|first|second/i;
const isScalar = (v) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function looksLikeSong(node, scalars) {
  if (NAME_KEYS.some((k) => scalars[k] != null && scalars[k] !== '')) return true;
  if (PIC_KEYS.some((k) => typeof scalars[k] === 'string' && scalars[k])) return true;
  if (scalars.lv != null || scalars.level != null || scalars.diff != null) return true;
  return /music|song/i.test(Object.keys(node).join(','));
}

// 遍历整棵 JSON 树，把「像一首歌」的对象交给 sink(sid, scalars)
function walkTree(root, visit) {
  const stack = [root];
  let guard = 0;
  while (stack.length && guard++ < 200000) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { for (const x of node) stack.push(x); continue; }
    const scalars = {};
    let sid = null;
    for (const [k, v] of Object.entries(node)) {
      if (SID_KEYS.includes(k) && (typeof v === 'string' || typeof v === 'number') && /^\d{4,10}$/.test(String(v))) {
        sid = String(v);
      }
      if (isScalar(v)) scalars[k] = v;
      else if (Array.isArray(v)) { scalars[k] = '[' + v.length + ']'; stack.push(v); }
      else if (v && typeof v === 'object') stack.push(v);
    }
    if (sid && looksLikeSong(node, scalars)) visit(sid, scalars, node);
  }
}

function poolArrays(root) {
  // 找「一组 10-80 首、几乎每条都带曲目 id」的数组，并记下它在响应里的路径
  const out = [];
  const walk = (node, pkey) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      const items = node.filter((x) => x && typeof x === 'object')
        .map((x) => ({ sid: x.songId ?? x.musicId ?? x.sid ?? null, diff: x.diff ?? x.difficulty ?? null, rating: x.rating ?? x.jubility ?? null }))
        .filter((x) => x.sid != null && /^\d{4,10}$/.test(String(x.sid)));
      if (items.length >= 10 && items.length >= node.length * 0.8) {
        out.push({
          key: pkey || '(root)', n: node.length, uniq: new Set(items.map((x) => String(x.sid))).size,
          head: items.slice(0, 10).map((x) => String(x.sid)),
          sids: items.map((x) => String(x.sid)),
          items,
        });
      }
      for (const x of node) walk(x, pkey);
      return;
    }
    for (const [k, v] of Object.entries(node)) walk(v, pkey ? pkey + '.' + k : k);
  };
  walk(root, '');
  return out;
}

// 数组路径 → 榜池名：data.common / data.pickUp / lists[1] …
const POOL_COMMON = /(^|[._\[ ])(common|normal|old|past|legacy|other|history)([._\[ ]|$)/i;
const POOL_PICK = /(^|[._\[ ])(pick|pickup|pick_up|new|current|now|latest|up|added|recent)([._\[ ]|$)/i;
function poolScope(key) {
  if (POOL_COMMON.test(key)) return 'common';
  if (POOL_PICK.test(key)) return 'pick';
  return null;
}

function serverTotal() {
  try {
    const f = path.join(HERE, 'data', 'capture', 'rating', 'rating_info.json');
    const j = loadJson(f, null);
    return j && typeof j.rating_value === 'number' ? j.rating_value : null;
  } catch { return null; }
}

async function eachJsonLine(file, fn) {
  if (!fs.existsSync(file)) return;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    await fn(j);
  }
}

async function analyze(dir, opts) {
  if (!dir) { console.error('没找到抓包目录：先跑一次 node capture.mjs'); process.exit(2); }
  const bodies = path.join(dir, 'bodies.ndjson');
  if (!fs.existsSync(bodies)) { console.error('目录里没有 bodies.ndjson：' + dir); process.exit(2); }
  console.log('分析 ' + path.relative(HERE, dir));

  const fields = new Map();     // 字段名 → Map<sid, Set<值>>
  const sidInfo = new Map();    // sid → {name, pic}
  const actions = new Map();
  const pools = [];
  let objects = 0;

  await eachJsonLine(bodies, (rec) => {
    const act = rec.action || rec.host + String(rec.path || '');
    actions.set(act, (actions.get(act) || 0) + 1);
    let obj = null;
    try { obj = JSON.parse(rec.text); } catch { return; }
    walkTree(obj, (sid, scalars) => {
      objects++;
      const info = sidInfo.get(sid) || {};
      for (const k of NAME_KEYS) if (scalars[k]) info.name = String(scalars[k]);
      for (const k of PIC_KEYS) if (typeof scalars[k] === 'string' && /^https?:/.test(scalars[k])) info.pic = scalars[k];
      sidInfo.set(sid, info);
      for (const [k, v] of Object.entries(scalars)) {
        if (!isScalar(v) || SID_KEYS.includes(k)) continue;
        if (!fields.has(k)) fields.set(k, new Map());
        const m = fields.get(k);
        if (!m.has(sid)) m.set(sid, new Set());
        m.get(sid).add(String(v));
      }
    });
    for (const p of poolArrays(obj)) pools.push(Object.assign({ action: act }, p));
  });

  console.log('  动作：' + ([...actions.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => k + '×' + v).join('  ') || '无'));
  console.log('  曲目对象 ' + objects + ' 个 · 去重曲目 ' + sidInfo.size + ' 首 · 字段 ' + fields.size + ' 个');

  const cand = [];
  for (const [name, m] of fields) {
    const values = new Map();
    let multi = 0;
    for (const [, set] of m) {
      if (set.size > 1) multi++;
      for (const v of set) values.set(v, (values.get(v) || 0) + 1);
    }
    const distinct = values.size;
    if (distinct < 2 || distinct > 12) continue;
    const hint = HINT.test(name);
    const score = (hint ? 3 : 0) + Math.min(3, Math.log10(Math.max(m.size, 1))) + (distinct === 2 ? 3 : distinct === 3 ? 2 : 1);
    cand.push({ name, coverage: m.size, distinct, multi, values, score, hint });
  }
  cand.sort((a, b) => b.score - a.score || b.coverage - a.coverage);

  console.log('');
  console.log('  ── 分类字段候选（★=名字像分类；覆盖率/取值数一起看）──');
  if (!cand.length) console.log('   （没有 2-12 个取值的字段 —— 可能没翻到带分类的页面）');
  for (const c of cand.slice(0, 24)) {
    const vals = [...c.values.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([v, n]) => JSON.stringify(v) + '×' + n).join(' ');
    console.log('   ' + (c.hint ? '★' : ' ') + ' ' + c.name.padEnd(26) +
      ('覆盖 ' + c.coverage).padEnd(10) + ('取值 ' + c.distinct).padEnd(8) + vals);
  }

  if (pools.length) {
    console.log('');
    console.log('  ── 像「榜池」的数组（10-80 首一组，可能正是 COMMON / PICK UP 各 30 首）──');
    const uniq = new Map();
    for (const p of pools) uniq.set(p.action + '|' + p.key + '|' + p.n, p);
    for (const p of [...uniq.values()].slice(0, 20)) {
      console.log('   ' + p.action + '  ' + p.key + '  ' + p.n + ' 首（去重 ' + p.uniq + '）：' + p.head.join(',') + ' …');
    }
  }

  const recs = loadJson(RECORDS, []);
  if (recs.length) {
    const charts = new Map();
    for (const r of recs) {
      const k = r.sid + '_' + r.d;
      const prev = charts.get(k);
      if (!prev || r.t > prev.t) charts.set(k, r);
    }
    const covered = [...charts.values()].filter((c) => sidInfo.has(String(c.sid))).length;
    console.log('');
    console.log('  快照里 ' + charts.size + ' 张谱面，其中 ' + covered + ' 张的曲目在抓包里出现过（覆盖率 ' +
      Math.round(covered / charts.size * 100) + '%）。');
  }

  const wantWrite = !!(opts && (opts.write || opts.field || opts.auto || opts.fromPools));
  if (!wantWrite) {
    console.log('');
    console.log('  认准了字段就：node capture.mjs --analyze ' + JSON.stringify(path.relative(HERE, dir)) +
      ' --field <字段> --map "值=common,值=pick" --write');
    if (pools.length) {
      console.log('  或者直接按榜池落盘（上面那两组数组就是小程序自己算 best30 用的）：' +
        '--from-pools --write');
    }
    return;
  }

  const resolved = new Map();   // sid → {scope, by}
  let fieldInfo = null;

  // ① 逐曲字段（最稳：覆盖全部曲目）
  if (opts.field || opts.auto) {
    const target = opts.field ? cand.find((c) => c.name === opts.field) : autoPick(cand, sidInfo.size);
    if (!target) {
      console.error('  没找到可用的分类字段' + (opts.field ? '：' + opts.field : '（auto 没挑出可信的）'));
      if (!opts.fromPools) process.exit(2);
    } else {
      const mapping = parseMap(opts.map) || autoMap(fields, target, loadJson(SONGS, {}));
      if (!mapping) {
        console.error('  判不出取值方向，请手动指定 --map，例如 --map "1=common,2=pick"');
        if (!opts.fromPools) process.exit(2);
      } else {
        fieldInfo = { field: target.name, map: mapping };
        for (const [sid, set] of fields.get(target.name)) {
          const scope = mapping[[...set][0]];
          if (scope === 'common' || scope === 'pick') resolved.set(sid, { scope, by: 'api-field:' + target.name });
        }
      }
    }
  }

  // ② 榜池数组（小程序自己算 best30 用的那两个列表）：只补①里没有的曲目
  let poolAdded = 0, poolConflict = 0;
  const chartScopes = new Map();   // sid → {diff: scope}（同一首歌不同难度可能不同池）
  if (opts.fromPools) {
    for (const p of pools) {
      const scope = poolScope(p.key);
      if (!scope || p.n < 8 || p.n > 80) continue;
      for (const it of (p.items || [])) {
        const sid = String(it.sid);
        if (it.diff != null) {
          if (!chartScopes.has(sid)) chartScopes.set(sid, {});
          chartScopes.get(sid)[String(it.diff)] = scope;
        }
        const prev = resolved.get(sid);
        if (prev) { if (prev.scope !== scope) poolConflict++; continue; }
        resolved.set(sid, { scope, by: 'api-list:' + p.key });
        poolAdded++;
      }
      for (const sid of (p.sids || [])) {
        if (resolved.has(sid)) continue;
        resolved.set(sid, { scope, by: 'api-list:' + p.key });
        poolAdded++;
      }
    }
  }

  if (!resolved.size) {
    console.error('  一条分类都没解析出来 —— 换个页面再抓一次（尤其是能看到两个榜池的那个页面）');
    process.exit(2);
  }

  const prevTags = loadJson(TAGS, { items: {} });
  const items = prevTags.items || {};
  const meta = loadJson(SONGS, {});
  let added = 0, flipped = 0;
  for (const [sid, { scope, by }] of resolved) {
    const info = sidInfo.get(sid) || {};
    const old = items[sid];
    if (old && old.scope && old.scope !== scope) flipped++;
    const charts = chartScopes.get(sid) || null;
    const sameEverywhere = charts && Object.values(charts).every((x) => x === scope);
    items[sid] = {
      scope, by,
      title: info.name || (meta[sid] && meta[sid].title) || (old && old.title) || '',
      gen: (meta[sid] && meta[sid].gen) || (old && old.gen) || '',
      pic: info.pic || (old && old.pic) || '',
      at: new Date().toISOString(),
    };
    if (charts && !sameEverywhere) items[sid].charts = charts;
    added++;
  }
  const out = {
    generatedAt: new Date().toISOString(), source: 'capture', capture: path.relative(HERE, dir),
    field: fieldInfo ? fieldInfo.field : null, map: fieldInfo ? fieldInfo.map : null,
    fromPools: !!opts.fromPools, serverTotal: serverTotal(), items,
  };
  console.log('');
  console.log('  解析出 ' + added + ' 首的分类' +
    (fieldInfo ? ' · 字段 ' + fieldInfo.field + ' 映射 ' + JSON.stringify(fieldInfo.map) : '') +
    (opts.fromPools ? ' · 榜池补充 ' + poolAdded + ' 首' + (poolConflict ? '（冲突 ' + poolConflict + ' 处已忽略）' : '') : '') +
    (flipped ? ' · 与旧 tag 不同 ' + flipped + ' 首' : ''));
  if (!opts.write) {
    console.log('  预览模式，没写盘。确认后加 --write。');
    return;
  }
  fs.writeFileSync(TAGS, JSON.stringify(out, null, 1));
  console.log('  已写入 ' + path.relative(HERE, TAGS));
  if (recs.length) reportDelta(recs, items);
}

function parseMap(s) {
  if (!s) return null;
  const out = {};
  for (const part of String(s).split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if ((v === 'common' || v === 'pick') && k !== '') out[k] = v;
  }
  return Object.keys(out).length >= 2 ? out : null;
}

function autoPick(cand, nSids) {
  return cand.find((c) => c.hint && c.distinct >= 2 && c.distinct <= 6 &&
    c.coverage >= Math.max(10, nSids * 0.3) && c.multi / c.coverage < 0.05) || null;
}

// 哪个取值是 PICK UP：99 号段 / 音乐魔方 / Ave. 占比高的一侧
function autoMap(fields, target, meta) {
  const vals = [...target.values.keys()];
  if (vals.length !== 2) return null;
  const share = {};
  const m = fields.get(target.name);
  for (const v of vals) {
    let n = 0, hit = 0;
    for (const [sid, set] of m) {
      if (!set.has(String(v))) continue;
      n++;
      const g = (meta[sid] && meta[sid].gen) || '';
      if (/^99/.test(sid) || g === '音乐魔方' || g === 'Ave.') hit++;
    }
    share[v] = n ? hit / n : 0;
  }
  const [a, b] = vals;
  const pickVal = share[a] >= share[b] ? a : b;
  const other = String(pickVal) === String(a) ? b : a;
  console.log('  auto 判断：' + JSON.stringify(String(pickVal)) + ' → pick（99 段/音乐魔方占 ' +
    Math.round(share[pickVal] * 100) + '%）· ' + JSON.stringify(String(other)) + ' → common（' +
    Math.round(share[other] * 100) + '%）');
  return { [String(pickVal)]: 'pick', [String(other)]: 'common' };
}

function best60(charts) {
  const top = (scope) => charts.filter((c) => c.scope === scope && c.rating > 0)
    .sort((a, b) => b.rating - a.rating).slice(0, 30);
  const sum = (l) => Math.round(l.reduce((s, x) => s + x.rating, 0) * 10) / 10;
  const a = top('common'), b = top('pick');
  return { common: sum(a), pick: sum(b), total: Math.round((sum(a) + sum(b)) * 10) / 10, n: a.length + b.length };
}

function reportDelta(recs, items) {
  const charts = new Map();
  for (const r of recs) {
    const k = r.sid + '_' + r.d;
    const prev = charts.get(k);
    if (!prev || r.rating > prev.rating) charts.set(k, r);
  }
  const before = [], after = [], flip = [];
  for (const c of charts.values()) {
    const oldScope = c.scope === 'pick' ? 'pick' : 'common';
    const tag = items[String(c.sid)];
    const newScope = tag && (tag.scope === 'pick' || tag.scope === 'common') ? tag.scope : oldScope;
    const base = { rating: Number(c.rating) || 0 };
    before.push(Object.assign({ scope: oldScope }, base));
    after.push(Object.assign({ scope: newScope }, base));
    if (oldScope !== newScope) flip.push({ title: c.title, sid: c.sid, d: c.d, from: oldScope, to: newScope, rating: c.rating });
  }
  const b1 = best60(before), b2 = best60(after);
  console.log('  口径对比（用快照里每张谱面的最佳单曲值重算）：');
  console.log('    旧口径  COMMON ' + b1.common + ' + PICK UP ' + b1.pick + ' = ' + b1.total + '（' + b1.n + ' 张）');
  console.log('    新口径  COMMON ' + b2.common + ' + PICK UP ' + b2.pick + ' = ' + b2.total + '（' + b2.n + ' 张）');
  console.log('    差      ' + (Math.round((b2.total - b1.total) * 10) / 10) + ' · 换池谱面 ' + flip.length + ' 张');
  for (const f of flip.slice(0, 12)) {
    console.log('      ' + f.from + ' → ' + f.to + '  ' + f.title + ' (' + f.sid + '_' + f.d + ')  ' + f.rating);
  }
}

// ---------------------------------------------------------------- main
const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
} else if (opts.analyze !== undefined) {
  analyze(opts.analyze || latestRun(), opts).catch((e) => { console.error('分析出错：' + (e && e.stack || e)); process.exit(1); });
} else {
  capture(opts).catch((e) => { console.error('抓包出错：' + (e && e.stack || e)); try { process.exit(1); } catch {} });
}
