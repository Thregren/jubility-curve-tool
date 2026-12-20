// 本地缓存 / 增量合并 / 运行日志的落盘层（fetch-core，需求 6 + 8）。
//
// 这一层只管「把东西安全地写进磁盘、再读回来」：
//   data/cache/details.json       { "<id>": { playTime, at, d: pickDetail对象 } }   原子写
//   data/cache/lists/<yymm>.json  { at, total, pages: [items...] }                  原子写 + TTL
//   data/records.json             增量合并（旧记录不丢、新记录覆盖、按 t 排序）      原子写
//   data/logs/fetch-<ts>.ndjson   一行一个事件（机器读）
//   data/logs/fetch.log           追加的人类可读日志（每次运行一段）
//
// 口径来自 docs/dev-contract-v1.2.md §3.2 / §3.3。所有读都容错（文件不存在、坏 JSON → 当没有），
// 所有写都走「同目录 tmp + rename」，中途被强杀也不会留下半截 JSON 把下次运行搞挂。
import fs from 'node:fs';
import path from 'node:path';
import { PLAY_ANALYSIS_FIELDS } from './ex-judgments.mjs';

// ---------------------------------------------------------------- 原子写

/**
 * 原子写文本：先写同目录唯一的 .tmp，再 rename 覆盖目标。
 * rename 在同一文件系统上是原子的，读到的要么是旧文件、要么是新文件。
 * @param {string} file 目标文件
 * @param {string} text 内容
 * @returns {{file: string, bytes: number}}
 */
export function atomicWrite(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp');
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清不掉就算了，别掩盖原始错误 */ }
    throw e;
  }
  return { file, bytes: Buffer.byteLength(text) };
}

/**
 * 原子写 JSON。indent 为 0/undefined 时写紧凑格式（records.json 一直是紧凑的）。
 * @param {string} file
 * @param {*} value
 * @param {number} [indent]
 */
export function atomicWriteJson(file, value, indent = 0) {
  const text = indent ? JSON.stringify(value, null, indent) : JSON.stringify(value);
  return atomicWrite(file, text);
}

/**
 * 读 JSON；不存在 / 坏 JSON / 读不动 → 返回 dflt（绝不抛）。
 * @param {string} file
 * @param {*} [dflt]
 */
export function readJson(file, dflt = null) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return dflt; }
  try { return JSON.parse(text); } catch { return dflt; }
}

// ---------------------------------------------------------------- 详情缓存

export const DETAILS_FILE = 'details.json';
export const LISTS_DIR = 'lists';

/** 详情缓存文件路径：<cacheDir>/details.json */
export function detailsFile(cacheDir) {
  return path.join(cacheDir, DETAILS_FILE);
}

/** 月度列表缓存目录：<cacheDir>/lists */
export function listsDir(cacheDir) {
  return path.join(cacheDir, LISTS_DIR);
}

/** 月度列表缓存文件：<cacheDir>/lists/<yymm>.json */
export function listFile(cacheDir, yymm) {
  return path.join(listsDir(cacheDir), String(yymm) + '.json');
}

/**
 * 详情缓存的键。契约 §3.2 的落盘结构是 `{ "<id>": ... }`，playTime 存在 value 里；
 * 这里按 id 索引，读的时候再核对 playTime（同 id 不同 playTime 视为没命中）。
 */
export function cacheKeyOf(rec) {
  if (!rec) return '';
  if (rec.id != null && rec.id !== '') return String(rec.id);
  // 没有 play_record id 的记录（理论上不会有）退回 谱面+时间
  return [rec.songId ?? rec.sid ?? '', rec.diff ?? rec.d ?? '', rec.playTime ?? rec.t ?? ''].join('_');
}

/** 重试/日志里用的条目键：`<id>@<playTime>`（契约 §3.1） */
export function detailKeyOf(rec) {
  if (!rec) return '';
  return String(rec.id ?? '') + '@' + String(rec.playTime ?? '');
}

/**
 * 详情缓存的口径版本。详情里新增/改动字段时把它 +1：
 * 老条目会被当成「未命中」重新抓，避免缓存命中挡住新字段。
 */
export const DETAIL_CACHE_VERSION = 2;

/**
 * 这条缓存还能不能用。
 * - 版本对得上 → 能用（哪怕这一局本来就没有音乐分析字段，也不会每轮白抓）
 * - 没有版本的旧条目：详情里已经带了游玩分析字段 → 当成可用（升级那次不白扔缓存）
 * - 其余（缺字段、没 rating、坏结构）→ 未命中，重抓
 */
function isStaleDetail(entry) {
  if (!entry || typeof entry !== 'object' || !entry.d || typeof entry.d !== 'object') return true;
  if (entry.d.rating == null) return true;
  if (entry.v === DETAIL_CACHE_VERSION) return false;
  if (entry.v == null && PLAY_ANALYSIS_FIELDS.some((field) => entry.d[field] != null)) return false;
  return true;
}

/**
 * 读详情缓存。文件不存在 / 坏 JSON → {}（不让缓存问题挡住抓取）。
 * 口径过期的条目不会返回（调用方自然会把它们当未命中重抓）。
 * @param {string} cacheDir 例：data/cache
 * @returns {Object<string, {playTime:number, at:string, d:object}>}
 */
export function loadDetails(cacheDir) {
  return loadDetailsReport(cacheDir).map;
}

/**
 * 同 loadDetails，但把「读了多少条、其中多少条要重抓」一起给出来（抓取日志用）。
 * @param {string} cacheDir
 * @returns {{map:Object, total:number, stale:number}}
 */
export function loadDetailsReport(cacheDir) {
  const j = readJson(detailsFile(cacheDir), {});
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { map: {}, total: 0, stale: 0 };
  const map = {};
  let total = 0;
  let stale = 0;
  for (const [k, v] of Object.entries(j)) {
    total++;
    if (isStaleDetail(v)) { stale++; continue; }   // 契约：只有 rating 有效且口径不过期的才进缓存
    map[k] = { playTime: v.playTime ?? null, at: v.at || '', d: v.d };
  }
  return { map, total, stale };
}

/**
 * 原子写详情缓存（只写 rating != null 的条目）。
 * @param {string} cacheDir
 * @param {Object<string, {playTime:number, at:string, d:object}>} map
 * @returns {{file:string, bytes:number, count:number}}
 */
export function saveDetails(cacheDir, map) {
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(map || {})) {
    if (!v || !v.d || v.d.rating == null) continue;   // rating==null = 没详情，不入缓存
    out[k] = { v: DETAIL_CACHE_VERSION, playTime: v.playTime ?? null, at: v.at || new Date().toISOString(), d: v.d };
    count++;
  }
  const r = atomicWriteJson(detailsFile(cacheDir), out);
  return { ...r, count };
}

/** 命中判断：条目存在、rating 有效、playTime 对得上 */
export function cacheHitOf(map, rec) {
  if (!map || !rec) return null;
  const ent = map[cacheKeyOf(rec)];
  if (!ent || !ent.d || ent.d.rating == null) return null;
  const a = ent.playTime;
  const b = rec.playTime;
  if (a != null && b != null && Number(a) !== Number(b)) return null;
  return ent;
}

// ---------------------------------------------------------------- 月度列表缓存

export const LIST_TTL_CURRENT_MS = 10 * 60 * 1000;        // 当月：10 分钟
export const LIST_TTL_HISTORY_MS = 24 * 60 * 60 * 1000;   // 历史月：24 小时

const pad2 = (n) => String(n).padStart(2, '0');

/** 'YYYYMM'（和 fetch 里 months 的写法一致） */
export function ymOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return String(d.getFullYear()) + pad2(d.getMonth() + 1);
}

/** 这个月是不是「当月」（当月数据还在变，TTL 短） */
export function isCurrentMonth(yymm, now = Date.now()) {
  return String(yymm) === ymOf(new Date(now));
}

/**
 * 月度列表的 TTL：当月 10 分钟、历史月 24 小时。
 * currentYm 可以显式给（测试/回放用），默认按 now 所在的月份判。
 */
export function listTtlMs(yymm, now = Date.now(), currentYm = ymOf(new Date(now))) {
  return String(yymm) === String(currentYm) ? LIST_TTL_CURRENT_MS : LIST_TTL_HISTORY_MS;
}

/**
 * 读月度列表缓存。命中要求：文件存在、at 可解析、未过期、fresh=false。
 * @param {string} cacheDir
 * @param {string} yymm 'YYYYMM'
 * @param {{now?: number|Date, fresh?: boolean, currentYm?: string}} [opts]
 *        fresh=true（--fresh）当没命中，但文件不删；currentYm 显式指定「当月」
 * @returns {{hit:boolean, reason:string, at:string|null, ageMs:number|null, ttlMs:number,
 *            total:number, items:Array, pages:Array}}
 */
export function readList(cacheDir, yymm, opts = {}) {
  const now = opts.now instanceof Date ? opts.now.getTime() : (Number(opts.now) || Date.now());
  const currentYm = opts.currentYm || ymOf(new Date(now));
  const ttlMs = listTtlMs(yymm, now, currentYm);
  const miss = (reason, extra = {}) => ({
    hit: false, reason, at: null, ageMs: null, ttlMs, total: 0, items: [], pages: [], ...extra,
  });
  if (opts.fresh) return miss('fresh');
  const file = listFile(cacheDir, yymm);
  if (!fs.existsSync(file)) return miss('missing');
  const j = readJson(file, null);
  if (!j || typeof j !== 'object' || !Array.isArray(j.pages)) return miss('invalid');
  const at = j.at || null;
  const stamp = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(stamp)) return miss('invalid', { at });
  const ageMs = now - stamp;
  const items = j.pages;
  const total = Number(j.total) || items.length;
  if (ageMs < 0) return { hit: true, reason: 'ok', at, ageMs, ttlMs, total, items, pages: items };
  if (ageMs >= ttlMs) return miss('stale', { at, ageMs, total, items, pages: items });
  return { hit: true, reason: 'ok', at, ageMs, ttlMs, total, items, pages: items };
}

/**
 * 原子写月度列表缓存。
 * @param {string} cacheDir
 * @param {string} yymm
 * @param {{total?:number, items?:Array, at?:string|Date}} data
 * @returns {{file:string, bytes:number, count:number}}
 */
export function saveList(cacheDir, yymm, data = {}) {
  const items = Array.isArray(data.items) ? data.items : (Array.isArray(data.pages) ? data.pages : []);
  const at = data.at instanceof Date ? data.at.toISOString() : (data.at || new Date().toISOString());
  const payload = { at, total: Number(data.total) || items.length, pages: items };
  const r = atomicWriteJson(listFile(cacheDir, yymm), payload);
  return { ...r, count: items.length };
}

/** 缓存概况（--doctor 用） */
export function cacheStats(cacheDir) {
  const out = { dir: cacheDir, exists: fs.existsSync(cacheDir), details: 0, detailsBytes: 0, lists: [], listsBytes: 0 };
  const f = detailsFile(cacheDir);
  try {
    out.detailsBytes = fs.statSync(f).size;
    const j = readJson(f, {});
    out.details = j && typeof j === 'object' && !Array.isArray(j) ? Object.keys(j).length : 0;
  } catch { /* 没有就是 0 */ }
  let names = [];
  try { names = fs.readdirSync(listsDir(cacheDir)).filter((n) => /^\d{6}\.json$/.test(n)).sort(); } catch { /* 没有 */ }
  for (const n of names) {
    const p = path.join(listsDir(cacheDir), n);
    let bytes = 0;
    let items = 0;
    try { bytes = fs.statSync(p).size; items = (readJson(p, {}).pages || []).length; } catch { /* 读不动就算 0 */ }
    out.lists.push({ yymm: n.replace(/\.json$/, ''), bytes, items });
    out.listsBytes += bytes;
  }
  return out;
}

// ---------------------------------------------------------------- 增量合并

/**
 * 记录去重键：优先 play_record id；老快照没有 id 时用 `sid+d+t+分数`。
 *
 * 为什么退而要带分数：实测同一秒里能打出好几局同一张谱面（multitune / 重试），
 * 它们的 `sid+d+t` 完全一样、只有 sc 不同；只按 sid+d+t 去重会把 4 条真实记录吞掉
 *（2026-12-08 实测：旧快照 1145 条里有 2 组三胞胎，合并后掉了 4 条）。
 */
export function recordKey(r) {
  if (!r || typeof r !== 'object') return '';
  // 只用「内容键」，不用 play_record id：老快照没有 id，一旦按 id 去重，
  // 同一批记录在新旧两份快照里会算出两个不同的键 → 合并时全当新增，条数直接翻倍
  //（2026-12-08 实测：1145 + 1144 = 2289）。
  const sid = r.sid ?? r.songId ?? '';
  const d = r.d ?? r.diff ?? '';
  const t = r.t ?? r.playTime ?? '';
  const sc = r.sc ?? r.score ?? '';
  return 'k:' + [sid, d, t, sc].join('|');
}

/**
 * 增量合并：旧快照里的记录一条都不丢，本轮抓到的覆盖旧的，最后按 t 升序。
 *
 * merged 的计数口径（三者相加 = 合并前的旧条数 + 本轮新条数）：
 *   added   只在本轮新数据里（旧快照没有）
 *   updated 两边都有（用本轮的值覆盖）
 *   kept    只在旧快照里（本轮没抓到，比如 --since 只抓了最近几个月）
 *
 * @param {Array} prev 旧快照（data/records.json）
 * @param {Array} next 本轮结果
 * @returns {{records: Array, merged: {added:number, updated:number, kept:number, prev:number, next:number}}}
 */
export function mergeRecords(prev, next) {
  const before = Array.isArray(prev) ? prev.filter((r) => r && typeof r === 'object') : [];
  const fresh = Array.isArray(next) ? next.filter((r) => r && typeof r === 'object') : [];
  const map = new Map();
  for (const r of before) {
    const k = recordKey(r);
    if (k) map.set(k, r);
  }
  const prevKeys = new Set(map.keys());
  const nextKeys = new Set();
  let added = 0;
  let updated = 0;
  for (const r of fresh) {
    const k = recordKey(r);
    if (!k) continue;
    if (prevKeys.has(k)) {
      if (!nextKeys.has(k)) updated++;
      map.set(k, keepPlayAnalysis(map.get(k), r));
      nextKeys.add(k);
    } else {
      if (!nextKeys.has(k)) added++;
      map.set(k, r);
      nextKeys.add(k);
    }
  }
  let kept = 0;
  for (const k of prevKeys) if (!nextKeys.has(k)) kept++;

  const records = [...map.values()];
  records.sort((a, b) => {
    const ta = Number(a.t ?? a.playTime) || 0;
    const tb = Number(b.t ?? b.playTime) || 0;
    if (ta !== tb) return ta - tb;
    const sa = String(a.sid ?? '') + '#' + String(a.d ?? '');
    const sb = String(b.sid ?? '') + '#' + String(b.d ?? '');
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
  return { records, merged: { added, updated, kept, prev: before.length, next: fresh.length } };
}

/**
 * 本轮抓到的记录缺游玩分析字段（详情没给 / 这条是列表补的）时，沿用旧快照同一条记录的值。
 *
 * 前提是「确实是同一局」：合并键相同只说明 sid/d/t/sc 一致，老快照可能没有 play_record id，
 * 所以 id 只在两边都有的时候才比；sc 相同是合并键本身决定的，不用再比。
 * 老快照里那局是新数据里没有的字段才补，不覆盖本轮抓到的值。
 */
function keepPlayAnalysis(saved, next) {
  if (!saved || !next) return next;
  const samePlay = saved.id == null || next.id == null || String(saved.id) === String(next.id);
  if (!samePlay) return next;
  const fields = PLAY_ANALYSIS_FIELDS.filter((field) => next[field] == null && saved[field] != null);
  if (!fields.length) return next;
  const out = { ...next };
  for (const field of fields) out[field] = saved[field];
  return out;
}

// ---------------------------------------------------------------- 日志（需求 6）
//
// 两套日志都写：
//   fetch-<ts>.ndjson  一行一个事件，机器读（GUI/排查脚本）
//   fetch.log          追加的人类可读日志，每次运行一段，带 run 分隔行
// 写日志失败绝不影响抓取（磁盘满、目录只读都不该让抓取崩）。

const PHASE_CN = {
  login: '等待登录态',
  player: '玩家资料',
  crawl: '抓取月度记录',
  details: '补全详情',
  repair: '补抓详情',
  covers: '曲绘同步',
  save: '写入快照',
  done: '完成',
};

const SCOPE_CN = { detail: '详情', list: '列表', cover: '曲绘' };

function hhmmss(d) {
  return hhmmssOf(d.getTime());
}

function hhmmssOf(ms) {
  const d = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

/** 'YYYY-MM-DD_HH-mm-ss'（文件名安全） */
export function fileStamp(d = new Date()) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '_' +
    pad2(d.getHours()) + '-' + pad2(d.getMinutes()) + '-' + pad2(d.getSeconds());
}

function fmtEta(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '?';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm' + pad2(s % 60) + 's';
}

/**
 * 事件 → 人类可读的一行（返回 '' 表示这条事件不写人类日志）。
 * @param {string} type
 * @param {object} d
 */
export function humanizeEvent(type, d = {}) {
  switch (type) {
    case 'start':
      return '开始抓取：Node ' + (d.node || '?') + ' / ' + (d.platform || '?') + ' ' + (d.arch || '');
    case 'phase':
      return '阶段 → ' + (PHASE_CN[d.name] || d.name || '?') + (d.total != null ? '（' + d.total + ' 条）' : '');
    case 'crawl-start':
      return '抓取 ' + d.months + ' 个月份的游玩记录';
    case 'crawl':
      return '月份 ' + d.month + '：' + d.records + '/' + (d.total ?? '?') + ' 条（累计 ' + d.cumulative + '）' +
        (d.cached ? '［缓存］' : '');
    case 'details-start':
      return '开始补全 ' + d.total + ' 条详情（并发 ' + (d.concurrency ?? '?') + '）';
    case 'details': {
      const pct = d.total ? Math.floor((d.done / d.total) * 100) : 0;
      const parts = [
        '详情 ' + d.done + '/' + d.total,
        pct + '%',
        (d.rate != null ? d.rate : '?') + '/s',
        'ETA ' + fmtEta(d.etaMs),
        '并发 ' + (d.concurrency ?? '?'),
        '失败 ' + (d.failed ?? 0),
      ];
      if (d.cache) parts.push('缓存 ' + d.cache);
      return parts.join('  ');
    }
    case 'retry':
      return '重试［' + (SCOPE_CN[d.scope] || d.scope || '?') + '］' + (d.key || '') +
        ' 第 ' + d.attempt + '/' + d.maxAttempts + ' 次（' + (d.reason || '?') + '）等 ' + (d.waitMs ?? 0) + 'ms';
    case 'concurrency':
      return d.msg || ('并发 ' + d.from + ' → ' + d.to + '（' + (d.reason || '') + '）');
    case 'repair':
      return '补抓第 ' + d.round + ' 轮，剩 ' + d.remaining + ' 条';
    case 'repair-done':
      return '补抓结束：补回 ' + d.repaired + ' 条，仍失败 ' + d.remaining + ' 条';
    case 'cover':
      if (d.phase === 'start') return '开始同步曲绘：' + d.total + ' 首（并发 ' + (d.concurrency ?? '?') + '）';
      if (d.phase === 'done') return '曲绘完成：ok ' + d.ok + ' / 失败 ' + d.failed + ' / 跳过 ' + (d.skipped ?? 0) + '，缩略图 ' + (d.thumbs ?? 0) + ' 张';
      return '曲绘 ' + (d.done ?? 0) + '/' + (d.total ?? '?') + '  ok ' + (d.ok ?? 0) + '  失败 ' + (d.failed ?? 0);
    case 'cover-skip':
      return '曲绘同步跳过：' + (d.reason || '');
    case 'cache':
      return '缓存：' + (d.msg || '');
    case 'save':
      return '写入快照：' + d.records + ' 条' + (d.ePlays == null ? '' : '，E ' + d.ePlays + ' 局 / 0 分 ' + (d.zeroPlays ?? 0) + ' 局另计') +
        '（详情失败 ' + (d.failed ?? 0) + ' 条）' +
        (d.merged ? '；合并：新增 ' + d.merged.added + ' / 更新 ' + d.merged.updated + ' / 保留 ' + d.merged.kept : '');
    case 'done':
      return '抓取完成：' + d.records + ' 条记录 / ' + d.charts + ' 张谱面 / ' + d.days + ' 个游玩日' +
        (d.ePlays == null ? '' : '，E ' + d.ePlays + ' 局 / 0 分 ' + (d.zeroPlays ?? 0) + ' 局另计') +
        (d.elapsedMs ? '，用时 ' + fmtEta(d.elapsedMs) : '');
    case 'error':
      return '错误：' + (d.message || JSON.stringify(d));
    case 'fatal':
      return '致命错误：' + (d.message || '');
    case 'token':
      return '登录态：' + (d.phase || '');
    case 'login':
      return '登录：' + (d.phase || '') + (d.left != null ? '（还剩 ' + d.left + ' 秒）' : '');
    case 'proxy':
      return '系统代理：' + (d.phase === 'off' ? '已还原' : '已接管' + (Array.isArray(d.targets) && d.targets.length ? '（' + d.targets.join('、') + '）' : ''));
    case 'player':
      return '玩家：' + (d.name || '?') + (d.hasAvatar ? '（含头像）' : '');
    case 'roleid':
      return 'roleid：' + (d.roleid || '?');
    case 'connect':
      return '连接：' + (d.host || '?');
    default:
      return type + ' ' + JSON.stringify(d);
  }
}

/**
 * 建立一次运行的日志器。目录建不出来 / 写不进去都不会抛，只是日志缺失。
 *
 * @param {{dir: string, stamp?: string, now?: () => Date, tty?: boolean}} opts
 * @returns {{
 *   stamp: string, ndjsonFile: string|null, humanFile: string|null,
 *   event: (type: string, data?: object) => void,
 *   text: (line: string) => void,
 *   ttyBar: (text: string) => void,
 *   ttyBarDone: () => void,
 *   enabled: boolean,
 * }}
 */
export function createLogger(opts = {}) {
  const dir = opts.dir;
  const now = typeof opts.now === 'function' ? opts.now : () => new Date();
  const stamp = opts.stamp || fileStamp(now());
  const tty = opts.tty != null ? !!opts.tty : !!process.stdout.isTTY;
  const logger = {
    stamp,
    ndjsonFile: null,
    humanFile: null,
    enabled: !!dir,
    event() {},
    text() {},
    ttyBar() {},
    ttyBarDone() {},
  };
  if (!dir) return logger;

  let ndjson = null;
  let human = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    ndjson = path.join(dir, 'fetch-' + stamp + '.ndjson');
    human = path.join(dir, 'fetch.log');
    const started = now();
    const hhmmssText = hhmmss(started);
    const ymd = started.getFullYear() + '-' + pad2(started.getMonth() + 1) + '-' + pad2(started.getDate());
    fs.appendFileSync(human, '\n===== run ' + ymd + ' ' + hhmmssText + ' =====\n', 'utf8');
    fs.writeFileSync(ndjson, '', 'utf8');       // 本次运行是新文件
    logger.ndjsonFile = ndjson;
    logger.humanFile = human;
  } catch {
    // 日志目录写不了就别写，抓取照常进行
    logger.enabled = false;
    return logger;
  }

  let barActive = false;
  logger.event = (type, data = {}) => {
    const d = now();
    const payload = { at: d.toISOString(), ts: d.getTime(), type, ...data };
    try { fs.appendFileSync(ndjson, JSON.stringify(payload) + '\n', 'utf8'); } catch { /* 磁盘满也不影响抓取 */ }
    const line = humanizeEvent(type, data);
    if (line) logger.text(line);
  };
  logger.text = (line) => {
    if (!line) return;
    const prefix = '[' + hhmmss(now()) + '] ';
    try { fs.appendFileSync(human, prefix + String(line).replace(/\r?\n/g, ' ') + '\n', 'utf8'); } catch { /* 同上 */ }
  };
  // TTY 下额外一行覆盖式进度条（非 TTY / GUI 宿主不打）
  logger.ttyBar = (text) => {
    if (!tty) return;
    try {
      fs.writeSync(1, '\r\x1b[K' + text);
      barActive = true;
    } catch { /* fd 1 关了就算了 */ }
  };
  logger.ttyBarDone = () => {
    if (!tty || !barActive) return;
    barActive = false;
    try { fs.writeSync(1, '\r\x1b[K\n'); } catch { /* 同上 */ }
  };
  return logger;
}
