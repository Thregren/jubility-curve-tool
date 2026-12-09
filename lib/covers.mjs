// lib/covers.mjs — 封面（曲绘）缓存：下载 / 缩略图 / 清单的唯一实现。
//
// 契约：docs/dev-contract-v1.2.md §2，以及主控 2026-12-08 的更新（以更新为准）：
//   - 缩略图是 JPEG、长边 96px、质量 80（报告要 base64 内联进 out/report.html，
//     96px JPEG 约 3.7 KB/张；96px PNG 会是 20 KB/张，撑爆报告）。
//   - 不再生成 covers/placeholder.png：占位图由报告侧纯 CSS 画。
//   - 报告和手机长图使用 loadReportThumbs()，合并本地缓存与内置的 10 级曲绘。
//
// 目录（全部在 covers/ 下，.gitignore 已忽略）：
//   by-id/<sid>.png   原图缓存（唯一落盘位置）
//   thumb/<sid>.jpg   缩略图（长边 96px JPEG q80）
//   manifest.json     清单（所有曲目都有条目，失败的也留）
//   thumbs.json       缩略图索引 [{sid,file,bytes,w,h,fmt:'jpeg',at}]
//   pics.json         harvest 收来的 sid → {pic,name,artist}（由 covers.mjs 维护）
//
// 不新增 npm 依赖：缩略图优先用系统自带能力（darwin `sips` / win32 PowerShell + System.Drawing），
// 再退 magick / convert；都没有就**跳过缩略图**（thumb 记 null，报告显示占位），
// 绝不复制原图冒充缩略图（原图 120 KB × 309 会把内联报告撑到 60 MB）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LEVEL_10_ASSET_DIR } from './level-grid-catalog.mjs';

const execFileAsync = promisify(execFile);

const ROOT = path.dirname(import.meta.dirname);
export const COVER_DIR = path.join(ROOT, 'covers');

const MANIFEST_NAME = 'manifest.json';
const PICS_NAME = 'pics.json';
const THUMBS_NAME = 'thumbs.json';
const BY_ID_DIR = 'by-id';
const THUMB_DIR = 'thumb';

const MIN_BYTES = 2048;           // 「已有原图」的门槛：> 2KB 才算数（契约 §2.3）
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 16;       // 封面站是 CDN，别打太狠
const RETRY_DELAYS = [300, 900, 1800];   // 重试 3 次，指数退避（契约 §2.3）
const TIMEOUT_MS = 30000;
const MAX_BYTES = 16 * 1024 * 1024;
const THUMB_EDGE = 96;
const THUMB_QUALITY = 80;
const UA = 'yyj-covers/1.2 (+node)';
const DEFAULT_THUMB_MAX_BYTES = 32 * 1024;   // loadThumbs 单张上限，超了不进 HTML

const byIdRel = (sid) => BY_ID_DIR + '/' + sid + '.png';
const thumbRel = (sid) => THUMB_DIR + '/' + sid + '.jpg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 小工具

function statSafe(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function existsNonEmpty(file) {
  const st = statSafe(file);
  return !!(st && st.isFile() && st.size > 0);
}

function isHttpUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === 'http:' || x.protocol === 'https:';
  } catch { return false; }
}

const warned = new Set();
// 同一类警告只打一次（后端缺失、目录没权限…），不然 309 首会刷屏
function warnOnce(key, msg) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(msg);
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.part';
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function sha1File(file) {
  try { return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

const isJpegBuf = (buf) => buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;

// 只读文件头拿尺寸：PNG 读 IHDR，JPEG 扫 SOF 段
function imageSize(file) {
  let buf = null;
  try { buf = fs.readFileSync(file); } catch { return null; }
  if (buf.length >= 24 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), fmt: 'png' };
  }
  if (buf.length >= 4 && isJpegBuf(buf)) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xd9 || m === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      // SOF0/1/2/3/5/6/7/9/10/11/13/14/15（排除 DHT=C4、JPG=C8、DAC=CC）
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), fmt: 'jpeg' };
      }
      i += 2 + len;
    }
  }
  return null;
}

function findInPath(bin) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return null;
}

// ---------------------------------------------------------------- 路径

/** covers/thumb/<sid>.jpg 的绝对路径（长边 96px JPEG） */
export function thumbPath(sid) {
  return path.join(COVER_DIR, THUMB_DIR, String(sid) + '.jpg');
}

// ---------------------------------------------------------------- manifest / pics / thumbs（读）

function manifestFile(dir = COVER_DIR) {
  return path.join(dir, MANIFEST_NAME);
}

export function readManifest(dir = COVER_DIR) {
  const out = new Map();
  let list = null;
  try { list = JSON.parse(fs.readFileSync(manifestFile(dir), 'utf8')); } catch { return out; }
  const arr = Array.isArray(list) ? list : (list && Array.isArray(list.items) ? list.items : []);
  for (const e of arr) {
    if (!e || typeof e !== 'object') continue;
    const sid = e.sid != null ? String(e.sid) : '';
    if (sid) out.set(sid, e);
  }
  return out;
}

export function readPics(dir = COVER_DIR) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, PICS_NAME), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

function readThumbs(dir = COVER_DIR) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(dir, THUMBS_NAME), 'utf8'));
    return Array.isArray(a) ? a.filter((e) => e && e.sid != null) : [];
  } catch {
    return [];
  }
}

function writeManifest(list, dir = COVER_DIR) {
  const sorted = list.slice().sort((a, b) => String(a.sid).localeCompare(String(b.sid)));
  writeFileAtomic(manifestFile(dir), JSON.stringify(sorted, null, 1) + '\n');
  return sorted;
}

function writeThumbs(list, dir = COVER_DIR) {
  const sorted = list.slice().sort((a, b) => String(a.sid).localeCompare(String(b.sid)));
  writeFileAtomic(path.join(dir, THUMBS_NAME), JSON.stringify(sorted, null, 1) + '\n');
  return sorted;
}

// 老版本清单（没有 ok/thumb/sha1）统一成契约 §2.2 的形状，顺便核一下磁盘现状
function normalizeEntry(e, dir) {
  const sid = e && e.sid != null ? String(e.sid) : '';
  if (!sid) return null;
  const st = statSafe(path.join(dir, byIdRel(sid)));
  const th = statSafe(path.join(dir, thumbRel(sid)));
  return {
    sid,
    title: e.title || '',
    artist: e.artist || '',
    gen: e.gen || '',
    unlock: e.unlock || '',
    diffs: Array.isArray(e.diffs) ? e.diffs : [],
    pic: e.pic || '',
    file: st ? byIdRel(sid) : null,
    thumb: th ? thumbRel(sid) : null,
    bytes: st ? st.size : (Number(e.bytes) || 0),
    sha1: e.sha1 || null,
    fetchedAt: e.fetchedAt || null,
    source: e.source || 'cache',
    ok: !!st,
    err: st ? null : (e.err || 'no-file'),
  };
}

/**
 * 清单 → 渲染索引。
 *   bySid[sid] = { thumb: 缩略图绝对路径, rel: 'thumb/<sid>.jpg', bytes, file }
 *                只包含「缩略图文件真的存在」的曲目；
 *   missing    = 清单里没有可用缩略图的 sid。
 * manifest 可传数组、Map 或 null（null 时现读 covers/manifest.json）。
 * dir 是为了测试能指到临时目录，正常调用不用传。
 */
export function coverIndex(manifest, dir = COVER_DIR) {
  const list = manifest == null
    ? [...readManifest(dir).values()]
    : (manifest instanceof Map ? [...manifest.values()] : Array.from(manifest));
  const bySid = {};
  const missing = [];
  for (const e of list) {
    if (!e || e.sid == null) continue;
    const sid = String(e.sid);
    const rel = typeof e.thumb === 'string' && e.thumb ? e.thumb : thumbRel(sid);
    const abs = path.join(dir, rel);
    const st = statSafe(abs);
    if (e.ok && st && st.size > 0) {
      bySid[sid] = {
        thumb: abs,
        rel,
        bytes: st.size,
        file: e.file || (existsNonEmpty(path.join(dir, byIdRel(sid))) ? byIdRel(sid) : null),
      };
    } else {
      missing.push(sid);
    }
  }
  return { bySid, missing };
}

/**
 * harvest 截包正文：往 <file> 追加一行 JSON（一行一条 ndjson，只追加不覆盖）。
 * 内容由调用方决定；返回追加的字节数，方便上层统计。
 */
export function appendCaptureLine(file, rec) {
  const line = JSON.stringify(rec) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line);
  return Buffer.byteLength(line);
}

// ---------------------------------------------------------------- loadThumbs（报告入口）

const thumbCache = new Map();
function clearThumbCache() { thumbCache.clear(); }

// thumbs.json 丢了但文件还在（手工删过）时兜底扫目录
function scanThumbDir(dir) {
  let names = [];
  try { names = fs.readdirSync(path.join(dir, THUMB_DIR)); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/\.jpe?g$/i.test(n)) continue;
    out.push({ sid: n.replace(/\.jpe?g$/i, ''), file: THUMB_DIR + '/' + n });
  }
  return out;
}

/**
 * 读 thumbs.json + 缩略图文件，返回可以直接塞进 HTML 的 data URI。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir=COVER_DIR]
 * @param {number} [opts.maxBytes=32768] 单张上限，超了进 missing（内联是要塞进 HTML 的）
 * @returns {{bySid: Map<string,{uri:string,bytes:number,w:number|null,h:number|null}>,
 *            missing: string[], totalBytes: number}}
 *   uri 形如 `data:image/jpeg;base64,…`；缺文件 / 不是 JPEG / 超过 maxBytes 的条目跳过并进 missing。
 *   同一进程内重复调用不重复读盘（结果按 dir+maxBytes 缓存一次）。
 */
export function loadThumbs(opts = {}) {
  const dir = opts.dir || COVER_DIR;
  const maxBytes = Number.isFinite(opts.maxBytes) ? Number(opts.maxBytes) : DEFAULT_THUMB_MAX_BYTES;
  const key = dir + '\u0000' + maxBytes;
  const hit = thumbCache.get(key);
  if (hit) return hit;

  let entries = readThumbs(dir);
  if (!entries.length) entries = scanThumbDir(dir);

  const bySid = new Map();
  const missing = [];
  let totalBytes = 0;
  for (const e of entries) {
    const sid = String(e.sid);
    const rel = typeof e.file === 'string' && e.file ? e.file : thumbRel(sid);
    let buf = null;
    try { buf = fs.readFileSync(path.join(dir, rel)); } catch { missing.push(sid); continue; }
    if (!buf.length) { missing.push(sid); continue; }
    if (maxBytes > 0 && buf.length > maxBytes) { missing.push(sid); continue; }
    if (!isJpegBuf(buf)) { missing.push(sid); continue; }   // 只内联真 JPEG，data URI 的 mime 才对得上
    const dim = (e.w && e.h) ? { w: e.w, h: e.h } : (imageSize(path.join(dir, rel)) || { w: null, h: null });
    bySid.set(sid, {
      uri: 'data:image/jpeg;base64,' + buf.toString('base64'),
      bytes: buf.length,
      w: dim.w,
      h: dim.h,
    });
    totalBytes += buf.length;
  }
  const out = { bySid, missing, totalBytes };
  thumbCache.set(key, out);
  return out;
}

/** 10 级曲绘优先使用随程序分发的缩略图，其他曲目从本地缓存读取。 */
export function loadReportThumbs() {
  return new Map([...loadThumbs().bySid, ...loadThumbs({ dir: LEVEL_10_ASSET_DIR }).bySid]);
}

// ---------------------------------------------------------------- 缩略图（JPEG 96px q80）

let backendsCache = null;
function thumbBackends() {
  if (backendsCache) return backendsCache;
  const list = [];
  if (process.platform === 'darwin') list.push('sips');
  else if (process.platform === 'win32') list.push('powershell');
  // cwebp 只能出 WebP，写 .jpg 会让 data URI 的 mime 对不上，所以不列它
  for (const b of ['magick', 'convert']) if (findInPath(b)) list.push(b);
  backendsCache = list;
  return list;
}

const PS_SCRIPT = [
  'Add-Type -AssemblyName System.Drawing',
  '$src = [System.Drawing.Image]::FromFile($env:YYJ_THUMB_SRC)',
  'try {',
  '  $max = [double]$env:YYJ_THUMB_EDGE',
  '  $scale = [Math]::Min($max / $src.Width, $max / $src.Height)',
  '  if ($scale -gt 1) { $scale = 1 }',
  '  $w = [int][Math]::Max(1, [Math]::Round($src.Width * $scale))',
  '  $h = [int][Math]::Max(1, [Math]::Round($src.Height * $scale))',
  '  $bmp = New-Object System.Drawing.Bitmap($w, $h)',
  '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
  '  $g.Clear([System.Drawing.Color]::White)',
  '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
  '  $g.DrawImage($src, 0, 0, $w, $h)',
  '  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }',
  '  $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
  '  $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$env:YYJ_THUMB_QUALITY)',
  '  $bmp.Save($env:YYJ_THUMB_DST, $codec, $ep)',
  '  $g.Dispose(); $bmp.Dispose()',
  '} finally { $src.Dispose() }',
].join('\n');

function runThumbBackend(backend, src, dst, edge, quality) {
  const opt = { timeout: 60000, windowsHide: true };
  if (backend === 'sips') {
    return execFileAsync('sips', ['-Z', String(edge), '-s', 'format', 'jpeg',
      '-s', 'formatOptions', String(quality), src, '--out', dst], opt);
  }
  if (backend === 'powershell') {
    return execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT,
    ], Object.assign({}, opt, {
      env: { ...process.env, YYJ_THUMB_SRC: src, YYJ_THUMB_DST: dst,
        YYJ_THUMB_EDGE: String(edge), YYJ_THUMB_QUALITY: String(quality) },
    }));
  }
  return execFileAsync(backend, [src, '-resize', edge + 'x' + edge + '>', '-quality',
    String(quality), '-strip', dst], opt);
}

/**
 * 生成缩略图：长边缩到 96px 的 JPEG（质量 80），同步覆盖 dst。
 * 后端优先级：darwin `sips` / win32 PowerShell+System.Drawing → magick → convert
 * → 都没有就跳过（ok:false，不复制原图，只 warn 一次）。
 * @returns {Promise<{ok:boolean,bytes:number,how:'sips'|'powershell'|'magick'|'convert'|'none',
 *   w?:number|null,h?:number|null,fmt?:string,err?:string}>}
 */
export async function makeThumb(src, dst, { edge = THUMB_EDGE, quality = THUMB_QUALITY } = {}) {
  const st = statSafe(src);
  if (!st || !st.isFile() || st.size === 0) return { ok: false, bytes: 0, how: 'none', err: 'src-missing' };
  try { fs.mkdirSync(path.dirname(dst), { recursive: true }); } catch (e) {
    return { ok: false, bytes: 0, how: 'none', err: e.message };
  }
  const backends = thumbBackends();
  if (!backends.length) {
    warnOnce('thumb-none', '没有可用的缩略图后端（sips / PowerShell / magick / convert），缩略图留空：' + src);
    return { ok: false, bytes: 0, how: 'none', err: 'no-thumb-backend' };
  }
  const errors = [];
  for (const backend of backends) {
    try { fs.unlinkSync(dst); } catch {}   // 别让上次的残图冒充成功
    try {
      await runThumbBackend(backend, src, dst, edge, quality);
      const out = statSafe(dst);
      if (!out || out.size === 0) throw new Error('没有产出文件');
      const dim = imageSize(dst) || {};
      return { ok: true, bytes: out.size, how: backend, w: dim.w ?? null, h: dim.h ?? null, fmt: 'jpeg' };
    } catch (e) {
      errors.push(backend + ': ' + e.message);
    }
  }
  warnOnce('thumb-fail', '缩略图生成失败（' + errors.join(' | ') + '），缩略图留空：' + src);
  return { ok: false, bytes: 0, how: 'none', err: 'thumb-failed', errors };
}

// 只有进入 10 级总表的封面需要更大的版本，离线报告仍使用普通缩略图显示页面。
export async function loadGridExportCovers(charts, dir = COVER_DIR) {
  const played = new Map();
  for (const { sid, vp } of charts) {
    if (/^[\w-]+$/.test(sid)) played.set(String(sid), vp > 0 || played.get(String(sid)) === true);
  }
  const songs = [...played];
  const covers = Object.create(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, songs.length) }, async () => {
    while (next < songs.length) {
      const [sid, hasScore] = songs[next++];
      const [edge, quality] = hasScore ? [320, 80] : [224, 60];
      const src = path.join(dir, byIdRel(sid));
      const original = statSafe(src);
      if (!original?.size) continue;
      const dest = path.join(dir, 'export-' + edge + '-' + quality, sid + '.jpg');
      if ((statSafe(dest)?.mtimeMs ?? -1) < original.mtimeMs) {
        const tmp = dest + '.' + crypto.randomUUID() + '.jpg';
        try {
          const result = await makeThumb(src, tmp, { edge, quality });
          if (result.ok) fs.renameSync(tmp, dest);
        } catch { /* 普通缩略图仍可用于导出 */ }
        finally { try { fs.unlinkSync(tmp); } catch {} }
      }
      try {
        const buf = fs.readFileSync(dest);
        if (isJpegBuf(buf)) covers[sid] = 'data:image/jpeg;base64,' + buf.toString('base64');
      } catch { /* 本地没有可用的导出封面 */ }
    }
  }));
  return covers;
}

// ---------------------------------------------------------------- 下载

function imageMagic(buf) {
  if (buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;               // PNG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;                                   // JPEG
  if (buf.toString('latin1', 0, 3) === 'GIF') return true;                                                   // GIF
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return true;      // WebP
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true;                                                      // BMP
  return false;
}

async function fetchImageBytes(url, o) {
  const f = o.fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('NO_FETCH');
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(new Error('TIMEOUT')); } catch {} }, o.timeoutMs);
  try {
    const res = await f(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'image/png,image/*;q=0.9,*/*;q=0.5' },
    });
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '?'));
    const ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('EMPTY');
    if (buf.length > o.maxBytes) throw new Error('TOO_BIG(' + buf.length + ')');
    // CDN 出错时可能回一张 HTML 错误页；别把垃圾当封面缓存起来
    if (!/^image\//i.test(ct) && !imageMagic(buf)) throw new Error('NOT_IMAGE');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadTo(url, dest, o) {
  const delays = o.retryDelays;
  let last = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1] || 0);
    try {
      const buf = await fetchImageBytes(url, o);
      const tmp = dest + '.' + process.pid + '.part';
      fs.writeFileSync(tmp, buf);
      try {
        fs.renameSync(tmp, dest);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
      return {
        bytes: buf.length,
        sha1: crypto.createHash('sha1').update(buf).digest('hex'),
        attempts: attempt + 1,
      };
    } catch (e) {
      last = e;
      if (attempt < delays.length && o.log) {
        o.log('封面重试 ' + (attempt + 1) + '/' + delays.length + '：' + url + '（' + e.message + '）');
      }
    }
  }
  const err = new Error(last ? last.message : 'FAILED');
  err.attempts = delays.length + 1;
  throw err;
}

// ---------------------------------------------------------------- syncCovers

function normUrl(v) {
  if (v == null) return '';
  if (typeof v === 'object') return String(v.pic || '');
  return String(v);
}

/**
 * 同步封面：下载原图（by-id）→ 生成 96px JPEG 缩略图（thumb）→ 写 manifest/thumbs.json。
 * covers.mjs / fetch.mjs 唯一的下载入口。
 *
 * @param {object} opts
 * @param {object|Map|null} opts.pics  已知封面地址：{ sid: 'https://…' }，值也可以直接给
 *                                     { pic, title, artist, gen, unlock, diffs } 补元数据
 * @param {Array|null} opts.sids       只有 id 的曲目（从 songs-meta / tags 来），元素可以是
 *                                     'sid' 或 { sid, pic?, title?, … }
 * @param {object|Map|null} opts.meta  songs-meta.json（补 title/gen/unlock）
 * @param {number} [opts.concurrency=6] 1..16
 * @param {boolean} [opts.force=false] 已存在也重下 / 重出缩略图
 * @param {boolean} [opts.thumbsOnly=false] 只补缩略图，不下载原图（covers.mjs --thumbs-only）
 * @param {(p:{done:number,total:number,ok:number,failed:number,skipped:number,bytes:number,current:object})=>void} [opts.onProgress]
 * @param {(msg:string)=>void} [opts.log]                日志（重试等）；默认不打印
 * @param {Function} [opts.fetchImpl]                    注入 fetch（测试用）
 * @param {number[]} [opts.retryDelays=[300,900,1800]]   重试退避（测试用）
 * @param {string} [opts.dir=COVER_DIR]                  输出根目录（测试用）
 * @returns {Promise<{ok:number,failed:number,skipped:number,downloaded:number,bytes:number,
 *   thumbs:number,missing:string[],manifest:object[]}>}
 *   ok        成功数（新下载 + 命中缓存跳过；thumbsOnly 下 = 原图已存在的曲目数）
 *   failed    失败数（无封面地址 / 地址无效 / 下载失败 / thumbsOnly 下缺原图）
 *   skipped   命中缓存没下载的数量
 *   bytes     本次真正下载的字节数（跳过的不算）
 *   thumbs    本次新生成（或重生成）的缩略图数量
 *   missing   本次处理范围内没有可用缩略图的 sid（报告显示 CSS 占位）
 *   manifest  合并后的完整清单（含历史条目），与磁盘上的 covers/manifest.json 一致
 */
export async function syncCovers({
  pics = null,
  sids = null,
  meta = null,
  concurrency = DEFAULT_CONCURRENCY,
  force = false,
  thumbsOnly = false,
  onProgress = null,
  log = null,
  fetchImpl = null,
  retryDelays = RETRY_DELAYS,
  dir = COVER_DIR,
} = {}) {
  if (!pics && !sids) throw new Error('syncCovers 需要 pics 或 sids 至少一个来源');
  if (!pics && sids && !sids.length) return emptyResult(dir);

  const conc = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(Number(concurrency) || DEFAULT_CONCURRENCY)));
  const metaOf = (sid) => {
    if (!meta) return {};
    if (meta instanceof Map) return meta.get(sid) || {};
    return meta[sid] || {};
  };
  const harvestPics = readPics(dir);
  const prev = readManifest(dir);

  // 把两个来源整理成一份去重清单；pic 来自哪决定 manifest 的 source
  const targets = new Map();
  const addTarget = (rawSid, rawVal) => {
    const extra = rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) ? rawVal : null;
    const sid = rawSid != null ? String(rawSid) : (extra && extra.sid != null ? String(extra.sid) : '');
    if (!sid) return;
    const t = targets.get(sid) || { sid, pic: '', picSrc: '', diffs: [], title: '', artist: '', gen: '', unlock: '' };
    // 先来的地址优先：pics（records.json 的 detail）> harvest 缓存
    const given = normUrl(rawVal);
    if (given && !t.pic) { t.pic = given; t.picSrc = 'detail'; }
    if (!t.pic) {
      const hp = harvestPics[sid];
      if (hp && hp.pic) { t.pic = String(hp.pic); t.picSrc = 'harvest'; }
    }
    if (extra) {
      if (extra.title) t.title = String(extra.title);
      if (extra.artist) t.artist = String(extra.artist);
      if (extra.gen) t.gen = String(extra.gen);
      if (extra.unlock) t.unlock = String(extra.unlock);
      if (Array.isArray(extra.diffs)) t.diffs = extra.diffs.slice();
    }
    targets.set(sid, t);
  };

  if (pics) {
    const it = pics instanceof Map ? pics.entries() : Object.entries(pics);
    for (const [sid, val] of it) addTarget(sid, val);
  }
  if (sids) {
    for (const item of sids) {
      if (item && typeof item === 'object') addTarget(item.sid, item);
      else addTarget(item, null);
    }
  }

  // meta 补元数据（曲名/世代/解禁），harvest 缓存兜底
  for (const t of targets.values()) {
    const m = metaOf(t.sid) || {};
    const hp = harvestPics[t.sid] || {};
    t.title = t.title || m.title || hp.name || t.sid;
    t.artist = t.artist || m.artist || hp.artist || '';
    t.gen = t.gen || m.gen || hp.gen || '';
    t.unlock = t.unlock || m.unlock || '';
    if (!t.diffs.length && Array.isArray(m.diffs)) t.diffs = m.diffs.slice();
  }

  for (const sub of [BY_ID_DIR, THUMB_DIR]) {
    try { fs.mkdirSync(path.join(dir, sub), { recursive: true }); } catch (e) {
      warnOnce('mkdir-' + sub, '无法创建目录 ' + path.join(dir, sub) + '：' + e.message);
    }
  }

  const list = [...targets.values()];
  const total = list.length;
  const counters = { done: 0, ok: 0, failed: 0, skipped: 0, downloaded: 0, bytes: 0, thumbs: 0 };
  const runEntries = new Map();

  const report = (current) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        done: counters.done,
        total,
        ok: counters.ok,
        failed: counters.failed,
        skipped: counters.skipped,
        bytes: counters.bytes,
        current,
      });
    } catch {}
  };

  report(null);

  const processOne = async (t) => {
    const sid = t.sid;
    const dest = path.join(dir, byIdRel(sid));
    const th = path.join(dir, thumbRel(sid));
    const old = prev.get(sid) || null;
    const st = statSafe(dest);
    const entry = {
      sid,
      title: t.title || sid,
      artist: t.artist || '',
      gen: t.gen || '',
      unlock: t.unlock || '',
      diffs: Array.isArray(t.diffs) ? t.diffs : [],
      pic: t.pic || '',
      file: null,
      thumb: null,
      bytes: 0,
      sha1: null,
      fetchedAt: null,
      source: t.picSrc || 'detail',
      ok: false,
      err: null,
    };

    let status = 'failed';
    const haveOrig = !!(st && st.isFile() && st.size > 0);
    if (thumbsOnly) {
      // 只补缩略图：一律不下载，原图在就用，不在就记失败
      if (haveOrig) {
        entry.ok = true;
        entry.file = byIdRel(sid);
        entry.bytes = st.size;
        entry.source = 'cache';
        entry.fetchedAt = (old && old.fetchedAt) || st.mtime.toISOString();
        entry.sha1 = (old && old.sha1 && Number(old.bytes) === st.size) ? old.sha1 : sha1File(dest);
        counters.skipped++;
        counters.ok++;
        status = 'skipped';
      } else {
        entry.err = 'no-file';
        counters.failed++;
      }
    } else if (!force && st && st.isFile() && st.size > MIN_BYTES) {
      // 命中缓存：> 2KB 就当拿到了（契约 §2.3）
      entry.ok = true;
      entry.file = byIdRel(sid);
      entry.bytes = st.size;
      entry.source = 'cache';
      entry.fetchedAt = (old && old.fetchedAt) || st.mtime.toISOString();
      entry.sha1 = (old && old.sha1 && Number(old.bytes) === st.size) ? old.sha1 : sha1File(dest);
      counters.skipped++;
      counters.ok++;
      status = 'skipped';
    } else if (!t.pic) {
      entry.err = 'no-pic';
      counters.failed++;
    } else if (!isHttpUrl(t.pic)) {
      entry.err = 'bad-pic';   // 无 http(s) 的地址，重试也没意义（契约 §2.3）
      counters.failed++;
    } else {
      try {
        const got = await downloadTo(t.pic, dest, {
          fetchImpl,
          retryDelays,
          timeoutMs: TIMEOUT_MS,
          maxBytes: MAX_BYTES,
          log,
        });
        entry.ok = true;
        entry.file = byIdRel(sid);
        entry.bytes = got.bytes;
        entry.sha1 = got.sha1;
        entry.fetchedAt = new Date().toISOString();
        entry.source = t.picSrc || 'detail';
        counters.ok++;
        counters.downloaded++;
        counters.bytes += got.bytes;
        status = 'ok';
      } catch (e) {
        entry.err = e.message || 'download-failed';
        entry.attempts = e.attempts || 0;
        // --force 刷新失败但旧图还在（> 2KB）：继续用旧图，别让报告突然整片空白。
        // 失败原因留在 err 里，source 标 cache 表示「不是这次下的」。
        if (st && st.isFile() && st.size > MIN_BYTES) {
          entry.ok = true;
          entry.file = byIdRel(sid);
          entry.bytes = st.size;
          entry.sha1 = (old && old.sha1 && Number(old.bytes) === st.size) ? old.sha1 : sha1File(dest);
          entry.source = 'cache';
          entry.fetchedAt = (old && old.fetchedAt) || st.mtime.toISOString();
          entry.err = 'refresh-failed: ' + entry.err;
          counters.ok++;
          counters.skipped++;
          status = 'skipped';
        } else {
          counters.failed++;
        }
        if (log) log('封面下载失败 ' + sid + ' ' + (t.title || '') + '：' + entry.err);
      }
    }

    // 缩略图：thumb 存在且 mtime ≥ 原图 → 跳过（契约 §2.3）
    counters.done++;
    if (entry.ok) {
      const dstSt = statSafe(dest);
      const thSt = statSafe(th);
      const fresh = !force && dstSt && thSt && thSt.mtimeMs >= dstSt.mtimeMs && thSt.size > 0;
      if (fresh) {
        entry.thumb = thumbRel(sid);
      } else if (dstSt) {
        const r = await makeThumb(dest, th);
        if (r.ok) {
          entry.thumb = thumbRel(sid);
          counters.thumbs++;
        } else if (r.err && log) {
          log('缩略图失败 ' + sid + '：' + r.err);
        }
      }
    }

    runEntries.set(sid, entry);
    report({ sid, title: entry.title, status, ok: entry.ok, err: entry.err, bytes: entry.bytes });
  };

  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= list.length) return;
      await processOne(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, Math.max(1, total)) }, worker));

  // 合并写盘：以磁盘上的最新清单为底（可能被 fetch.mjs 并行改过），再覆盖本次处理过的条目
  const merged = new Map();
  for (const [sid, e] of readManifest(dir)) {
    const n = normalizeEntry(e, dir);
    if (n) merged.set(sid, n);
  }
  for (const [sid, e] of runEntries) merged.set(sid, e);
  const manifest = writeManifest([...merged.values()], dir);

  // thumbs.json：旧条目保留（文件还在的），本次的覆盖/删除
  const nextThumbs = new Map();
  for (const e of readThumbs(dir)) {
    const sid = String(e.sid);
    const rel = typeof e.file === 'string' && e.file ? e.file : thumbRel(sid);
    const st = statSafe(path.join(dir, rel));
    if (!st || st.size === 0) continue;
    nextThumbs.set(sid, {
      sid, file: rel, bytes: st.size,
      w: Number.isFinite(e.w) ? e.w : null,
      h: Number.isFinite(e.h) ? e.h : null,
      fmt: 'jpeg',
      at: e.at || st.mtime.toISOString(),
    });
  }
  for (const [sid, e] of runEntries) {
    if (!e.thumb) { nextThumbs.delete(sid); continue; }
    const abs = path.join(dir, e.thumb);
    const st = statSafe(abs);
    if (!st || st.size === 0) { e.thumb = null; nextThumbs.delete(sid); continue; }
    const dim = imageSize(abs) || {};
    const oldT = nextThumbs.get(sid);
    nextThumbs.set(sid, {
      sid,
      file: e.thumb,
      bytes: st.size,
      w: dim.w ?? oldT?.w ?? null,
      h: dim.h ?? oldT?.h ?? null,
      fmt: 'jpeg',
      at: oldT?.at || st.mtime.toISOString(),
    });
  }
  writeThumbs([...nextThumbs.values()], dir);
  clearThumbCache();

  const missing = [...runEntries.values()].filter((e) => !e.thumb).map((e) => e.sid);
  return {
    ok: counters.ok,
    failed: counters.failed,
    skipped: counters.skipped,
    downloaded: counters.downloaded,
    bytes: counters.bytes,
    thumbs: counters.thumbs,
    missing,
    manifest,
  };
}

function emptyResult(dir) {
  const manifest = [...readManifest(dir).values()];
  return { ok: 0, failed: 0, skipped: 0, downloaded: 0, bytes: 0, thumbs: 0, missing: [], manifest };
}
