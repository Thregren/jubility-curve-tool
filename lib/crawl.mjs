// 抓取核心（纯逻辑）：月份枚举 / 月度记录 / 详情并发 / 补抓 / 详情字段提取 / scope 判定。
//
// 为什么单独一层：`api(action, payload, tries)` 由调用方注入 —— fetch.mjs 注入真的签名 HTTP，
// 测试注入假 api 就能把并发、重试、自适应降速全跑一遍，不需要 token 也不需要联网。
//
// 这里不发请求、不管 token、不碰系统代理。写文件的只有「原始响应归档」（rawDump）和调试样本。
//
// 并发（需求 5 + 6）：
//   - 真并发 N：共享游标 + N 个 worker，N 可到 50（硬上限 64）
//   - 成功路径不再固定 sleep(55)（那是 4 线程时代的限速），要限速用 sleepMs 显式给
//   - **全局限速**：服务端实测有个约 10 次/秒 的硬顶（50 并发时会连续回「请求太快了」），
//     所以真正管速度的是「请求间隔」而不是并发数：默认 7 次/秒（143ms 一个），
//     一旦收到限流就 ×1.6 拉开间隔（上限 800ms）；同一波并发限流在 1.2 秒冷却期内只调整一次，连续成功再慢慢收回来。
//   - 自适应并发：连续 nodetail/限流达阈值（默认 6）→ 并发减半（不低于 minConcurrency）；
//     连续成功达阈值（默认 50）→ 并发 +25%（不超过初始并发）。每次调整都发 concurrency 事件
//   - 每个失败尝试都发 retry 事件：{scope:'detail', key:'<id>@<playTime>', attempt, maxAttempts, reason, waitMs}
//   - 进度回调每 10 条一次：{done,total,ok,failed,cache,rate,etaMs,concurrency}
import fs from 'node:fs';
import path from 'node:path';
import { cacheKeyOf, detailKeyOf } from './store.mjs';
import { readPlayAnalysis } from './ex-judgments.mjs';
import { readDensity, readSegmentTiming } from './bundle.mjs';

export const HARD_MAX_CONCURRENCY = 64;
export const DETAIL_ACTION = 'play_record_detail';
export const LIST_ACTION = 'play_record_list';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toInt(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function toNum(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

// log 可以是函数（type, data），也可以是 { event(type,data), text(line) }，也可以不给。
function makeLog(log) {
  if (!log) return { event() {}, text() {} };
  if (typeof log === 'function') {
    return { event: (type, data) => { try { log(type, data); } catch { /* 日志不许影响抓取 */ } }, text() {} };
  }
  return {
    event: typeof log.event === 'function' ? (type, data) => { try { log.event(type, data); } catch {} } : () => {},
    text: typeof log.text === 'function' ? (line) => { try { log.text(line); } catch {} } : () => {},
  };
}

function callOn(fn, payload) {
  if (typeof fn !== 'function') return;
  try { fn(payload); } catch { /* 回调炸了不该拖垮抓取 */ }
}

// ---------------------------------------------------------------- 月份

/** 'YYYYMM' / 'YYYY-MM' / Date / 202511 → {y, m} */
function ymOf(v) {
  if (v instanceof Date) return { y: v.getFullYear(), m: v.getMonth() + 1 };
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.trunc(v);
    return { y: Math.floor(n / 100), m: n % 100 };
  }
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{4})-?(\d{1,2})$/);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]) };
}

/**
 * 月份序列（含首尾）。默认从 202511（本项目第一份快照）到本月。
 * @param {string|number|Date} from 'YYYYMM'
 * @param {string|number|Date} [to] 默认现在
 * @returns {string[]} ['202511', '202512', ...]
 */
export function MONTHS(from = '202511', to = new Date()) {
  const a = ymOf(from);
  const b = ymOf(to);
  if (!a || !b) return [];
  if (a.m < 1 || a.m > 12 || b.m < 1 || b.m > 12) return [];
  let y = a.y;
  let m = a.m;
  const end = b.y * 100 + b.m;
  const out = [];
  for (let guard = 0; guard <= 600; guard++) {
    const v = y * 100 + m;
    if (v > end) break;
    out.push(String(v));
    if (v === end) break;
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

// ---------------------------------------------------------------- scope（口径唯一来源 = lib/model.mjs）
//
// 分类规则**不在这一层自己算**：`lib/model.mjs` 是唯一实现，模型侧按天生效（epoch）的口径、
// 报告里的 scopeAudit、以及这份快照的历史值必须是同一套规则，否则曲线和榜池会互相打脸。
// 这里只做三件事：把 tags 规整成 {items}、按「被评估的那一天」调模型函数、把结果拼成
// {scope, scopeSrc}。fetch 侧每条记录写两个值：
//   scope     按这一局游玩日期生效的口径（历史值，画曲线用）
//   scopeNow  按「今天」生效的口径（当前榜池 / best60 / 对账用）
import {
  SCOPE_BOUND_TS as MODEL_SCOPE_BOUND_TS,
  heuristicScope,
  scopeAt as modelScopeAt,
  scopeAtChart as modelScopeAtChart,
  scopeSrcAt as modelScopeSrcAt,
} from './model.mjs';

export const SCOPE_CUT_TS = MODEL_SCOPE_BOUND_TS;   // 1782748800 = 2026-06-30T00:00+08:00
export const SCOPE_BOUND_TS = MODEL_SCOPE_BOUND_TS; // 旧名字，保留兼容
export { heuristicScope };

// tags 允许三种写法（契约 §1.1 的 {items} / capture 的裸 map / lib/song-tags.mjs 的归一化结果），
// 统一整成模型认的 { items }。
function tagsArgOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.items && typeof raw.items === 'object') return { items: raw.items };
  const keys = Object.keys(raw);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) return { items: raw };
  return null;
}

/**
 * 造一个 scopeAt(sid, dayTs, diff) 闭包，规则全部来自 lib/model.mjs。
 * @param {{meta?: object, tags?: object|null}} opts
 *   meta = songs-meta.json 的内容；tags = song-tags.json 的内容（{items} 或裸 map）
 *   （分界日以 model 的 SCOPE_BOUND_TS 为准；接受但忽略旧的 cut 选项，避免两处口径）
 * @returns {(sid: string|number, dayTs: number, diff?: number)
 *   => {scope: 'common'|'pick', scopeSrc: 'tag'|'guess'|'default'}}
 */
export function makeScopeAt(opts = {}) {
  const meta = opts.meta && typeof opts.meta === 'object' ? opts.meta : {};
  const tags = tagsArgOf(opts.tags);

  return function scopeAtRecord(sid, dayTs, diff) {
    const d = diff == null ? null : Number(diff);
    const scope = d != null
      ? modelScopeAtChart(meta, tags, sid, d, dayTs)     // 难度级覆盖优先
      : modelScopeAt(meta, tags, sid, dayTs);
    const src = modelScopeSrcAt(meta, tags, sid, d);
    return { scope: scope === 'pick' ? 'pick' : 'common', scopeSrc: src };
  };
}

/** @deprecated 旧名字（同一个实现），保留给按 (sid, t) 两参数调用的地方 */
export const makeScopeResolver = makeScopeAt;

// ---------------------------------------------------------------- 月度记录

/**
 * 逐月抓 play_record_list。可选月度缓存（lib/store.mjs 的 readList/saveList 适配）。
 *
 * @param {{
 *   api: Function, months: string[], onProgress?: Function, log?: object|Function,
 *   cache?: {read:(yymm:string)=>({hit:boolean, items:Array, total?:number}|null), write?:Function}|null,
 *   type?: number, pageSize?: number, maxPages?: number, sleepMs?: number, rateLimitTries?: number,
 * }} opts
 * @returns {Promise<Array<object>>} 所有月的记录（拼在一起，顺序同接口）
 */
export async function crawlRecords(opts = {}) {
  const api = opts.api;
  if (typeof api !== 'function') throw new TypeError('crawlRecords: 必须注入 api(action, payload, tries)');
  const lg = makeLog(opts.log);
  const months = Array.isArray(opts.months) && opts.months.length ? opts.months.map(String) : MONTHS();
  const type = opts.type != null ? Number(opts.type) : 2;
  const pageSize = toInt(opts.pageSize, 100, 1, 1000);
  // 每页最多 100 条；高活跃账号单月可能到 5000+ 条（需要 50+ 页）。旧上限 30 页（3000 条）
  // 会把大月份截断，现在默认给到 1000 页（10 万条/月）的护栏，真正异常时才报错。
  const maxPages = toInt(opts.maxPages, 1000, 1, 100000);
  const sleepMs = toNum(opts.sleepMs, 80);
  const rateLimitTries = toInt(opts.rateLimitTries, 6, 1, 50);
  const cache = opts.cache && typeof opts.cache === 'object' ? opts.cache : null;

  const all = [];
  let seen = 0;
  for (let mi = 0; mi < months.length; mi++) {
    const yymm = months[mi];
    let got = 0;
    let total = 0;
    let cached = false;

    // 1) 缓存优先：当月 10 分钟、历史月 24 小时（TTL 由 store 判定）
    if (cache && typeof cache.read === 'function') {
      let hit = null;
      try { hit = cache.read(yymm); } catch { hit = null; }
      const hitTotal = hit ? Number(hit.total) || 0 : 0;
      // 只有「条目数 == total」的缓存才算完整命中。旧版曾把中途失败的残缺列表也写进缓存
      // （total=接口总数，items 只有前几页），这里一律判为未命中并重抓，不能再拿它冒充整月。
      if (hit && hit.hit && Array.isArray(hit.items) && hit.items.length === hitTotal) {
        const items = hit.items;
        all.push(...items);
        got = items.length;
        total = hitTotal;
        cached = true;
      }
    }

    // 2) 没命中就翻页。任何一页失败、提前空页、超过页数上限或 total_count 中途变化，
    //    都必须让整次抓取失败（抛错），绝不能静默跳过一个月还写 records.json。
    if (!cached) {
      const monthItems = [];
      let page = 1;
      let complete = false;
      try {
        for (;;) {
          let j;
          try {
            j = await api(LIST_ACTION, { page, page_size: pageSize, type, yymm });
          } catch (e) {
            throw new Error('月列表请求异常：' + ((e && e.message) || String(e)));
          }
          // 限流：退避重试；其它 ok:false 是真正的月份失败，直接抛错
          for (let r = 1; j && j.ok === false && isRateLimited(j) && r <= rateLimitTries; r++) {
            const waitMs = 700 + (r - 1) * 500;
            lg.event('retry', { scope: 'list', key: yymm, attempt: r, maxAttempts: rateLimitTries, reason: 'ratelimit', waitMs });
            lg.text(yymm + ' 第 ' + page + ' 页被限流，' + waitMs + 'ms 后重试（' + r + '/' + rateLimitTries + '）');
            await sleep(waitMs);
            try {
              j = await api(LIST_ACTION, { page, page_size: pageSize, type, yymm });
            } catch (e) {
              throw new Error('月列表请求异常：' + ((e && e.message) || String(e)));
            }
          }
          if (!j || j.ok !== true) {
            throw new Error('列表接口返回失败：' + String((j && j.message) || (j ? 'ok 不为 true' : '空响应')));
          }
          const data = j.data;
          const rawTotal = data && typeof data === 'object' ? data.total_count : undefined;
          const pageTotal = Number(rawTotal);
          if (!data || typeof data !== 'object' || rawTotal === undefined || rawTotal === null || rawTotal === '' ||
              !Number.isInteger(pageTotal) || pageTotal < 0) {
            throw new Error('响应缺少有效的 total_count');
          }
          if (!Array.isArray(data.list)) throw new Error('响应缺少 list 数组');
          const list = data.list;
          if (pageTotal === 0 && list.length > 0) throw new Error('total_count 为 0 但 list 非空，响应不一致');
          if (total === 0) total = pageTotal;
          else if (pageTotal !== total) {
            throw new Error('翻页过程中 total_count 从 ' + total + ' 变成 ' + pageTotal + '，数据不稳定，请稍后重试');
          }
          monthItems.push(...list);
          got += list.length;
          if (got >= total) { complete = true; break; }
          if (!list.length) {
            throw new Error('第 ' + page + ' 页提前为空，只拿到 ' + got + ' 条，接口应有 ' + total + ' 条');
          }
          page++;
          if (page > maxPages) {
            throw new Error('超过 ' + maxPages + ' 页上限，只拿到 ' + got + ' 条，接口应有 ' + total + ' 条');
          }
          if (sleepMs > 0) await sleep(sleepMs);
        }
      } catch (e) {
        const msg = (e && e.message) || String(e);
        lg.event('error', { scope: 'list', key: yymm, page, message: msg, received: got, total });
        lg.text('月份 ' + yymm + ' 抓取失败（第 ' + page + ' 页，已拿到 ' + got + ' / ' + (total || '?') + ' 条）：' + msg);
        throw new Error('抓取 ' + yymm + ' 月列表失败（第 ' + page + ' 页，已拿到 ' + got + ' / ' + (total || '?') + ' 条）：' + msg);
      }
      if (!complete || got !== total) {
        throw new Error('抓取 ' + yymm + ' 月列表不完整：拿到 ' + got + ' 条，接口应有 ' + total + ' 条');
      }
      all.push(...monthItems);
      if (cache && typeof cache.write === 'function' && monthItems.length) {
        try { cache.write(yymm, { total, items: monthItems }); } catch { /* 缓存写不进去不影响抓取 */ }
      }
    }

    seen += got;
    callOn(opts.onProgress, { month: yymm, index: mi + 1, months: months.length, records: got, total, cumulative: seen, cached });
    if (sleepMs > 0) await sleep(sleepMs);
  }
  return all;
}

// ---------------------------------------------------------------- 详情字段

/**
 * judgeErrors 在接口里是「每个音符的判定偏差」数组，取平均才是界面上那个数。
 * 空数组 = 这一局没记录，**不能当 0**（会把整体平均拉低）→ null。
 */
export function judgeDelayOf(je) {
  if (je == null) return null;
  if (typeof je === 'number') return Number.isFinite(je) ? je : null;
  if (Array.isArray(je)) {
    const v = je.map(Number).filter((x) => Number.isFinite(x));
    if (!v.length) return null;
    return Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100;
  }
  return null;
}

/**
 * 一条详情里真正值得存的字段。musicDetail 里还有 have_score 之类，先不存（会撑大快照）。
 * song_score 里的 musicGraph/judgeErrors/ex* 由 lib/ex-judgments.mjs 收成 segments/timing/exJud。
 */
export function pickDetail(md, ss) {
  const d = md || {};
  const s = ss || {};
  const density = readDensity(d.musicGraph);
  const segmentTiming = density ? readSegmentTiming(density, d.noteCount, s.miss, s.judgeErrors) : undefined;
  return {
    rating: s.rating, musicRate: s.musicRate, pic: d.pic || '',
    radar: d.radarData || null, notes: d.noteCount, length: d.songLength,
    // 详情与列表核对用（buildSpecRecord 会检查 songId / 基础难度 / 普通分一致后才导出）
    ...(d.songId != null ? { detailSongId: String(d.songId) } : {}),
    ...(d.diff != null ? { detailDiff: Number(d.diff) } : {}),
    ...(s.score != null ? { detailScore: Number(s.score) } : {}),
    // 规范 5.4：谱面密度与分段判定（只有完整条件满足才产出 segmentTiming）
    ...(density ? { density } : {}),
    ...(segmentTiming ? { segmentTiming } : {}),
    // 模式：isHard 在 musicDetail 上，easyMode 在 song_score 上（两个都记，别猜）
    isHard: d.isHard, easyMode: s.easyMode,
    // 普通判定：perfect/great/good/poor/miss；EX 判定是另一套口径，见下面的 exJud
    perfect: s.perfect, great: s.great, good: s.good, poor: s.poor, miss: s.miss,
    fast: s.fastCount, slow: s.slowCount,
    maxCombos: s.maxCombos, isExc: s.isExc, isFc: s.isFc, clear: s.isClear,
    exScore: s.exScore, markerId: s.markerId,
    // 分段表现 / 判定偏差分布 / 完整 EX 判定：取不到就不出现这几个键
    ...readPlayAnalysis(s),
    newRecord: [s.newRecordCombo, s.newRecordDelta, s.newRecordEx],
    like: d.isLike, likeCount: d.likeCount, haveScore: d.have_score,
    // 判定延迟：judgeErrors 是「每个音符的偏差」数组，取平均才是界面上那个数
    delay: judgeDelayOf(s.judgeErrors),
  };
}

/** 接口在限流时会给一句「请求太快了」之类的话 */
export function isRateLimited(j) {
  if (!j || j.ok !== false) return false;
  return /快|频繁|限流|请求太多|繁忙|稍后|too many|busy/i.test(String(j.message || ''));
}

// ---------------------------------------------------------------- 原始响应归档 / 调试样本

/**
 * 原始响应归档：data/raw/details-<时间>.ndjson，一行一条（存 musicDetail 原文）。
 * 以后想换口径、加指标，直接从归档里重算，不用再抓一遍。默认开，YYJ_NO_RAW=1 关。
 * @param {{dir:string, enabled?:boolean, log?:Function, display?:(file:string)=>string}} opts
 * @returns {(rec:object, md:object) => void}
 */
export function makeRawDumper(opts = {}) {
  const dir = opts.dir;
  const enabled = opts.enabled != null ? !!opts.enabled : process.env.YYJ_NO_RAW !== '1';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const display = typeof opts.display === 'function' ? opts.display : (f) => f;
  let file = null;
  return function rawDump(rec, md) {
    if (!enabled || !dir) return;
    try {
      if (!file) {
        fs.mkdirSync(dir, { recursive: true });
        file = path.join(dir, 'details-' + new Date().toISOString().replace(/[:.]/g, '-') + '.ndjson');
        log('  原始响应归档：' + display(file));
      }
      fs.appendFileSync(file, JSON.stringify({ id: rec && rec.id, playTime: rec && rec.playTime, musicDetail: md }) + '\n');
    } catch { /* 归档失败不影响主流程 */ }
  };
}

/**
 * 只在排查字段名时用：把一条 play_record_detail 的原始结构落盘（YYJ_DUMP_DETAIL=1 才开）。
 * @param {{dir:string, enabled?:boolean, log?:Function}} opts
 */
export function makeSampleDumper(opts = {}) {
  const dir = opts.dir;
  const enabled = opts.enabled != null ? !!opts.enabled : process.env.YYJ_DUMP_DETAIL === '1';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let done = false;
  return function sampleDump(md, ss) {
    if (!enabled || done || !dir) return;
    done = true;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.detail-sample.json'), JSON.stringify({
        at: new Date().toISOString(),
        musicDetailKeys: Object.keys(md || {}),
        songScore: ss || null,
        songScoreKeys: ss ? Object.keys(ss) : [],
        radarData: (md && md.radarData) || null,
        musicGraphLen: ((md && md.musicGraph) || []).length,
      }, null, 1));
      log('  (已把一条详情响应存到 data/.detail-sample.json —— 用来核对字段名)');
    } catch (e) { log('  (详情样本没存成：' + e.message + ')'); }
  };
}

// ---------------------------------------------------------------- 单条详情

async function tryDetail(api, rec) {
  const j = await api(DETAIL_ACTION, { id: rec.id, playTime: rec.playTime }, 4);
  const md = j && j.data && j.data.musicDetail;
  const ss = md && md.song_score;
  if (ss && ss.rating != null) return { ok: true, md, ss, d: pickDetail(md, ss) };
  return { ok: false, reason: isRateLimited(j) ? 'ratelimit' : 'nodetail' };
}

function retryPayload(rec, attempt, maxAttempts, reason, waitMs, extra) {
  return Object.assign({
    scope: 'detail',
    key: detailKeyOf(rec),
    attempt,
    maxAttempts,
    reason,
    waitMs,
  }, extra || {});
}

// ---------------------------------------------------------------- 详情并发（需求 5 + 6）

/**
 * 并发补全详情。
 *
 * 返回的数组和 records 一一对应（同一顺序），失败条目带 `err:'nodetail'`。
 * 数组上挂了个不可枚举的 `stats`（total/ok/failed/cache/concurrency/elapsedMs），
 * 免得为了几个计数把契约里的返回类型（明细数组）改掉。
 *
 * @param {{
 *   api: Function, records: object[],
 *   concurrency?: number, minConcurrency?: number, maxConcurrency?: number,
 *   sleepMs?: number,
 *   cache?: object|null, fresh?: boolean,
 *   onProgress?: Function, log?: object|Function,
 *   rawDump?: Function, sample?: Function,
 *   retryDelayMs?: number, errorDelayMs?: number, maxAttempts?: number,
 *   nodetailThreshold?: number, successThreshold?: number, growthFactor?: number,
 *   now?: () => number,
 * }} opts
 * @returns {Promise<Array<object>>}
 */
export async function fetchDetails(opts = {}) {
  const api = opts.api;
  if (typeof api !== 'function') throw new TypeError('fetchDetails: 必须注入 api(action, payload, tries)');
  const records = Array.isArray(opts.records) ? opts.records : [];
  const lg = makeLog(opts.log);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const total = records.length;

  // 并发：真实上限 64；20 / 50 都要能跑。maxConcurrency（契约里默认 32）只当护栏记在 stats 里，
  // 不会把用户显式要的值压低，自适应增长也不会超过初始并发（任务 A 口径）。
  const requested = toInt(opts.concurrency, 50, 1, HARD_MAX_CONCURRENCY);
  const minLimit = toInt(opts.minConcurrency, 4, 1, requested);   // 自适应最低降到 4，别龟速爬
  const maxCeil = toInt(opts.maxConcurrency, HARD_MAX_CONCURRENCY, 1, HARD_MAX_CONCURRENCY);
  const growthCeil = requested;
  const maxAttempts = toInt(opts.maxAttempts, 4, 1, 10);
  const retryDelayMs = toNum(opts.retryDelayMs, 250);
  const errorDelayMs = toNum(opts.errorDelayMs, 400);
  const sleepMs = toNum(opts.sleepMs, 0);
  const downThreshold = toInt(opts.nodetailThreshold, 6, 1, 1000);
  const upThreshold = toInt(opts.successThreshold, 50, 1, 10000);
  const growthFactor = toNum(opts.growthFactor, 1.25) > 1 ? toNum(opts.growthFactor, 1.25) : 1.25;
  // 全局限速：--rate 次/秒（默认 9），换算成最小间隔；限流时拉开、顺利时收回
  const ratePerSec = Math.max(0, Math.min(5000, toNum(opts.rate, 7)));   // 实测：约 7 次/秒不会被限流
  const gateOn = ratePerSec > 0 && ratePerSec < 1000;      // rate ≥ 1000 = 不限速（测试/内网用）
  const minIntervalMs = gateOn ? Math.max(20, Math.round(1000 / ratePerSec)) : 0;
  const maxIntervalMs = Math.round(toNum(opts.maxIntervalMs, 800));
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  let intervalMs = minIntervalMs;
  let nextSlotAt = 0;
  let rateHits = 0;                                  // 限流次数（给日志/返回用）
  const rateLimitCooldownMs = Math.max(0, toNum(opts.rateLimitCooldownMs, 1200));
  let lastRateAdjustAt = -Infinity;
  // 全局限速队列：一次只放行一个请求，并在「真正放行时」读取当前 intervalMs。
  // 旧实现让 50 个 worker 提前按旧间隔预约未来 7 秒的发送时间；收到限流后这些已排队的
  // 请求仍按旧节奏发出，导致连续多次 ×1.6 把速度从 7/s 直接压到 1.3/s。现在排队者
  // 会在前一个 slot 放行后才计算下一次等待，退避立刻生效，不会保留旧预约。
  let gateTail = Promise.resolve();
  const gate = () => {
    if (!gateOn) return Promise.resolve();
    const turn = gateTail.then(async () => {
      const t = now();
      if (nextSlotAt > t) await sleep(nextSlotAt - t);
      const released = now();
      nextSlotAt = Math.max(released, t) + intervalMs;
    });
    gateTail = turn.catch(() => {});
    return turn;
  };
  const cache = opts.cache && typeof opts.cache === 'object' ? opts.cache : null;
  const fresh = !!opts.fresh;
  const rawDump = typeof opts.rawDump === 'function' ? opts.rawDump : null;
  const sample = typeof opts.sample === 'function' ? opts.sample : null;

  const out = new Array(total);
  let limit = requested;
  let active = 0;
  let cursor = 0;
  let done = 0;
  let okCount = 0;
  let failed = 0;
  let cacheHits = 0;
  let failStreak = 0;
  let okStreak = 0;
  const t0 = now();
  const adjustments = [];

  const emitProgress = () => {
    const elapsedMs = Math.max(1, now() - t0);
    const perMs = done / elapsedMs;
    const rate = Math.round((done * 1000 / elapsedMs) * 10) / 10;
    const etaMs = done > 0 && perMs > 0 ? Math.round((total - done) / perMs) : null;
    callOn(onProgress, {
      done, total, ok: okCount, failed, cache: cacheHits,
      rate, etaMs, concurrency: limit, elapsedMs,
    });
  };

  // 自适应：连续失败 → 减半；连续成功 → +25%
  const onResult = (kind, reason) => {
    if (kind === 'fail') {
      failStreak++;
      okStreak = 0;
      if (failStreak >= downThreshold) {
        failStreak = 0;
        if (limit > minLimit) {
          const from = limit;
          limit = Math.max(minLimit, Math.floor(limit / 2));
          const why = reason === 'ratelimit' ? '限流' : '空详情';
          const ev = {
            from, to: limit, reason,
            msg: '并发 ' + from + ' → ' + limit + '（连续 ' + downThreshold + ' 次' + why + '）',
            done, total,
          };
          adjustments.push(ev);
          lg.event('concurrency', ev);
        }
      }
      return;
    }
    okStreak++;
    failStreak = 0;
    if (okStreak % 25 === 0 && intervalMs > minIntervalMs) {
      const from = intervalMs;
      intervalMs = Math.max(minIntervalMs, Math.floor(intervalMs * 0.95));
      if (intervalMs !== from) {
        lg.event('rate', {
          from, to: intervalMs, ratePerSec: Math.round(1000 / intervalMs * 10) / 10,
          msg: '限速 ' + Math.round(1000 / intervalMs * 10) / 10 + ' 次/秒（连续成功，收回来）',
          done, total,
        });
      }
    }
    if (okStreak >= upThreshold) {
      okStreak = 0;
      if (limit < growthCeil) {
        const from = limit;
        limit = Math.min(growthCeil, Math.max(from + 1, Math.ceil(from * growthFactor)));
        const ev = {
          from, to: limit, reason: 'success',
          msg: '并发 ' + from + ' → ' + limit + '（连续 ' + upThreshold + ' 次成功）',
          done, total,
        };
        adjustments.push(ev);
        lg.event('concurrency', ev);
      }
    }
  };

  const one = async (rec) => {
    // 1) 缓存命中就不发请求（--fresh 时忽略缓存，但缓存文件不删）
    if (!fresh && cache) {
      const ent = cache[cacheKeyOf(rec)];
      const sameTime = !ent || ent.playTime == null || rec.playTime == null || Number(ent.playTime) === Number(rec.playTime);
      if (ent && ent.d && ent.d.rating != null && sameTime) {
        return { kind: 'cache', rec: Object.assign({}, rec, ent.d) };
      }
    }
    // 2) 抓。每次失败都发 retry 事件（attempt 是刚失败的那次）
    let reason = 'nodetail';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let r;
      try {
        await gate();
        r = await tryDetail(api, rec);
      } catch (e) {
        reason = 'error';
        if (attempt < maxAttempts) {
          lg.event('retry', retryPayload(rec, attempt, maxAttempts, reason, errorDelayMs, { phase: 'details', message: (e && e.message) || '' }));
          if (errorDelayMs > 0) await sleep(errorDelayMs);
        }
        continue;
      }
      if (r.ok) {
        try { sample && sample(r.md, r.ss); } catch { /* 调试样本失败不影响 */ }
        try { rawDump && rawDump(rec, r.md); } catch { /* 归档失败不影响 */ }
        if (cache) cache[cacheKeyOf(rec)] = { playTime: rec.playTime, at: new Date().toISOString(), d: r.d };
        if (sleepMs > 0) await sleep(sleepMs);              // 限速是显式参数，成功路径默认不等
        return { kind: 'ok', rec: Object.assign({}, rec, r.d) };
      }
      reason = r.reason;
      if (reason === 'ratelimit') {
        rateHits++;
        const hitAt = now();
        // 并发请求会几乎同时收到一串限流响应：同一波只乘一次 1.6，避免 7→4.4→2.7→1.7→1.3 的过冲。
        // 冷却期后仍限流会继续退避；冷却期从「上一次调整」起算。
        if (hitAt - lastRateAdjustAt >= rateLimitCooldownMs) {
          lastRateAdjustAt = hitAt;
          const from = intervalMs;
          intervalMs = Math.min(maxIntervalMs, Math.ceil(intervalMs * 1.6));
          if (intervalMs !== from) {
            lg.event('rate', {
              from, to: intervalMs, ratePerSec: Math.round(1000 / intervalMs * 10) / 10,
              msg: '限速 ' + Math.round(1000 / from * 10) / 10 + ' → ' + Math.round(1000 / intervalMs * 10) / 10 + ' 次/秒（收到限流，同一波只调整一次）',
              done, total,
            });
          }
        }
      }
      if (attempt < maxAttempts) {
        lg.event('retry', retryPayload(rec, attempt, maxAttempts, reason, retryDelayMs, { phase: 'details' }));
        if (retryDelayMs > 0) await sleep(retryDelayMs);
      }
    }
    if (sleepMs > 0) await sleep(sleepMs);
    return { kind: 'fail', reason, rec: Object.assign({}, rec, { err: 'nodetail' }) };
  };

  const running = new Set();
  const spawn = () => {
    while (active < limit && cursor < total) {
      active++;
      const p = worker().finally(() => running.delete(p));
      // worker() 已在内部 catch 全部异常（下面 try/finally），这里不会 reject
      running.add(p);
    }
  };

  async function worker() {
    try {
      for (;;) {
        if (active > limit) break;                 // 刚被降并发：多余的 worker 逐步退出
        const idx = cursor++;
        if (idx >= total) break;
        const rec = records[idx];
        let res;
        try {
          res = await one(rec);
        } catch (e) {
          // 单条记录出意外（字段缺失之类）不能把整轮抓取带走：记失败，留给补抓
          res = { kind: 'fail', reason: 'error', rec: Object.assign({}, rec, { err: 'nodetail' }) };
          lg.event('error', { scope: 'detail', key: detailKeyOf(rec), message: (e && e.message) || String(e) });
        }
        out[idx] = res.rec;
        done++;
        if (res.kind === 'fail') {
          failed++;
          onResult('fail', res.reason);
        } else {
          okCount++;
          if (res.kind === 'cache') cacheHits++;
          onResult('ok');
        }
        if (done % 10 === 0 || done === total) emitProgress();
        spawn();                                    // 并发涨了/有空位就补 worker
      }
    } finally {
      active--;
      if (active < limit && cursor < total) spawn();
    }
  }

  if (total > 0) spawn();
  while (running.size) await Promise.all([...running]);

  const stats = {
    total, ok: okCount, failed, cache: cacheHits,
    requested, minConcurrency: minLimit, maxConcurrency: maxCeil,
    ratePerSec, finalRatePerSec: intervalMs > 0 ? Math.round(1000 / intervalMs * 10) / 10 : 0, rateLimitHits: rateHits,
    finalConcurrency: limit, adjustments,
    elapsedMs: Math.max(0, now() - t0),
  };
  Object.defineProperty(out, 'stats', { value: stats, enumerable: false, configurable: true, writable: true });
  return out;
}

// ---------------------------------------------------------------- 补抓

/**
 * 补抓没拿到详情的记录。
 *
 * 并发下详情会成片回 nodetail（服务端像是有个短时黑名单），串行重试能把绝大多数补回来，
 * 所以失败不是丢掉，而是降速再跑一遍，最多 rounds 轮。
 *
 * @param {{
 *   api: Function, list: object[], rounds?: number,
 *   onProgress?: Function, log?: object|Function, cache?: object|null,
 *   rawDump?: Function, sample?: Function,
 *   maxAttempts?: number, retryDelayMs?: number, errorDelayMs?: number, sleepMs?: number,
 * }} opts
 * @returns {Promise<Array<object>>} 同一个数组（就地修好，err 被删掉）
 */
export async function repairDetails(opts = {}) {
  const api = opts.api;
  if (typeof api !== 'function') throw new TypeError('repairDetails: 必须注入 api(action, payload, tries)');
  const lg = makeLog(opts.log);
  const list = Array.isArray(opts.list) ? opts.list : [];
  const rounds = toInt(opts.rounds, 3, 1, 20);
  const maxAttempts = toInt(opts.maxAttempts, 3, 1, 10);
  const retryDelayMs = toNum(opts.retryDelayMs, 400);
  const errorDelayMs = toNum(opts.errorDelayMs, 500);
  const sleepMs = toNum(opts.sleepMs, 100);
  const cache = opts.cache && typeof opts.cache === 'object' ? opts.cache : null;
  const rawDump = typeof opts.rawDump === 'function' ? opts.rawDump : null;
  const sample = typeof opts.sample === 'function' ? opts.sample : null;
  let repaired = 0;

  for (let round = 1; round <= rounds; round++) {
    const bad = list.filter((r) => r && r.err);
    if (!bad.length) break;
    // 轮次事件由调用方从 onProgress 发（走 emit，GUI 也认）；这里只写一行人读日志，避免重复进 ndjson
    lg.text('补抓第 ' + round + ' 轮开始，剩 ' + bad.length + ' 条');
    callOn(opts.onProgress, { round, remaining: bad.length, repaired, total: list.length });
    let fixedThisRound = 0;
    for (const rec of bad) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let r;
        try {
          r = await tryDetail(api, rec);
        } catch (e) {
          if (attempt < maxAttempts) {
            lg.event('retry', retryPayload(rec, attempt, maxAttempts, 'error', errorDelayMs, { phase: 'repair', round, message: (e && e.message) || '' }));
            if (errorDelayMs > 0) await sleep(errorDelayMs);
          }
          continue;
        }
        if (r.ok) {
          try { sample && sample(r.md, r.ss); } catch { /* 忽略 */ }
          try { rawDump && rawDump(rec, r.md); } catch { /* 忽略 */ }
          if (cache) cache[cacheKeyOf(rec)] = { playTime: rec.playTime, at: new Date().toISOString(), d: r.d };
          Object.assign(rec, r.d);
          delete rec.err;
          repaired++;
          fixedThisRound++;
          break;
        }
        if (attempt < maxAttempts) {
          lg.event('retry', retryPayload(rec, attempt, maxAttempts, r.reason, retryDelayMs, { phase: 'repair', round }));
          if (retryDelayMs > 0) await sleep(retryDelayMs);
        }
      }
      if (sleepMs > 0) await sleep(sleepMs);
    }
    lg.text('补抓第 ' + round + ' 轮：补回 ' + fixedThisRound + '，剩 ' + list.filter((r) => r && r.err).length);
  }

  const stillBad = list.filter((r) => r && r.err).length;
  lg.event('repair-done', { repaired, remaining: stillBad });
  callOn(opts.onProgress, { round: rounds, remaining: stillBad, repaired, total: list.length, done: true });
  const stats = { repaired, remaining: stillBad, rounds };
  Object.defineProperty(list, 'repairStats', { value: stats, enumerable: false, configurable: true, writable: true });
  return list;
}
