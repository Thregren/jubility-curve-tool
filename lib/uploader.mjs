// 把本地游戏快照上传到谱面查看器 ub.thregren.world（外部上传接口 v1）。
//
// 约定（见 /Users/thregren/Downloads/external-upload.md）：
//   POST https://ub.thregren.world/api/history?upload=records.json | player.json | avatar.png
//   每请求一个文件的原始字节，Authorization: Bearer <令牌>，不跟随重定向。
//   顺序固定 records → player → avatar；同一批有玩家资料时，资料成功后再传头像。
//   网络超时 / 502 / 503 / 504 有限次数退避重试（优先 Retry-After），其它错误立即停。
//   令牌只放在请求头里，不写日志、不拼进 URL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { UPLOAD_HOST, validateToken } from './credential-store.mjs';
import { validateBundle, bundleSummary } from './bundle.mjs';
import { readActiveRoleid, profileDir, bundleName } from './profile-store.mjs';

export const RECORDS_MAX_BYTES = 64 * 1024 * 1024;
export const RECORDS_MAX_COUNT = 50000;
export const RECORD_ITEM_MAX_BYTES = 128 * 1024;
export const PLAYER_MAX_BYTES = 1024 * 1024;
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_EDGE = 4096;
export const AVATAR_MAX_PIXELS = 8388608;
const AVATAR_TARGET_EDGE = 512;        // 网站最终裁成 128×128；先缩到 512 留余量，PNG 体积也稳在 2 MiB 内
const RESPONSE_MAX_BYTES = 1024 * 1024;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const RETRYABLE_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ECONNABORTED']);
const AVATAR_SOURCES = ['avatar.png', 'avatar.jpg', 'avatar.jpeg', 'avatar.webp', 'avatar.gif'];

export class UploadError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'UploadError';
    this.file = info.file || '';
    this.status = info.status || 0;
    this.code = info.code || '';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 本地校验

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const isNonNegInt = (v) => isInt(v) && v >= 0;

// 单条记录的内容检查：保留原始字节不动，只确认它是本工具抓出来的那种游玩记录，
// 拦下空壳对象、字段类型错误、明显越界的时间/分数/难度等，避免整批被服务器 400 退回。
function checkRecordContent(r, i) {
  const bad = (msg) => new UploadError('records.json 第 ' + (i + 1) + ' 条：' + msg);
  if (!isObj(r)) throw bad('必须是 JSON 对象');
  const idOk = (isInt(r.id) && r.id > 0) || (typeof r.id === 'string' && /^\d{1,30}$/.test(r.id) && Number(r.id) > 0);
  if (!idOk) throw bad('id 必须是正整数或数字字符串');
  if (!isInt(r.t) || r.t < 946684800 || r.t > 4102444800) {
    throw bad('t 必须是 Unix 秒时间戳（2000–2100 年之间）');
  }
  const sid = typeof r.sid === 'number' && isInt(r.sid) ? String(r.sid) : r.sid;
  if (typeof sid !== 'string' || !/^\d{1,20}$/.test(sid)) throw bad('sid 必须是纯数字的歌曲编号');
  if (r.d !== 1 && r.d !== 2 && r.d !== 3) throw bad('d 难度必须是 1（BASIC）、2（ADVANCED）或 3（EXTREME）');
  if (!isNum(r.lv) || r.lv <= 0 || r.lv > 20) throw bad('lv 定数必须是 0–20 之间的数字');
  if (!isInt(r.sc) || r.sc < 0 || r.sc > 1000000) throw bad('sc 分数必须是 0–1000000 的整数');
  if (!isNum(r.rate) || r.rate < 0 || r.rate > 200) throw bad('rate 达成率必须是 0–200 之间的数字');
  if (!isNum(r.rating) || r.rating < 0 || r.rating > 1000) throw bad('rating 单曲值必须是 0–1000 之间的数字');
  if (!isInt(r.g) || r.g < 1 || r.g > 9) throw bad('g 评级必须是 1–9 的整数');

  for (const k of ['name', 'title', 'artist']) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'string' || r[k].length > 512) throw bad(k + ' 必须是不超过 512 字符的字符串');
  }
  if (r.pic !== undefined && r.pic !== null && (typeof r.pic !== 'string' || r.pic.length > 2048)) {
    throw bad('pic 必须是不超过 2048 字符的字符串');
  }
  for (const k of ['scope', 'scopeNow', 'guessScope']) {
    if (r[k] !== undefined && r[k] !== 'common' && r[k] !== 'pick') throw bad(k + ' 只能是 common 或 pick');
  }
  if (r.scopeSrc !== undefined && !['tag', 'guess', 'default'].includes(r.scopeSrc)) {
    throw bad('scopeSrc 只能是 tag、guess 或 default');
  }
  for (const k of ['fc', 'hard', 'exc', 'easy']) {
    if (r[k] !== undefined && r[k] !== 0 && r[k] !== 1) throw bad(k + ' 只能是 0 或 1');
  }

  if (r.notes !== undefined && r.notes !== null && (!isInt(r.notes) || r.notes < 0 || r.notes > 100000)) {
    throw bad('notes 必须是非负整数');
  }
  if (r.jud !== undefined && r.jud !== null) {
    if (!isObj(r.jud)) throw bad('jud 必须是对象');
    let sum = 0;
    for (const k of ['p', 'g', 'gd', 'po', 'ms']) {
      const v = r.jud[k];
      if (!isNonNegInt(v) || v > 100000) throw bad('jud.' + k + ' 必须是非负整数');
      sum += v;
    }
    if (isInt(r.notes) && sum > r.notes) throw bad('jud 各判定之和（' + sum + '）超过 notes（' + r.notes + '）');
  }
  for (const k of ['len', 'combo', 'fast', 'slow', 'ex', 'marker']) {
    if (r[k] === undefined) continue;
    if (!isNum(r[k]) || r[k] < 0) throw bad(k + ' 必须是非负数字');
  }
  if (isNum(r.combo) && isInt(r.notes) && r.combo > r.notes) throw bad('combo 不能超过 notes');
  if (isNum(r.fast) && isNum(r.slow) && isInt(r.notes) && r.fast + r.slow > r.notes) {
    throw bad('fast + slow 不能超过 notes');
  }
  if (r.err !== undefined && r.err !== null && (!isNum(r.err) || Math.abs(r.err) > 10000)) {
    throw bad('err 判定偏差必须是 ±10000 以内毫秒数或 null');
  }
  if (r.radar !== undefined && r.radar !== null) {
    if (!isObj(r.radar)) throw bad('radar 必须是对象或 null');
    for (const [k, v] of Object.entries(r.radar)) {
      if (!isNum(v)) throw bad('radar.' + k + ' 必须是数字');
    }
  }
  if (r.segments !== undefined && r.segments !== null) {
    if (typeof r.segments !== 'string' || !/^[A-Za-z0-9_-]{40}$/.test(r.segments)) throw bad('segments 必须是 40 位 Base64URL 字符串');
  }
  if (r.timing !== undefined && r.timing !== null) {
    if (!Array.isArray(r.timing) || r.timing.length < 1 || r.timing.length > 256 || !r.timing.every(isNum)) {
      throw bad('timing 必须是数字数组');
    }
  }
  if (r.exJud !== undefined && r.exJud !== null) {
    if (!isObj(r.exJud)) throw bad('exJud 必须是对象');
    for (const [k, v] of Object.entries(r.exJud)) {
      if (!isNonNegInt(v) || v > 1000000) throw bad('exJud.' + k + ' 必须是非负整数');
    }
  }
}

export function validateRecords(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new UploadError('records.json 为空');
  if (buf.length > RECORDS_MAX_BYTES) throw new UploadError('records.json 超过 64 MiB 上限');
  let arr;
  try { arr = JSON.parse(buf.toString('utf8')); } catch { throw new UploadError('records.json 不是合法 JSON'); }
  if (!Array.isArray(arr)) throw new UploadError('records.json 必须是记录数组');
  if (arr.length < 1 || arr.length > RECORDS_MAX_COUNT) {
    throw new UploadError('records.json 条数需在 1–' + RECORDS_MAX_COUNT + ' 之间（当前 ' + arr.length + ' 条）');
  }
  for (let i = 0; i < arr.length; i++) {
    const text = JSON.stringify(arr[i]);
    if (text !== undefined && Buffer.byteLength(text) > RECORD_ITEM_MAX_BYTES) {
      throw new UploadError('records.json 第 ' + (i + 1) + ' 条超过 128 KiB');
    }
    checkRecordContent(arr[i], i);
  }
  return { count: arr.length };
}

export function validatePlayer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new UploadError('player.json 为空');
  if (buf.length > PLAYER_MAX_BYTES) throw new UploadError('player.json 超过 1 MiB 上限');
  let j;
  try { j = JSON.parse(buf.toString('utf8')); } catch { throw new UploadError('player.json 不是合法 JSON'); }
  if (!isObj(j)) throw new UploadError('player.json 必须是 JSON 对象');
  const n = j.normalized;
  if (!isObj(n)) throw new UploadError('player.json 缺少 normalized 对象');
  if (typeof n.name !== 'string' || !n.name.trim()) throw new UploadError('player.json 缺少 normalized.name');
  const name = n.name.trim();
  if (name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) throw new UploadError('player.json 的 normalized.name 含控制字符或超过 200 字符');
  // 快照时间：服务器取顶层 fetchedAt 或 at
  const stamps = [j.fetchedAt, j.at].filter((v) => v !== undefined && v !== null && v !== '');
  if (!stamps.length) throw new UploadError('player.json 缺少快照时间（顶层 fetchedAt 或 at）');
  if (!stamps.some((v) => typeof v === 'string' && Number.isFinite(Date.parse(v)))) {
    throw new UploadError('player.json 的快照时间（fetchedAt / at）不是可解析的日期');
  }
  if (j.normalized.rating !== undefined && j.normalized.rating !== null && (!isNum(j.normalized.rating) || j.normalized.rating < 0)) {
    throw new UploadError('player.json 的 normalized.rating 必须是非负数字');
  }
  for (const k of ['roleId', 'lv', 'exp', 'expMax', 'songs', 'achieves', 'badges', 'fans', 'following', 'vip']) {
    const v = n[k];
    if (v !== undefined && v !== null && (!isNum(v) || v < 0)) throw new UploadError('player.json 的 normalized.' + k + ' 必须是非负数字');
  }
  if (n.grades !== undefined && n.grades !== null) {
    if (!Array.isArray(n.grades)) throw new UploadError('player.json 的 normalized.grades 必须是数组');
    for (const g of n.grades) {
      if (!isObj(g) || !isNum(g.grade) || !isNum(g.count) || g.grade < 0 || g.count < 0) {
        throw new UploadError('player.json 的 normalized.grades 条目必须含非负的 grade 和 count');
      }
    }
  }
  if (n.radar !== undefined && n.radar !== null && !isObj(n.radar)) throw new UploadError('player.json 的 normalized.radar 必须是对象');
  if (j.raw !== undefined && j.raw !== null && !isObj(j.raw)) throw new UploadError('player.json 的 raw 必须是对象或 null');
  if (j.extras !== undefined && j.extras !== null && !isObj(j.extras)) throw new UploadError('player.json 的 extras 必须是对象或 null');
  return { name };
}

// 只做容器头/块级 + CRC + 像素数据的检查：静态 PNG 必须完整可解压，才算通过上传前检查。
export function inspectPng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
      buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a) return null;
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIhdr = false;
  let hasIend = false;
  let hasPlte = false;
  let animated = false;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > buf.length - off - 12) return null;           // 截断块
    const type = buf.toString('latin1', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const crc = buf.readUInt32BE(dataEnd);
    if (zlib.crc32(buf.subarray(off + 4, dataEnd)) !== crc) return null;
    if (!hasIhdr) {
      if (type !== 'IHDR' || len !== 13) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filter = buf[dataStart + 11];
      interlace = buf[dataStart + 12];
      const validDepth = {
        0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
      }[colorType];
      if (!width || !height || !validDepth || !validDepth.includes(bitDepth)) return null;
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) return null;
      hasIhdr = true;
    } else if (type === 'IHDR') {
      return null;
    } else if (type === 'acTL') {
      animated = true;                                       // APNG：不是静态 PNG
    } else if (type === 'PLTE') {
      hasPlte = true;
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      hasIend = true;
      break;
    }
    off = dataEnd + 4;
  }
  if (!hasIhdr || !hasIend || !idat.length) return null;
  if (colorType === 3 && !hasPlte) return null;
  // 在上传限制内的非隔行 PNG：完整解压并检查扫描线长度与过滤器字节，拦下 IDAT 损坏的假 PNG
  if (!interlace && width * height <= AVATAR_MAX_PIXELS && buf.length <= AVATAR_MAX_BYTES) {
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    const rowBytes = Math.ceil(width * channels * bitDepth / 8);
    const expected = height * (rowBytes + 1);
    let raw;
    try {
      raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
    } catch {
      return null;
    }
    if (raw.length !== expected) return null;
    for (let y = 0; y < height; y++) {
      if (raw[y * (rowBytes + 1)] > 4) return null;
    }
  }
  return { width, height, animated, bytes: buf.length, bitDepth, colorType, interlace };
}

export function pngWithinLimits(info) {
  return !!info && !info.animated && info.width > 0 && info.height > 0 &&
    Math.max(info.width, info.height) <= AVATAR_MAX_EDGE &&
    info.width * info.height <= AVATAR_MAX_PIXELS &&
    info.bytes <= AVATAR_MAX_BYTES;
}

export function findAvatarFile(stateDir) {
  for (const name of AVATAR_SOURCES) {
    const p = path.join(stateDir, name);
    try { if (fs.statSync(p).isFile() && fs.statSync(p).size > 0) return p; } catch { /* 下一个 */ }
  }
  return null;
}

function cleanupTempDir(dir) {
  if (!dir) return;
  try {
    const abs = path.resolve(dir);
    const root = path.resolve(os.tmpdir()) + path.sep;
    if (abs.startsWith(root) && path.basename(abs).startsWith('yyj-avatar-')) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
  } catch { /* 临时目录清不掉不影响上传 */ }
}

function defaultSpawn(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, Object.assign({
    encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }, opts));
  return { status: r.status, error: r.error || null, stderr: r.stderr || '' };
}

// Windows 头像转 PNG：System.Drawing 等比缩到最长边 512（输入/输出路径走环境变量，避开引号问题）
const PS_AVATAR_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = $env:YYJ_AVATAR_SRC
$dst = $env:YYJ_AVATAR_DST
$img = [System.Drawing.Image]::FromFile($src)
try {
  $max = 512
  $scale = [Math]::Min(1.0, $max / [Math]::Max($img.Width, $img.Height))
  $w = [Math]::Max(1, [int][Math]::Round($img.Width * $scale))
  $h = [Math]::Max(1, [int][Math]::Round($img.Height * $scale))
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($img, 0, 0, $w, $h)
    } finally { $g.Dispose() }
    $bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;
const PS_AVATAR_ENCODED = Buffer.from(PS_AVATAR_SCRIPT, 'utf16le').toString('base64');

// 把本机头像准备成接口要求的静态 PNG（≤2 MiB、最长边 ≤4096、总像素 ≤8,388,608）。
// 本来的 avatar.png 已经合规就原样发；JPG/WebP/过大/APNG 走系统工具转成 512px 静态 PNG。
// 返回 { filename:'avatar.png', body:Buffer, cleanup } 或 null（没有头像/转换失败）。
export function prepareAvatarUpload(stateDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const run = opts.spawn || defaultSpawn;
  const src = findAvatarFile(stateDir);
  if (!src) return null;
  let srcBuf;
  try { srcBuf = fs.readFileSync(src); } catch { return null; }
  const srcInfo = inspectPng(srcBuf);
  if (path.basename(src) === 'avatar.png' && pngWithinLimits(srcInfo)) {
    return { filename: 'avatar.png', body: srcBuf, cleanup: () => {} };
  }
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-avatar-'));
    const out = path.join(tmpDir, 'avatar.png');
    if (platform === 'darwin') {
      run('/usr/bin/sips', ['-Z', String(AVATAR_TARGET_EDGE), '-s', 'format', 'png', src, '--out', out], { timeout: 30000 });
    } else if (platform === 'win32') {
      run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', PS_AVATAR_ENCODED,
      ], {
        timeout: 45000,
        env: Object.assign({}, opts.env || process.env, { YYJ_AVATAR_SRC: src, YYJ_AVATAR_DST: out }),
        stdio: 'ignore',
      });
    } else {
      // Linux/其它：有 ImageMagick 就用它；没有就跳过头像（记录/资料照常上传）
      run('magick', [src, '-resize', AVATAR_TARGET_EDGE + 'x' + AVATAR_TARGET_EDGE + '>', '-strip', 'PNG24:' + out], { timeout: 30000 });
    }
    if (!fs.existsSync(out)) { cleanupTempDir(tmpDir); return null; }
    const outBuf = fs.readFileSync(out);
    const outInfo = inspectPng(outBuf);
    if (!pngWithinLimits(outInfo)) { cleanupTempDir(tmpDir); return null; }
    return { filename: 'avatar.png', body: outBuf, cleanup: () => cleanupTempDir(tmpDir) };
  } catch {
    cleanupTempDir(tmpDir);
    return null;
  }
}

// ---------------------------------------------------------------- HTTP

function parseRetryAfter(headers) {
  const raw = headers && (headers['retry-after'] || headers['Retry-After']);
  if (raw == null) return null;
  const v = String(raw).trim();
  if (/^\d+$/.test(v)) return Math.min(120000, Number(v) * 1000);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.max(0, Math.min(120000, t - Date.now()));
  return null;
}

function defaultRequest({ token, filename, contentType, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const req = https.request({
      host: UPLOAD_HOST,
      port: 443,
      method: 'POST',
      path: '/api/history?upload=' + encodeURIComponent(filename),
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': contentType,
        'Content-Length': String(body.length),
        'Accept': 'application/json',
        'User-Agent': 'yyj-curve-uploader/1',
      },
      timeout: timeoutMs,
      // 不跟随重定向：https.request 本身不跟；这里显式关闭任何隐式行为
      rejectUnauthorized: true,
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > RESPONSE_MAX_BYTES) {
          const e = new Error('服务器响应过大');
          e.code = 'ERESPONSE';
          req.destroy(e);
          return;
        }
        chunks.push(c);
      });
      res.on('error', (e) => done(reject, e));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 代理错误可能不是 JSON */ }
        done(resolve, { status: res.statusCode || 0, headers: res.headers || {}, text, json });
      });
    });
    req.on('timeout', () => {
      const e = new Error('请求超时');
      e.code = 'ETIMEDOUT';
      req.destroy(e);
    });
    req.on('error', (e) => done(reject, e));
    req.end(body);
  });
}

function statusError(filename, status, serverMsg, json) {
  const tail = serverMsg ? '：' + String(serverMsg).replace(/\s+/g, ' ').slice(0, 240) : '';
  switch (status) {
    case 400: return new UploadError('服务器拒绝 ' + filename + '（400，文件内容或上传顺序有误）' + tail, { file: filename, status });
    case 401:
    case 403:
      return new UploadError('上传令牌无效或已失效（' + status + '）。请打开 https://ub.thregren.world 登录谱面查看器，在「我的账号 → 外部工具上传」重新生成令牌，再回到本工具更新上传令牌。', { file: filename, status });
    case 405: return new UploadError('上传接口返回 405（只接受 POST 请求）', { file: filename, status });
    case 413: return new UploadError(filename + ' 超过服务器大小限制（413）' + tail, { file: filename, status });
    case 415: return new UploadError('上传 ' + filename + ' 时 Content-Type 被服务器拒绝（415）' + tail, { file: filename, status });
    case 507: return new UploadError('谱面查看器存储空间不足（507），请稍后再试', { file: filename, status });
    default:
      if (status >= 300 && status < 400) {
        return new UploadError('服务器返回重定向（' + status + '），按约定不跟随重定向', { file: filename, status });
      }
      return new UploadError('上传 ' + filename + ' 失败：HTTP ' + status + tail, { file: filename, status });
  }
}

async function uploadOne({ token, filename, contentType, body, request, sleep: wait, log, onEvent, maxAttempts, retryDelays, timeoutMs }) {
  let lastMessage = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { onEvent('file', { file: filename, state: 'attempt', attempt, maxAttempts }); } catch {}
    let res;
    try {
      res = await request({ token, filename, contentType, body, timeoutMs });
    } catch (e) {
      const code = (e && e.code) || '';
      lastMessage = (e && e.message) || '网络错误';
      if (RETRYABLE_CODES.has(code) && attempt < maxAttempts) {
        const waitMs = retryDelays[attempt - 1] != null ? retryDelays[attempt - 1] : 3000;
        try { onEvent('file', { file: filename, state: 'retry', attempt, maxAttempts, waitMs, reason: lastMessage }); } catch {}
        log('上传 ' + filename + ' 网络错误（' + lastMessage + '），' + (waitMs / 1000) + ' 秒后重试（' + attempt + '/' + (maxAttempts - 1) + '）');
        if (waitMs > 0) await wait(waitMs);
        continue;
      }
      throw new UploadError('上传 ' + filename + ' 失败（网络错误：' + lastMessage + '）', { file: filename, code });
    }
    if (res && res.status === 200) {
      if (!res.json || typeof res.json !== 'object') {
        throw new UploadError('上传 ' + filename + ' 返回 200，但响应不是合法 JSON，无法确认是否保存成功', { file: filename, status: 200 });
      }
      return res.json;
    }
    const status = res ? res.status : 0;
    const serverMsg = res && res.json && typeof res.json.error === 'string'
      ? res.json.error
      : String((res && res.text) || '').trim().slice(0, 240);
    if (RETRYABLE_STATUS.has(status) && attempt < maxAttempts) {
      const waitMs = parseRetryAfter(res.headers) != null
        ? parseRetryAfter(res.headers)
        : (retryDelays[attempt - 1] != null ? retryDelays[attempt - 1] : 3000);
      lastMessage = 'HTTP ' + status;
      try { onEvent('file', { file: filename, state: 'retry', attempt, maxAttempts, waitMs, status }); } catch {}
      log('上传 ' + filename + ' 收到 HTTP ' + status + '，' + (waitMs / 1000) + ' 秒后重试（' + attempt + '/' + (maxAttempts - 1) + '）');
      if (waitMs > 0) await wait(waitMs);
      continue;
    }
    throw statusError(filename, status, serverMsg, res && res.json);
  }
  throw new UploadError('上传 ' + filename + ' 失败：重试次数已用完（' + lastMessage + '）', { file: filename });
}

function summarize(filename, json) {
  if (filename === 'records.json') {
    const added = json.added == null ? '?' : json.added;
    const dup = json.duplicates == null ? '?' : json.duplicates;
    return 'records.json：新增 ' + added + ' 条，重复 ' + dup + ' 条' + (json.changed ? '，服务器已更新分析数据' : '');
  }
  return filename + '：已保存';
}

// ---------------------------------------------------------------- 主流程

// 把 bundle.records 按服务端限制切批：每批 1–50000 条、≤64 MiB、单条 ≤128 KiB。
export function splitRecordBatches(records) {
  const batches = [];
  let cur = [];
  let curBytes = 2; // "[]"
  for (const r of records) {
    const text = JSON.stringify(r);
    const bytes = Buffer.byteLength(text);
    if (bytes > RECORD_ITEM_MAX_BYTES) throw new UploadError('records 中存在超过 128 KiB 的单条记录');
    const extra = bytes + (cur.length ? 1 : 0);
    if (cur.length && (cur.length >= RECORDS_MAX_COUNT || curBytes + extra > RECORDS_MAX_BYTES)) {
      batches.push(Buffer.from(JSON.stringify(cur)));
      cur = [];
      curBytes = 2;
    }
    cur.push(r);
    curBytes += bytes + (cur.length > 1 ? 1 : 0);
  }
  if (cur.length) batches.push(Buffer.from(JSON.stringify(cur)));
  return batches;
}

function resolveBundlePath(opts) {
  if (opts.bundleFile) return opts.bundleFile;
  if (!opts.stateDir) return null;
  try {
    const roleid = opts.roleid || readActiveRoleid(opts.stateDir);
    if (!roleid) return null;
    const f = path.join(profileDir(opts.stateDir, roleid), bundleName(roleid));
    return fs.existsSync(f) ? f : null;
  } catch { return null; }
}

export async function uploadSnapshot(opts = {}) {
  const stateDir = opts.stateDir || '';
  const token = validateToken(opts.token);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
  const safeEvent = (type, data) => { try { onEvent(type, data); } catch { /* 进度回调出错不影响上传 */ } };
  const request = opts.request || defaultRequest;
  const wait = opts.sleep || sleep;
  const maxAttempts = Math.max(1, Math.min(10, Number(opts.maxAttempts) || 3));
  const retryDelays = Array.isArray(opts.retryDelays) ? opts.retryDelays : [1000, 3000];
  const timeoutMs = Number(opts.timeoutMs) || 150000;
  const prepareAvatar = typeof opts.prepareAvatar === 'function' ? opts.prepareAvatar : prepareAvatarUpload;

  let recordsBatches = [];
  let playerBuf = null;
  let playerSkipped = '';
  let avatar = null;
  let avatarSkipped = '';
  let bundleInfo = null;

  const bundleFile = resolveBundlePath(opts);
  if (bundleFile) {
    let b;
    try { b = JSON.parse(fs.readFileSync(bundleFile, 'utf8')); } catch (e) { throw new UploadError('数据包不是合法 JSON：' + e.message); }
    try { validateBundle(b); } catch (e) { throw new UploadError('数据包格式/内容检查失败：' + e.message); }
    if (!b.records.length && !b.player && !b.avatarPngBase64) throw new UploadError('数据包为空：没有玩家资料、头像或游玩记录');
    recordsBatches = splitRecordBatches(b.records);
    if (b.player) playerBuf = Buffer.from(JSON.stringify({ fetchedAt: b.player.fetchedAt, normalized: b.player.normalized }));
    else playerSkipped = '数据包没有玩家资料，已跳过 player.json';
    if (b.avatarPngBase64) {
      const buf = Buffer.from(b.avatarPngBase64, 'base64');
      const info = inspectPng(buf);
      if (!info || !pngWithinLimits(info)) throw new UploadError('数据包内嵌头像不是合规的静态 PNG（≤2 MiB、最长边 ≤4096、静态）');
      avatar = { body: buf, cleanup: () => {} };
    } else if (!b.player) {
      avatarSkipped = '玩家资料缺失，已跳过头像';
    } else {
      avatarSkipped = '数据包没有头像，已跳过头像';
    }
    bundleInfo = { roleid: b.roleid, source: b.source, file: bundleFile, summary: bundleSummary(b) };
  } else {
    if (!stateDir) throw new UploadError('没有指定数据目录');
    if (opts.roleid) throw new UploadError('找不到角色 ' + opts.roleid + ' 的数据包');
    const recordsPath = path.join(stateDir, 'records.json');
    if (!fs.existsSync(recordsPath)) throw new UploadError('还没有可上传的 records.json 或玩家数据包，请先抓取一次游戏数据');
    const recordsBuf = fs.readFileSync(recordsPath);
    validateRecords(recordsBuf);
    recordsBatches = [recordsBuf];

    // 玩家资料：缺失或不合格只跳过这一份，不拖累已校验的 records
    const playerPath = path.join(stateDir, 'player.json');
    if (fs.existsSync(playerPath)) {
      const buf = fs.readFileSync(playerPath);
      try { validatePlayer(buf); playerBuf = buf; } catch (e) { playerSkipped = 'player.json 已跳过：' + e.message; }
    } else {
      playerSkipped = '没有 player.json，已跳过玩家资料';
    }

    // 头像：必须先有玩家资料（首次上传头像的接口要求），资料不合格/缺失时头像也跳过
    const avatarSrc = findAvatarFile(stateDir);
    if (!avatarSrc) avatarSkipped = '没有头像文件，已跳过头像';
    else if (!playerBuf) avatarSkipped = '玩家资料未上传，已跳过头像（首次上传头像前账号需已有玩家资料）';
    else {
      try { avatar = await prepareAvatar(stateDir, opts.avatarOptions || {}); } catch { avatar = null; }
      if (!avatar || !Buffer.isBuffer(avatar.body)) {
        avatar = null;
        avatarSkipped = '头像无法转换成符合要求的静态 PNG（≤2 MiB、最长边 ≤4096），已跳过头像上传';
      }
    }
  }

  const planned = [];
  if (recordsBatches.length) planned.push('records.json');
  if (playerBuf) planned.push('player.json');
  if (avatar) planned.push('avatar.png');
  if (!planned.length) throw new UploadError('没有可上传的数据');
  const skippedAll = [playerSkipped, avatarSkipped].filter(Boolean);
  safeEvent('start', { files: planned, skipped: skippedAll, roleid: bundleInfo ? bundleInfo.roleid : null });
  log('准备上传到 ' + UPLOAD_HOST + '：' + planned.join('、') + (bundleInfo ? '（角色 ' + bundleInfo.roleid + '）' : '') + (skippedAll.length ? '（跳过：' + skippedAll.join('；') + '）' : ''));
  for (const s of skippedAll) {
    log('  ' + s);
    safeEvent('file', { file: s.startsWith('player.json') || s.startsWith('数据包没有玩家资料') ? 'player.json' : 'avatar.png', state: 'skip', message: s });
  }

  const results = [];
  const uploadCtx = { token, request, sleep: wait, log, onEvent: safeEvent, maxAttempts, retryDelays, timeoutMs };
  try {
    if (recordsBatches.length) {
      const agg = { added: 0, duplicates: 0, changed: false };
      const n = recordsBatches.length;
      for (let i = 0; i < n; i++) {
        const b = recordsBatches[i];
        log('上传 records.json' + (n > 1 ? '（第 ' + (i + 1) + '/' + n + ' 批）' : '') + '（' + b.length + ' 字节）…');
        const j = await uploadOne(Object.assign({}, uploadCtx, { filename: 'records.json', contentType: 'application/json', body: b }));
        agg.added += Number(j.added) || 0;
        agg.duplicates += Number(j.duplicates) || 0;
        agg.changed = agg.changed || !!j.changed;
        if (n > 1) {
          const one = summarize('records.json', j);
          log('  第 ' + (i + 1) + '/' + n + ' 批：' + one);
          safeEvent('file', { file: 'records.json', state: 'batch', batch: i + 1, batches: n, message: one, response: j });
        }
      }
      const recSummary = summarize('records.json', agg) + (n > 1 ? '（分 ' + n + ' 批）' : '');
      log('  ' + recSummary);
      safeEvent('file', { file: 'records.json', state: 'done', message: recSummary, response: agg });
      results.push({ file: 'records.json', ok: true, response: agg, summary: recSummary, batches: n });
    }

    if (playerBuf) {
      log('上传 player.json（' + playerBuf.length + ' 字节）…');
      const pJson = await uploadOne(Object.assign({}, uploadCtx, { filename: 'player.json', contentType: 'application/json', body: playerBuf }));
      const pSummary = summarize('player.json', pJson);
      log('  ' + pSummary);
      safeEvent('file', { file: 'player.json', state: 'done', message: pSummary, response: pJson });
      results.push({ file: 'player.json', ok: true, response: pJson, summary: pSummary });
    }

    if (avatar) {
      log('上传 avatar.png（' + avatar.body.length + ' 字节）…');
      const aJson = await uploadOne(Object.assign({}, uploadCtx, { filename: 'avatar.png', contentType: 'image/png', body: avatar.body }));
      const aSummary = summarize('avatar.png', aJson);
      log('  ' + aSummary);
      safeEvent('file', { file: 'avatar.png', state: 'done', message: aSummary, response: aJson });
      results.push({ file: 'avatar.png', ok: true, response: aJson, summary: aSummary });
    }
  } catch (e) {
    const err = e instanceof UploadError ? e : new UploadError((e && e.message) || String(e));
    safeEvent('error', { message: err.message, file: err.file, status: err.status });
    throw err;
  } finally {
    try { if (avatar && typeof avatar.cleanup === 'function') avatar.cleanup(); } catch {}
  }

  const summary = results.map((r) => r.summary).join('；') + (skippedAll.length ? '；' + skippedAll.join('；') : '');
  safeEvent('done', { summary, roleid: bundleInfo ? bundleInfo.roleid : null, results: results.map((r) => ({ file: r.file, ok: true, response: r.response })), skipped: skippedAll });
  return { ok: true, summary, results, skipped: skippedAll, roleid: bundleInfo ? bundleInfo.roleid : null, bundle: bundleInfo };
}
