// 权威分类（COMMON / PICK UP）的读写层。
//
// 为什么需要它：`data/songs-meta.json` 的 `gen`（世代）+ `unlock`（解禁标签）只是**启发式**，
// 而且 `fetch.mjs` 早期实现里还带一个 `2026-06-30` 分界日 —— 同一首歌在分界日前后会被判成
// 两个不同的池子（实测快照里 23 张谱面 / 12 首曲目左右横跳）。真正的分类只有小程序接口知道，
// 由 `capture.mjs` 截包落到 `data/song-tags.json`（格式见 docs/dev-contract-v1.2.md §1.1）。
//
// 本文件只做「读 / 问 / 写」，不含任何 jubility 计算；口径计算仍在 lib/model.mjs。
// 读取一律容错：文件不存在、坏 JSON、结构不对 → 返回 null，调用方回退启发式即可。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.dirname(HERE);
// 默认落点：<项目根>/data/song-tags.json
export const TAGS_FILE = path.join(ROOT, 'data', 'song-tags.json');

// §1.1 只允许这两个值
export const SCOPES = ['common', 'pick'];

function normScope(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (s === 'common' || s === 'pick') return s;
  // 容忍中文/别名写法（截包时可能直接抄界面文案）
  if (s === 'pickup' || s === 'pick up' || s === 'pick_up' || s === 'pickup-new') return 'pick';
  if (s === 'new' || s === '本代' || s === '新曲') return 'pick';
  if (s === 'old' || s === '旧世代' || s === '旧曲') return 'common';
  return null;
}

// 判断「这个对象整体就是一串 sid → 条目」——兼容 capture 直接写 map 不带 items 外壳
function looksLikeItemMap(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (!keys.length) return false;
  const hit = keys.slice(0, 20).filter((k) => /^\d+$/.test(k)).length;
  return hit >= Math.min(3, keys.length) || hit === keys.length;
}

// 把各种来源的 items（对象 map / 数组）规整成 { sid: { scope, ... } }，非法条目丢掉
function normalizeItems(raw) {
  const out = {};
  const put = (sid, v) => {
    if (sid == null || !v || typeof v !== 'object') return;
    const id = String(sid).trim();
    if (!id) return;
    const scope = normScope(v.scope);
    if (!scope) return;                       // 没有合法 scope 的条目不要，别污染口径
    const item = { ...v, scope };
    if (item.title != null) item.title = String(item.title);
    if (item.gen != null) item.gen = String(item.gen);
    out[id] = item;
  };
  if (Array.isArray(raw)) {
    for (const v of raw) put(v && (v.sid ?? v.id ?? v.songId), v);
  } else if (raw && typeof raw === 'object') {
    for (const [sid, v] of Object.entries(raw)) put(sid, v);
  }
  return out;
}

/**
 * 读 data/song-tags.json。
 * @param {string} [file] 默认 TAGS_FILE
 * @returns {{generatedAt?:string, source?:string, roleid?:string, capture?:string,
 *            items: Record<string, {scope:'common'|'pick', title?:string, gen?:string,
 *                                   pic?:string, by?:string, at?:string}>} | null}
 *          文件不存在 / 坏 JSON / 结构不对 → null（绝不抛）
 */
export function loadTags(file = TAGS_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;                                // 不存在、没权限：都当没有
  }
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;                                // 坏 JSON：当没有，别让整条流水线停
  }
  if (!j || typeof j !== 'object') return null;

  // 外壳：{ generatedAt, source, ..., items }；没外壳就当整份是 items
  const hasShell = j.items != null && typeof j.items === 'object';
  const items = normalizeItems(hasShell ? j.items : (looksLikeItemMap(j) ? j : null));
  if (!Object.keys(items).length) return null;

  return {
    ...(hasShell ? j : {}),
    generatedAt: j.generatedAt || null,
    source: j.source || null,
    roleid: j.roleid != null ? String(j.roleid) : null,
    capture: j.capture || null,
    items,
  };
}

/**
 * 问一首歌的权威分类。
 * @param {object|null} tags loadTags() 的返回值（也接受裸 items map）
 * @param {string|number} sid
 * @returns {'common'|'pick'|null} 没有/不认识 → null（调用方回退启发式）
 */
export function scopeOfTags(tags, sid) {
  if (!tags || typeof tags !== 'object' || sid == null) return null;
  const items = tags.items && typeof tags.items === 'object' ? tags.items : tags;
  const it = items[String(sid).trim()];
  if (!it) return null;
  if (typeof it === 'string') return normScope(it);
  if (typeof it !== 'object') return null;
  return normScope(it.scope);
}

/**
 * 原子写 tags（tmp + rename，同目录）。
 * 写入前会规整 items：只保留合法 scope 的条目，避免半截数据把整份口径搞坏。
 * @param {object} obj 至少要有 items；generatedAt/source 原样保留
 * @param {string} [file] 默认 TAGS_FILE
 * @returns {string} 真正写入的路径
 */
export function saveTags(obj, file = TAGS_FILE) {
  if (!obj || typeof obj !== 'object') throw new TypeError('saveTags: 需要对象');
  const payload = {
    ...obj,
    generatedAt: obj.generatedAt || new Date().toISOString(),
    source: obj.source || 'capture',
    ...(obj.roleid != null ? { roleid: String(obj.roleid) } : {}),
    ...(obj.capture ? { capture: obj.capture } : {}),
    items: normalizeItems(obj.items),
  };
  if (!Object.keys(payload.items).length) throw new Error('saveTags: items 里没有合法的 scope');

  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清不掉就算了，别掩盖原始错误 */ }
    throw e;
  }
  return file;
}
