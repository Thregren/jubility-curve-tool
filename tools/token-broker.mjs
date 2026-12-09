#!/usr/bin/env node
// 音游街 token 常驻抓取器（token broker）
//
// 作用：把「每次抓数据都要重新截一次 token」变成「小程序一打开就自动截、自动抓、自动存」。
//  - 常驻 MITM + 系统代理（PAC，只把 wahlap 域名导进本机），微信里冷启动一次「音游街」（关掉再打开，进首页即可），
//    小程序会自动 wx.login()（静默、不需要用户点授权、不用点歌曲），token 就被抓下来；
//  - 抓到的 token 写进 data/token-store.json（历史 + 最新），后面的抓取直接 `fetch.mjs --token <t>`；
//  - --auto-fetch：截到就自动跑一次抓取；
//  - --probe-ttl：截到后每分钟打一次 player_info，量出这个 token 到底能活多久，结果记进 store。
//
// 用法：
//   node tools/token-broker.mjs                 # 常驻，等小程序来登录
//   node tools/token-broker.mjs --auto-fetch    # 截到就自动抓一遍数据
//   node tools/token-broker.mjs --probe-ttl     # 顺便量 token 有效期
//   node tools/token-broker.mjs --minutes 30    # 30 分钟后自动退出并还原代理
//   node tools/token-broker.mjs --restore       # 只还原上次没还原的系统代理
//
// 退出（Ctrl-C）会自动还原系统代理；万一被强杀，`node fetch.mjs --restore` 也能救回来。

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MitmProxy } from '../lib/proxy.mjs';
import { createSysProxy, restoreFromBackup } from '../lib/sysproxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HOST = 'wamusic.wahlap.net';
const API_PATH = '/api/info/mp';
const MITM_PORT = 8899;
const PAC_PORT = 45931;
const CERT_DIR = process.env.YYJ_CERT_DIR || path.join(ROOT, 'certs');
const STORE = path.join(ROOT, 'data', 'token-store.json');
const PROXY_BACKUP = path.join(ROOT, 'data', '.sysproxy-backup.json');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const valOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const AUTO_FETCH = has('--auto-fetch');
const PROBE_TTL = has('--probe-ttl');
const RESTORE_ONLY = has('--restore');
const MINUTES = Number(valOf('--minutes')) || 0;

const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const log = (m) => console.log(`[${ts()}] ${m}`);

// ---- token 存储 ----
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return { history: [] }; }
}
function saveToken(token, roleid) {
  const st = loadStore();
  const at = new Date().toISOString();
  const rec = { token, at, roleid: roleid || null };
  st.latest = rec;
  st.history = [rec, ...(st.history || [])].slice(0, 50);
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(st, null, 1));
  return rec;
}

// ---- API 探活（只用来量有效期）----
function sign(token, nonce) {
  const t = Math.floor(Date.now() / 1000);
  const s = crypto.createHash('sha256').update(token + String(t) + String(nonce)).digest('hex');
  return JSON.stringify({ timestamp: t, nonce, sign: s });
}
function callApi(body, token) {
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    const req = https.request({
      host: HOST, path: API_PATH, method: 'POST', timeout: 15000,
      headers: {
        atk: sign(token, 123456), 'Content-Type': 'application/json',
        'User-Agent': 'MicroMessenger/7.0.20.1781 MiniProgramEnv/Windows',
        Referer: 'https://servicewechat.com/wx133c9dfee00bbfec/60/page-frame.html',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.end(payload);
  });
}
async function probeTtl(rec) {
  const t0 = Date.now();
  for (;;) {
    const status = await callApi({ action: 'player_info', roleid: rec.roleid || 1007953, playerId: 0, project: 'jubeat_release' }, rec.token);
    const aliveMin = ((Date.now() - t0) / 60000).toFixed(1);
    if (status === 401) {
      log(`token 失效（存活约 ${aliveMin} 分钟）`);
      const st = loadStore();
      if (st.latest && st.latest.token === rec.token) { st.latest.ttlMinutes = Number(aliveMin); fs.writeFileSync(STORE, JSON.stringify(st, null, 1)); }
      return;
    }
    if (status !== 200) log(`探活返回 ${status}（继续等）`);
    await new Promise((r) => setTimeout(r, 60000));
  }
}

// ---- 自动抓取 ----
let fetching = false;
function autoFetch(token) {
  if (fetching) { log('上一次自动抓取还没结束，跳过这次'); return; }
  fetching = true;
  log('自动抓取：node fetch.mjs --token <新 token>');
  const child = spawn(process.execPath, [path.join(ROOT, 'fetch.mjs'), '--token', token], { stdio: 'inherit' });
  child.on('exit', (code) => { fetching = false; log(`自动抓取结束（exit ${code}）`); });
}

// ---- 主流程 ----
if (RESTORE_ONLY) {
  try { const r = restoreFromBackup(PROXY_BACKUP); console.log('已从快照还原：', JSON.stringify(r)); } catch (e) { console.error('还原失败：', e.message); }
  process.exit(0);
}

const sysproxy = createSysProxy({
  mode: 'pac', mitmPort: MITM_PORT, pacPort: PAC_PORT, upstream: null,
  services: [], allServices: false, backupFile: PROXY_BACKUP,
});
let proxy = null;
let closed = false;

function shutdown(reason) {
  if (closed) return;
  closed = true;
  log(`收尾（${reason}）：停 MITM、还原系统代理`);
  try { proxy && proxy.stop(); } catch {}
  try { sysproxy.release(); } catch (e) { console.error('还原代理失败：', e.message); }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('Ctrl-C'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

await sysproxy.capture();
log('系统代理已接管（PAC）：' + (sysproxy.targets || []).join('、'));

proxy = new MitmProxy({ port: MITM_PORT, certDir: CERT_DIR, upstream: null });
if (!proxy.loadCert(HOST)) log('!! 证书没加载，检查 ' + CERT_DIR);
await proxy.start();
log(`MITM 已起：127.0.0.1:${MITM_PORT}；证书目录 ${path.relative(ROOT, CERT_DIR)}`);
log('现在去微信里打开「音游街 → 音乐魔方」，token 会自动被抓下来。Ctrl-C 退出。');

let roleid = null;
proxy.on('roleid', (r) => { roleid = r; });
proxy.on('token', (token) => {
  const rec = saveToken(token, roleid);
  log(`✅ 已截到 token（${rec.at}，roleid ${roleid || '未知'}）→ data/token-store.json`);
  log('   提醒：现在退出小程序，别让它在后台刷新把 token 顶掉。');
  if (AUTO_FETCH) autoFetch(token);
  if (PROBE_TTL) probeTtl(rec).catch(() => {});
});

if (MINUTES > 0) {
  setTimeout(() => shutdown(`${MINUTES} 分钟到`), MINUTES * 60000);
  log(`${MINUTES} 分钟后自动退出。`);
}
