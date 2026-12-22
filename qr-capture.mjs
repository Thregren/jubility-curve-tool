#!/usr/bin/env node
// 扫码后的自动绑定与抓取：
//   YYB getCode → agree_grant_auth(channel_id=2) → 自动发现 roleid + 昵称
//   YYB 再取一个 code → get_access_token → player_info 验证 → 写 token-store / 绑定映射
//   以 YYJ_NO_LOGIN=1 + YYJ_TOKEN + YYJ_ROLEID 无头运行 fetch.mjs（stdout/stderr 直接继承给宿主）
// 不打印 token/code/openid。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = 'wamusic.wahlap.net';
const API_PATH = '/api/info/mp';
const APP_ID = process.env.YYJ_WX_APPID || 'wx133c9dfee00bbfec';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Mac MacWechat/WMPF MacWechat/3.8.7(0x13080712) UnifiedPCMacWechat';
const REF = 'https://servicewechat.com/' + APP_ID + '/68/page-frame.html';
const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const k = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '1';
  opt[k] = v;
}
const STATE_DIR = path.resolve(opt.stateDir || process.env.YYJ_STATE_DIR || path.join(HERE, 'data'));
const YYB_URL = String(opt.yybUrl || process.env.YYB_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '');
const YYB_TOKEN = String(process.env.YYB_PROTOCOL_TOKEN || opt.yybToken || '');
const REF_ID = String(opt.ref || process.env.YYB_REF || '1');
const OPENID = String(opt.openid || '');
if (!YYB_TOKEN) { console.error('缺少 YYB_PROTOCOL_TOKEN'); process.exit(2); }
if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(REF_ID)) { console.error('YYB 账号 ref 不合法'); process.exit(2); }

const emit = (ev) => { process.stdout.write('@@YYJ@@' + JSON.stringify(ev) + '\n'); };
const fp = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 12);

function postJson(urlStr, body, headers = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body));
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers },
    }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        let b = Buffer.concat(ch);
        try { if (/gzip/i.test(String(res.headers['content-encoding'] || ''))) b = zlib.gunzipSync(b); } catch {}
        let j = null; try { j = JSON.parse(b.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, json: j });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

async function getWxCode() {
  const r = await postJson(YYB_URL + '/wxapp/getCode', { ref: REF_ID, app_id: APP_ID }, { Authorization: 'Bearer ' + YYB_TOKEN }, 40000);
  const code = r.json && r.json.code === 0 && r.json.data && r.json.data.result && r.json.data.result.code;
  if (!code) {
    let msg = JSON.stringify(r.json && { code: r.json.code, msg: r.json.msg, err: r.json.data && r.json.data.code }).slice(0, 240);
    throw new Error('YYB getCode 失败：HTTP ' + r.status + ' ' + msg);
  }
  return code;
}

function saveTokenStore(token, roleid) {
  const p = path.join(STATE_DIR, 'token-store.json');
  let st = { history: [] };
  try { st = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  const rec = { token, at: new Date().toISOString(), roleid };
  st.latest = rec;
  st.history = [rec, ...(Array.isArray(st.history) ? st.history : [])].slice(0, 50);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = p + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return rec;
}

function saveBinding(roleid, nickname) {
  if (!OPENID) return;
  const p = path.join(STATE_DIR, 'yyb-bindings.json');
  let j = { bindings: {} };
  try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  if (!j || typeof j !== 'object' || !j.bindings || typeof j.bindings !== 'object') j = { bindings: {} };
  j.bindings[OPENID] = { roleid, nickname, yybAccount: REF_ID, boundAt: new Date().toISOString() };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = p + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

async function main() {
  console.log('正在通过 YYB 自动发现音游街绑定角色…');
  const code1 = await getWxCode();
  const g = await postJson('https://' + HOST + API_PATH, { action: 'agree_grant_auth', code: code1, channel_id: 2 }, { 'User-Agent': UA, Referer: REF, xweb_xhr: '1', 'Accept-Encoding': 'gzip' }, 25000);
  const ui = g.json && g.json.userInfo;
  const roleid = ui && typeof ui.roleid === 'string' ? ui.roleid : '';
  if (g.status !== 200 || !g.json || g.json.ok !== true || !/^[0-9]{1,20}$/.test(roleid)) {
    throw new Error('agree_grant_auth 未返回有效 roleid：HTTP ' + g.status + ' ' + JSON.stringify(g.json && { ok: g.json.ok, message: g.json.message }).slice(0, 200));
  }
  const nickname = String(ui.nickName || ui.nickname || '').trim() || ('玩家 ' + roleid);
  console.log('已发现绑定角色：' + nickname + '（roleid ' + roleid + '）');
  emit({ type: 'qr-bind', roleid, name: nickname, account: REF_ID });

  const code2 = await getWxCode();
  const t = await postJson('https://' + HOST + API_PATH, { action: 'get_access_token', code: code2 }, { 'User-Agent': UA, Referer: REF, xweb_xhr: '1', 'Accept-Encoding': 'gzip' }, 25000);
  const token = t.json && t.json.ok === true && t.json.data && t.json.data.access_token;
  if (!token) throw new Error('get_access_token 失败：HTTP ' + t.status + ' ' + JSON.stringify(t.json).slice(0, 200));

  const ts = Math.floor(Date.now() / 1000);
  const nonce = Math.floor(Math.random() * 900000) + 100000;
  const sign = crypto.createHash('sha256').update(token + String(ts) + String(nonce)).digest('hex');
  const v = await postJson('https://' + HOST + API_PATH, { action: 'player_info', roleid, playerId: 0, project: 'jubeat_release' }, { 'User-Agent': UA, Referer: REF, xweb_xhr: '1', 'Accept-Encoding': 'gzip', atk: JSON.stringify({ timestamp: ts, nonce, sign }) }, 25000);
  if (v.status !== 200 || !v.json || v.json.ok !== true) throw new Error('新 token 验证失败：player_info HTTP ' + v.status);
  const rating = v.json.data && v.json.data.rating;
  saveTokenStore(token, roleid);
  saveBinding(roleid, nickname);
  console.log('新 access_token 已验证并保存（tokenId ' + fp(token) + '，玩家 ' + nickname + '）');
  emit({ type: 'player', name: nickname, hasAvatar: false, jubility: rating == null ? null : rating, songNum: v.json.data && v.json.data.songNum });
  emit({ type: 'qr-token', roleid, tokenId: fp(token), player: nickname, rating });

  // 无头 fetch：直接继承 stdout/stderr，让宿主实时拿到 @@YYJ@@ 进度事件与日志
  const env = { ...process.env, YYJ_STATE_DIR: STATE_DIR, YYJ_TOKEN: token, YYJ_ROLEID: roleid, YYJ_NO_LOGIN: '1' };
  delete env.YYJ_PARENT_WATCH; // 子 fetch 的父进程是 qr-capture，不是宿主；不能因为 stdin EOF 立刻退出
  const child = spawn(process.execPath, [path.join(HERE, 'fetch.mjs')], { cwd: HERE, env, stdio: ['ignore', 'inherit', 'inherit'] });
  let stopping = false;
  const stopChild = () => { stopping = true; try { child.kill('SIGTERM'); } catch {} };
  process.on('SIGTERM', () => { stopChild(); setTimeout(() => process.exit(143), 1500); });
  process.on('SIGINT', () => { stopChild(); setTimeout(() => process.exit(130), 1500); });
  if (process.env.YYJ_PARENT_WATCH === '1') {
    try {
      process.stdin.resume();
      const bye = () => { stopChild(); };
      process.stdin.on('end', bye); process.stdin.on('close', bye); process.stdin.on('error', bye);
    } catch {}
  }
  const code = await new Promise((resolve) => {
    child.on('error', (e) => { console.error('fetch 启动失败：' + e.message); resolve(1); });
    child.on('exit', (c, sig) => resolve(c == null ? (sig ? 1 : 0) : c));
  });
  if (stopping && code !== 0) process.exit(143);
  process.exit(code);
}
main().catch((e) => { console.error('首次绑定失败：' + ((e && e.message) || e)); process.exit(1); });
