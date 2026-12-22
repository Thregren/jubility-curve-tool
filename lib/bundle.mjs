// 新版抓取数据规范（v1.0）的中央模块：
//   - 单文件 bundle 结构（玩家资料 + 游玩记录 + 可选头像 PNG 的 base64）
//   - 从旧抓取器合并后的详情对象构造规范 records 条目（导出前做核对/清洗）
//   - 字段校验（上传/落盘前）
//   - 按复合键的保守合并（不同玩家隔离由调用方用 profile 目录保证）
//
// bundle 结构（一个文件包含玩家信息和游玩记录）：
// {
//   "format": "yyj-jubeat-bundle", "version": 1, "source": "wahlap",
//   "roleid": "<当前授权游戏角色 id>", "fetchedAt": "...Z", "exportedAt": "...Z",
//   "player": { "fetchedAt": "...Z", "normalized": { ...白名单字段 } } | null,
//   "avatarPngBase64": "...",            // 可选；严格 PNG 原始字节的 base64
//   "records": [ ...规范 records 条目 ]
// }
// 上传时由 uploader 拆成现有外部接口要求的 records.json / player.json / avatar.png 三个请求，
// 不要求服务端改动；本地只保存这一个数据文件（缓存/日志另在角色目录内隔离）。

export const BUNDLE_FORMAT = 'yyj-jubeat-bundle';
export const BUNDLE_VERSION = 1;
export const ALLOWED_DIFFS = new Set([1, 2, 3, 9, 10, 11]);
export const GRADE_MINS = [500000, 700000, 800000, 850000, 900000, 950000, 980000, 1000000];

const CTRL = /[\u0000-\u001f\u007f]/;

export function byteLength(s) {
  return Buffer.byteLength(String(s), 'utf8');
}

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v);
}

// 曲名/艺术家：控制字符（制表符/换行）整理为空格并修剪首尾；按 UTF-8 字节截断且不切坏多字节字符
export function cleanText(v, maxBytes = 512) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/[\t\r\n\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (byteLength(s) <= maxBytes) return s;
  let cut = s;
  while (cut && byteLength(cut) > maxBytes) cut = cut.slice(0, -1);
  return cut.trim();
}

export function gradeOfScore(sc) {
  if (!isInt(sc) || sc < 0 || sc > 1000000) throw new Error('invalid score');
  return 1 + GRADE_MINS.filter((min) => sc >= min).length;
}

export function isZeroScore(record) {
  const raw = record && (record.sc ?? record.score);
  return raw != null && Number(raw) === 0;
}

// ---------------------------------------------------------------- density / segmentTiming（规范 5.4）

export function readDensity(graph) {
  if (!Array.isArray(graph) || graph.length !== 120) return undefined;
  let sum = 0;
  for (const n of graph) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 1000000) return undefined;
    sum += n;
  }
  if (sum < 1 || sum > 1000000) return undefined;
  return graph.slice();
}

export function readSegmentTiming(density, notes, miss, errors) {
  if (!Array.isArray(density) || density.length !== 120) return undefined;
  let total = 0;
  for (const n of density) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 1000000) return undefined;
    total += n;
  }
  if (total < 1 || total > 1000000 || miss !== 0 || notes !== total) return undefined;
  if (!Array.isArray(errors) || errors.length !== total) return undefined;
  if (!errors.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 10000)) return undefined;
  let index = 0;
  return density.map((count) => {
    if (!count) return null;
    let sum = 0;
    for (let i = 0; i < count; i++) sum += errors[index++];
    return Math.round((sum / count) * 10) / 10;
  });
}

// ---------------------------------------------------------------- 玩家资料白名单（规范 7）

function numOrOmit(v, min = 0, max = 1e10, integer = false) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  if (v < min || v > max) return undefined;
  if (integer && !Number.isSafeInteger(v)) return undefined;
  return v;
}

const RADAR_DIMS = ['acc', 'peak', 'slide', 'handTrip', 'hold', 'chord'];

export function whitelistNormalized(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  const name = cleanText(raw.name || raw.nickName, 256);
  if (!name) return null;
  out.name = name;
  for (const k of ['lv', 'exp', 'expMax', 'rating', 'songs', 'achieves', 'badges', 'achieveRate']) {
    const v = numOrOmit(raw[k]);
    if (v !== undefined) out[k] = v;
  }
  if (raw.ratingName != null) {
    const s = cleanText(String(raw.ratingName), 96);
    if (s) out.ratingName = s;
  }
  const rank = {};
  if (isPlainObject(raw.rank)) {
    for (const k of ['jubility', 'role', 'size']) {
      const v = numOrOmit(raw.rank[k], 0, 1e10, true);
      if (v !== undefined) rank[k] = v;
    }
  }
  if (Object.keys(rank).length) out.rank = rank;
  if (Array.isArray(raw.grades) && raw.grades.length) {
    const byGrade = new Map();
    for (const g of raw.grades) {
      if (!isPlainObject(g)) continue;
      const grade = numOrOmit(g.grade, 1, 9, true);
      const count = numOrOmit(g.count, 0, 1e10, true);
      if (grade === undefined || count === undefined) continue;
      byGrade.set(grade, (byGrade.get(grade) || 0) + count);
    }
    if (byGrade.size) out.grades = [...byGrade.entries()].sort((a, b) => a[0] - b[0]).map(([grade, count]) => ({ grade, count }));
  }
  if (isPlainObject(raw.radar)) {
    const radar = {};
    const mineRaw = isPlainObject(raw.radar.mine) ? raw.radar.mine : raw.radar;
    const avgRaw = isPlainObject(raw.radar.avg) ? raw.radar.avg : null;
    const mine = {};
    for (const k of RADAR_DIMS) {
      const v = numOrOmit(mineRaw[k], 0, 1000);
      if (v !== undefined) mine[k] = v;
    }
    if (Object.keys(mine).length) radar.mine = mine;
    if (avgRaw) {
      const avg = {};
      for (const k of RADAR_DIMS) {
        const v = numOrOmit(avgRaw[k], 0, 1000);
        if (v !== undefined) avg[k] = v;
      }
      if (Object.keys(avg).length) radar.avg = avg;
    }
    if (isPlainObject(raw.radar.dimInfo)) {
      const dimInfo = {};
      for (const k of RADAR_DIMS) {
        const x = raw.radar.dimInfo[k];
        if (!isPlainObject(x)) continue;
        const item = {};
        for (const f of ['count', 'total', 'efficiency']) {
          const v = numOrOmit(x[f], 0, 1e8);
          if (v !== undefined) item[f] = v;
        }
        if (Object.keys(item).length) dimInfo[k] = item;
      }
      if (Object.keys(dimInfo).length) radar.dimInfo = dimInfo;
    }
    const totalSongs = numOrOmit(raw.radar.totalSongs, 0, 1e8, true);
    if (totalSongs !== undefined) radar.totalSongs = totalSongs;
    if (radar.mine || radar.avg) out.radar = radar;
  }
  const unlockRaw = raw.unlockMap || (raw.extras && raw.extras.musicMap && raw.extras.musicMap.data) || null;
  if (isPlainObject(unlockRaw) && Array.isArray(unlockRaw.routes)) {
    const routes = [];
    for (const r of unlockRaw.routes) {
      if (!isPlainObject(r)) continue;
      const rn = cleanText(r.name, 96);
      const cur = numOrOmit(r.cur ?? r.curProg, 0, 1e10, true);
      const max = numOrOmit(r.max ?? r.maxProg, 0, 10000, true);
      if (!rn || cur === undefined || max === undefined || cur > max) continue;
      routes.push({ name: rn, cur, max });
      if (routes.length >= 100) break;
    }
    if (routes.length) out.unlockMap = { routes };
  }
  return out;
}

export function buildPlayerSnapshot(normalized, fetchedAt = new Date().toISOString()) {
  const n = whitelistNormalized(normalized);
  if (!n) return null;
  const at = Number.isFinite(Date.parse(fetchedAt)) ? new Date(fetchedAt).toISOString() : new Date().toISOString();
  return { fetchedAt: at, normalized: n };
}

export function validatePlayerProfile(player) {
  if (!isPlainObject(player)) throw new Error('player 必须是对象');
  if (typeof player.fetchedAt !== 'string' || !Number.isFinite(Date.parse(player.fetchedAt))) throw new Error('player.fetchedAt 不是合法 ISO 时间');
  const n = player.normalized;
  if (!isPlainObject(n)) throw new Error('player 缺少 normalized 对象');
  if (typeof n.name !== 'string' || !n.name.trim()) throw new Error('player.normalized.name 缺失');
  const name = n.name.trim();
  if (byteLength(name) > 256 || CTRL.test(name)) throw new Error('player.normalized.name 超长或含控制字符');
  for (const k of ['lv', 'exp', 'expMax', 'rating', 'songs', 'achieves', 'badges', 'achieveRate']) {
    if (n[k] !== undefined && (typeof n[k] !== 'number' || !Number.isFinite(n[k]) || n[k] < 0 || n[k] > 1e10)) {
      throw new Error('player.normalized.' + k + ' 数值不合法');
    }
  }
  for (const k of ['rank', 'radar', 'unlockMap']) {
    if (n[k] !== undefined && !isPlainObject(n[k])) throw new Error('player.normalized.' + k + ' 必须是对象');
  }
  if (n.grades !== undefined) {
    if (!Array.isArray(n.grades) || n.grades.length > 9) throw new Error('player.normalized.grades 必须是最多 9 项的数组');
    for (const g of n.grades) {
      if (!isPlainObject(g) || !isInt(g.grade) || g.grade < 1 || g.grade > 9 || !isInt(g.count) || g.count < 0 || g.count > 1e10) {
        throw new Error('player.normalized.grades 条目不合法');
      }
    }
  }
  if (n.unlockMap && n.unlockMap.routes !== undefined) {
    if (!Array.isArray(n.unlockMap.routes) || n.unlockMap.routes.length > 100) throw new Error('player.normalized.unlockMap.routes 必须是最多 100 项的数组');
    for (const r of n.unlockMap.routes) {
      if (!isPlainObject(r) || typeof r.name !== 'string' || !r.name || byteLength(r.name) > 96 || !isInt(r.cur) || !isInt(r.max) || r.max < 0 || r.max > 10000 || r.cur < 0 || r.cur > r.max) {
        throw new Error('player.normalized.unlockMap.routes 条目不合法');
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------- records（规范 2/3/5）

const RECORD_BASIC_NUM = ['lv', 'rate'];
const JUD_KEYS = ['p', 'g', 'gd', 'po', 'ms'];
const EXJUD_KEYS = ['jp', 'p', 'g', 'gd', 'po', 'ms'];

function cleanId(v) {
  if (typeof v === 'string') return /^(0|[1-9][0-9]{0,19})$/.test(v) ? v : '';
  // 兼容还没改成字符串的旧归档：只接受安全整数
  if (isInt(v) && v >= 0) return String(v);
  return '';
}

// 一条详情合并后的内部对象 → 规范 record。返回 { record, reason }；不合格/冲突时 record 为 null。
export function buildSpecRecord(r) {
  const bad = (reason) => ({ record: null, reason });
  if (!isPlainObject(r)) return bad('不是对象');
  const id = cleanId(r.id);
  if (!id) return bad('id 不合法');
  const t = r.playTime;
  if (!isInt(t) || t < 1 || t > 253402271999) return bad('playTime 不合法');
  const sid = String(r.songId ?? '');
  if (!sid || byteLength(sid) > 320 || CTRL.test(sid)) return bad('songId 不合法');
  if (r.detailSongId != null && String(r.detailSongId) !== sid) return bad('详情 songId 与列表不一致');
  const d = r.diff;
  if (!ALLOWED_DIFFS.has(d)) return bad('diff 不合法');
  if (r.detailDiff != null && ((Number(r.detailDiff) & 7) !== (d & 7))) return bad('详情 diff 与列表不一致');
  const lv = r.lv;
  if (typeof lv !== 'number' || !Number.isFinite(lv) || lv < 0 || lv > 20) return bad('lv 不合法');
  const sc = r.score;
  if (!isInt(sc) || sc < 0 || sc > 1000000) return bad('score 不合法');
  if (r.detailScore != null && Number(r.detailScore) !== sc) return bad('详情 score 与列表不一致');
  const g = gradeOfScore(sc);
  if (r.grade != null && Number(r.grade) !== g) return bad('grade 与 score 不一致');
  const rate = r.musicRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1000) return bad('musicRate 不合法');
  const exc = sc === 1000000;
  if (r.isExc != null && Boolean(Number(r.isExc)) !== exc) return bad('isExc 与 score 不一致');
  const title = cleanText(r.specTitle || r.title || r.name || '', 512);
  const artist = cleanText(r.specArtist || r.artist || '', 512);
  const out = { id, t, sid, d, lv, sc, g, rate };
  if (title) out.title = title;
  if (artist) out.artist = artist;
  if (isInt(r.notes) && r.notes >= 0 && r.notes <= 1000000) out.notes = r.notes;
  if (typeof r.length === 'number' && Number.isFinite(r.length) && r.length >= 0 && r.length <= 36000) out.len = r.length;
  if (isPlainObject(r.radar)) {
    const radar = {};
    for (const k of ['notes', 'peak', 'slide', 'handTrip', 'hold', 'chord']) {
      const v = r.radar[k];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000) radar[k] = v;
    }
    if (Object.keys(radar).length) out.radar = radar;
  }
  if (isInt(r.maxCombos) && r.maxCombos >= 0 && r.maxCombos <= 1000000) out.combo = r.maxCombos;
  const jud = {};
  for (const k of JUD_KEYS) {
    const src = { p: r.perfect, g: r.great, gd: r.good, po: r.poor, ms: r.miss }[k];
    if (isInt(src) && src >= 0 && src <= 1000000) jud[k] = src;
  }
  if (Object.keys(jud).length === 5) out.jud = jud;
  if (isInt(r.fast) && r.fast >= 0 && r.fast <= 1000000) out.fast = r.fast;
  if (isInt(r.slow) && r.slow >= 0 && r.slow <= 1000000) out.slow = r.slow;
  if (r.isHard === 0 || r.isHard === 1 || typeof r.isHard === 'boolean') out.hard = Boolean(Number(r.isHard) || r.isHard === true);
  else if (d & 8) out.hard = true;
  if (r.easyMode === 0 || r.easyMode === 1 || typeof r.easyMode === 'boolean') out.easy = Boolean(Number(r.easyMode) || r.easyMode === true);
  if (r.isFc === 0 || r.isFc === 1 || typeof r.isFc === 'boolean') out.fc = Boolean(Number(r.isFc) || r.isFc === true);
  out.exc = exc;
  if (isInt(r.markerId) && r.markerId >= 0 && r.markerId <= 2147483647) out.marker = r.markerId;
  else if (typeof r.markerId === 'string' && /^[0-9]{1,10}$/.test(r.markerId)) out.marker = r.markerId;
  if (isInt(r.exScore) && r.exScore >= 0 && r.exScore <= 1000000) {
    // 上游旧局 exScore=0 有时是占位；有完整 EX 判定且合计>0 时省略 0
    const exSum = isPlainObject(r.exJud) ? Object.values(r.exJud).reduce((a, b) => a + (isInt(b) ? b : 0), 0) : 0;
    if (!(r.exScore === 0 && exSum > 0)) out.ex = r.exScore;
  }
  if (typeof r.delay === 'number' && Number.isFinite(r.delay) && Math.abs(r.delay) <= 10000) out.err = r.delay;
  if (r.exJud !== undefined && r.exJud !== null) out.exJud = r.exJud;
  if (r.segments !== undefined && r.segments !== null) out.segments = r.segments;
  if (r.timing !== undefined && r.timing !== null) out.timing = r.timing;
  if (r.density !== undefined && r.density !== null) out.density = r.density;
  if (r.segmentTiming !== undefined && r.segmentTiming !== null) out.segmentTiming = r.segmentTiming;
  try {
    validateSpecRecord(out);
  } catch (e) {
    return bad(e.message);
  }
  return { record: out, reason: '' };
}

export function validateSpecRecord(r, index = null) {
  const where = index == null ? 'records' : 'records 第 ' + (index + 1) + ' 条';
  const fail = (msg) => { throw new Error(where + '：' + msg); };
  if (!isPlainObject(r)) fail('必须是 JSON 对象');
  if (typeof r.id !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(r.id)) fail('id 必须是 1–20 位十进制字符串（允许 0，禁止前导零）');
  if (!isInt(r.t) || r.t < 1 || r.t > 253402271999) fail('t 必须是 1–253402271999 的整数 Unix 秒');
  if (typeof r.sid !== 'string' || !r.sid || byteLength(r.sid) > 320 || CTRL.test(r.sid)) fail('sid 必须是非空、最多 320 字节且无控制字符的字符串');
  if (!ALLOWED_DIFFS.has(r.d)) fail('d 必须是 1、2、3、9、10 或 11');
  if (typeof r.lv !== 'number' || !Number.isFinite(r.lv) || r.lv < 0 || r.lv > 20) fail('lv 必须是 0–20 的数字');
  if (!isInt(r.sc) || r.sc < 0 || r.sc > 1000000) fail('sc 必须是 0–1000000 的整数');
  if (!isInt(r.g) || r.g !== gradeOfScore(r.sc)) fail('g 必须与 sc 对应的评级一致');
  if (typeof r.rate !== 'number' || !Number.isFinite(r.rate) || r.rate < 0 || r.rate > 1000) fail('rate 必须是 0–1000 的数字');
  for (const k of ['title', 'artist']) {
    if (r[k] !== undefined && (typeof r[k] !== 'string' || byteLength(r[k]) > 512 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(r[k]))) {
      fail(k + ' 必须是最多 512 字节且不含非法控制字符的字符串');
    }
  }
  if (r.notes !== undefined && (!isInt(r.notes) || r.notes < 0 || r.notes > 1000000)) fail('notes 必须是 0–1000000 的整数');
  if (r.len !== undefined && (typeof r.len !== 'number' || !Number.isFinite(r.len) || r.len < 0 || r.len > 36000)) fail('len 必须是 0–36000 的数字');
  if (r.radar !== undefined) {
    if (!isPlainObject(r.radar)) fail('radar 必须是对象');
    for (const v of Object.values(r.radar)) if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000000) fail('radar 的值必须是 0–1000000 的有限 number');
  }
  if (r.combo !== undefined && (!isInt(r.combo) || r.combo < 0 || r.combo > 1000000)) fail('combo 必须是 0–1000000 的整数');
  if (r.jud !== undefined) {
    if (!isPlainObject(r.jud)) fail('jud 必须是对象');
    for (const [k, v] of Object.entries(r.jud)) {
      if (!JUD_KEYS.includes(k) || !isInt(v) || v < 0 || v > 1000000) fail('jud.' + k + ' 必须是 0–1000000 的整数');
    }
  }
  for (const k of ['fast', 'slow', 'ex']) {
    if (r[k] !== undefined && (!isInt(r[k]) || r[k] < 0 || r[k] > 1000000)) fail(k + ' 必须是 0–1000000 的整数');
  }
  for (const k of ['hard', 'easy', 'fc', 'exc']) {
    if (r[k] !== undefined && typeof r[k] !== 'boolean' && r[k] !== 0 && r[k] !== 1) fail(k + ' 必须是 boolean 或 0/1');
  }
  if (r.exc !== undefined) {
    const v = typeof r.exc === 'boolean' ? r.exc : r.exc === 1;
    if (v !== (r.sc === 1000000)) fail('exc 必须与 sc 是否满分一致');
  }
  if (r.marker !== undefined && !((isInt(r.marker) && r.marker >= 0 && r.marker <= 2147483647) || (typeof r.marker === 'string' && /^[0-9]{1,10}$/.test(r.marker)))) fail('marker 必须是 0–2147483647 的整数或最多 10 位数字字符串');
  if (r.err !== undefined && (typeof r.err !== 'number' || !Number.isFinite(r.err) || Math.abs(r.err) > 10000)) fail('err 必须是 ±10000 的 number');
  if (r.rating !== undefined && (typeof r.rating !== 'number' || !Number.isFinite(r.rating) || r.rating < 0 || r.rating > 1000)) fail('rating 必须是 0–1000 的 number');
  if (r.scope !== undefined && r.scope !== 'pick' && r.scope !== 'common') fail('scope 只能是 pick/common');
  if (r.exJud !== undefined) {
    if (!isPlainObject(r.exJud)) fail('exJud 必须是对象');
    let sum = 0;
    for (const k of EXJUD_KEYS) {
      if (r.exJud[k] !== undefined && (!isInt(r.exJud[k]) || r.exJud[k] < 0 || r.exJud[k] > 1000000)) fail('exJud.' + k + ' 必须是 0–1000000 的整数');
      if (r.exJud[k] !== undefined) sum += r.exJud[k];
    }
    if (!Object.keys(r.exJud).length || sum < 1 || sum > 1000000) fail('exJud 合计必须在 1–1000000');
  }
  if (r.segments !== undefined && (typeof r.segments !== 'string' || !/^[A-Za-z0-9_-]{40}$/.test(r.segments))) fail('segments 必须是 40 位 Base64URL');
  if (r.timing !== undefined) {
    if (!Array.isArray(r.timing) || r.timing.length !== 15) fail('timing 必须是长度 15 的数组');
    const [n, p10, p50, p90, ...bins] = r.timing;
    if (!isInt(n) || n < 1 || n > 1000000 || bins.length !== 11 || bins.some((b) => !isInt(b) || b < 0) || bins.reduce((a, b) => a + b, 0) !== n) fail('timing 样本数/桶不合法');
    if (![p10, p50, p90].every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 10000) || p10 > p50 || p50 > p90) fail('timing 分位数不合法');
  }
  if (r.density !== undefined) {
    if (!Array.isArray(r.density) || r.density.length !== 120) fail('density 必须是长度 120 的数组');
    let sum = 0;
    for (const n of r.density) {
      if (!isInt(n) || n < 0 || n > 1000000) fail('density 每项必须是 0–1000000 的整数');
      sum += n;
    }
    if (sum < 1 || sum > 1000000) fail('density 合计必须在 1–1000000');
  }
  if (r.segmentTiming !== undefined) {
    if (r.density === undefined) fail('segmentTiming 需要同时有 density');
    if (!Array.isArray(r.segmentTiming) || r.segmentTiming.length !== 120) fail('segmentTiming 必须是长度 120 的数组');
    let nonNull = 0;
    for (let i = 0; i < 120; i++) {
      const v = r.segmentTiming[i];
      if (v === null) { if (r.density[i] !== 0) fail('segmentTiming 非零密度段不能为 null'); continue; }
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 10000) fail('segmentTiming 每项必须是 ±10000 的 number 或 null');
      if (r.density[i] === 0) fail('segmentTiming 密度为 0 的段必须是 null');
      nonNull++;
    }
    if (!nonNull) fail('segmentTiming 至少需要一个非空偏移');
  }
  return true;
}

export function validateBundle(b) {
  if (!isPlainObject(b)) throw new Error('bundle 必须是 JSON 对象');
  if (b.format !== BUNDLE_FORMAT) throw new Error('bundle.format 不正确');
  if (b.version !== BUNDLE_VERSION) throw new Error('bundle.version 不受支持');
  if (b.source !== 'wahlap') throw new Error('bundle.source 不正确');
  if (typeof b.roleid !== 'string' || !/^[0-9]{1,20}$/.test(b.roleid)) throw new Error('bundle.roleid 不合法');
  if (!Array.isArray(b.records)) throw new Error('bundle.records 必须是数组');
  if (b.records.length > 500000) throw new Error('bundle.records 条数过多');
  for (let i = 0; i < b.records.length; i++) validateSpecRecord(b.records[i], i);
  if (b.player !== undefined && b.player !== null) validatePlayerProfile(b.player);
  if (b.avatarPngBase64 !== undefined) {
    if (typeof b.avatarPngBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.avatarPngBase64)) throw new Error('avatarPngBase64 不是合法 base64');
  }
  return true;
}

// ---------------------------------------------------------------- 合并（规范 3.1）

export function compositeKey(rec, { source = 'wahlap', roleid = '' } = {}) {
  return JSON.stringify([source, roleid, rec.t, String(rec.id), rec.sid, Number(rec.d) & 7]);
}

function sameBasics(a, b) {
  return a.t === b.t && String(a.id) === String(b.id) && a.sid === b.sid && (a.d & 7) === (b.d & 7) &&
    a.lv === b.lv && a.sc === b.sc && a.g === b.g && a.rate === b.rate;
}

// 旧记录保留基本字段（title/artist/lv/sc/g/rate）；同一复合键的新详情只补旧记录缺少的可选字段。
// 基本字段冲突时保留旧值并记入 conflicts（待核查），不覆盖。
export function mergeSpecRecords(prev, fresh, { source = 'wahlap', roleid = '' } = {}) {
  const map = new Map();
  const order = [];
  let added = 0, updated = 0, kept = 0, conflicts = 0;
  for (const r of Array.isArray(prev) ? prev : []) {
    if (!r) continue;
    const k = compositeKey(r, { source, roleid });
    if (map.has(k)) { conflicts++; continue; }
    map.set(k, r);
    order.push(k);
  }
  const prevKeys = new Set(map.keys());
  const touched = new Set();
  for (const r of Array.isArray(fresh) ? fresh : []) {
    if (!r) continue;
    const k = compositeKey(r, { source, roleid });
    if (!map.has(k)) {
      map.set(k, r);
      order.push(k);
      added++;
      touched.add(k);
      continue;
    }
    if (touched.has(k)) continue; // fresh 内同键重复：保留第一条
    touched.add(k);
    const old = map.get(k);
    if (!sameBasics(old, r)) { conflicts++; continue; }
    let changed = false;
    const next = { ...old };
    for (const [f, v] of Object.entries(r)) {
      if (f === 'title' || f === 'artist') { if (next[f] == null || next[f] === '') { next[f] = v; changed = true; } continue; }
      if (['id', 't', 'sid', 'd', 'lv', 'sc', 'g', 'rate'].includes(f)) continue;
      if (next[f] === undefined) { next[f] = v; changed = true; }
    }
    if (changed) { map.set(k, next); updated++; }
  }
  for (const k of prevKeys) if (!touched.has(k)) kept++;
  const records = order.map((k) => map.get(k));
  records.sort((a, b) => (a.t - b.t) || String(a.id).localeCompare(String(b.id)));
  return { records, added, updated, kept, conflicts, prev: Array.isArray(prev) ? prev.length : 0, fresh: Array.isArray(fresh) ? fresh.length : 0 };
}

export function bundleSummary(bundle) {
  const records = Array.isArray(bundle && bundle.records) ? bundle.records : [];
  let ePlays = 0, zeroPlays = 0;
  const charts = new Set();
  const days = new Set();
  const dayOf = (t) => new Date(t * 1000 + 8 * 3600e3).toISOString().slice(0, 10);
  for (const r of records) {
    if (r.sc === 0) zeroPlays++;
    else if (r.sc <= 499999) ePlays++;
    charts.add(r.sid + '_' + (r.d & 7));
    days.add(dayOf(r.t));
  }
  return {
    records: records.length, ePlays, zeroPlays,
    charts: charts.size, days: days.size,
    first: days.size ? [...days].sort()[0] : null,
    last: days.size ? [...days].sort().at(-1) : null,
    active: records.length - ePlays - zeroPlays,
  };
}

// ---------------------------------------------------------------- 数据包格式判断

export function isBundleObject(v) {
  return isPlainObject(v) && v.format === BUNDLE_FORMAT && Array.isArray(v.records);
}
