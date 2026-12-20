#!/usr/bin/env node
// 交付自检：一条命令把「数据 → 口径 → 产物 → 缓存」全查一遍，输出 PASS/FAIL 表。
//
//   node scripts/verify.mjs            查一遍
//   node scripts/verify.mjs --json     机器可读输出
//   node scripts/verify.mjs --strict   有 WARN 也算失败（发版前用）
//
// 只读，不写任何东西。退出码：0 全过 / 1 有 FAIL / 2 有 WARN（--strict 时 1）
import fs from 'node:fs';
import path from 'node:path';
import { GRADE_ORDER, loadGradeIcons } from '../lib/grade-icons.mjs';
import { splitEPlays } from '../lib/model.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const strict = argv.includes('--strict');

const rows = [];
const add = (level, name, detail) => rows.push({ level, name, detail });
const pass = (n, d) => add('PASS', n, d);
const fail = (n, d) => add('FAIL', n, d);
const warn = (n, d) => add('WARN', n, d);
const info = (n, d) => add('INFO', n, d);

const readJson = (f, dflt = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isDir = (f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };
const listDir = (f, re) => { try { return fs.readdirSync(f).filter((x) => re.test(x)); } catch { return []; } };
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const kb = (n) => (n > 1024 * 1024 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB');

// ---------------------------------------------------------------- 1. 快照
const RECORDS = path.join(ROOT, 'data', 'records.json');
const META = path.join(ROOT, 'data', 'fetch-meta.json');
const raw = readJson(RECORDS, null);
const { records: recs, ePlays, zeroPlays } = splitEPlays(Array.isArray(raw) ? raw : []);
const meta = readJson(META, {});
if (!Array.isArray(raw) || !raw.length) {
  fail('快照', 'data/records.json 不存在或为空（先跑 node fetch.mjs）');
} else {
  const charts = new Set(recs.map((r) => r.sid + '_' + r.d));
  const days = new Set(recs.map((r) => new Date(r.t * 1000 + 8 * 3600e3).toISOString().slice(0, 10)));
  pass('快照', `${recs.length} 条 / ${charts.size} 谱面 / ${days.size} 天 / ${new Set(recs.map((r) => r.sid)).size} 首 · E ${ePlays} 局 / 0 分 ${zeroPlays} 局另计`);
  const src = { tag: 0, guess: 0, default: 0, none: 0 };
  for (const r of recs) {
    const k = r.scopeSrc || 'none';
    src[k] = (src[k] || 0) + 1;
  }
  const srcText = `tag ${src.tag} / guess ${src.guess} / default ${src.default}${src.none ? ' / 无字段 ' + src.none : ''}`;
  if (src.none > 0) warn('分类来源', srcText + '（老快照没有 scopeSrc，报告里会按 guess 标注）');
  else pass('分类来源', srcText);
}

// ---------------------------------------------------------------- 2. 服务器对账
const TAGS = path.join(ROOT, 'data', 'song-tags.json');
const RI = path.join(ROOT, 'data', 'rating-info.json');
const RIC = path.join(ROOT, 'data', 'capture', 'rating', 'rating_info.json');
const tags = readJson(TAGS, null);
const rating = readJson(RI, null) || readJson(RIC, null);
const serverTotal = rating && typeof rating.rating_value === 'number' ? rating.rating_value
  : (tags && typeof tags.serverTotal === 'number' ? tags.serverTotal : (meta.jubilityServer ?? null));
if (tags && tags.items) pass('分类标签', `${Object.keys(tags.items).length} 首（来源 ${tags.source || '?'}）`);
else warn('分类标签', '没有 data/song-tags.json —— 分类只能靠规则推断（跑 node capture.mjs 或 fetch 自动生成）');

// 用快照 + 标签/规则重算 best60，跟服务器比
function best60Total() {
  if (!Array.isArray(raw) || !raw.length) return null;
  const best = new Map();
  for (const r of recs) {
    if (!r.rating) continue;
    const k = r.sid + '_' + r.d;
    const prev = best.get(k);
    if (!prev || r.rating > prev.rating) best.set(k, r);
  }
  const songsMeta = readJson(path.join(ROOT, 'data', 'songs-meta.json'), {});
  const scopeNow = (r) => {
    const t = tags && tags.items && tags.items[String(r.sid)];
    if (t && t.charts && t.charts[String(r.d)]) return t.charts[String(r.d)];
    if (t && (t.scope === 'common' || t.scope === 'pick')) return t.scope;
    if (String(r.sid).startsWith('99')) return 'pick';
    const m = songsMeta[String(r.sid)] || {};
    if (m.gen === '音乐魔方' || m.gen === 'Ave.') return 'pick';
    const u = m.unlock || '';
    return u.startsWith('解禁II ') ? 'pick' : 'common';   // 2026-06-30 之后的当期解禁路线
  };
  let total = 0, slots = 0;
  for (const scope of ['common', 'pick']) {
    const top = [...best.values()].filter((r) => scopeNow(r) === scope).sort((a, b) => b.rating - a.rating).slice(0, 30);
    total += top.reduce((s, r) => s + r.rating, 0);
    slots += top.length;
  }
  return { total: Math.round(total * 10) / 10, slots };
}
const calc = best60Total();
if (calc && serverTotal != null) {
  const d = Math.round((calc.total - serverTotal) * 10) / 10;
  if (Math.abs(d) <= 0.2) pass('服务器对账', `本地 best60 ${calc.total} = 服务器 ${serverTotal}（Δ ${d}，舍入误差内）`);
  else if (Math.abs(d) <= 3) warn('服务器对账', `本地 ${calc.total} vs 服务器 ${serverTotal}（Δ ${d}，多半是几张谱面的池归属还差）`);
  else fail('服务器对账', `本地 ${calc.total} vs 服务器 ${serverTotal}（Δ ${d}）—— 分类口径不对`);
} else if (calc) warn('服务器对账', `本地 best60 ${calc.total}，但没有服务器数值可对（跑一次 fetch 会写 jubilityServer）`);
if (rating && rating.list_common && rating.list_pickup) {
  info('服务器榜单', `COMMON ${rating.list_common.length} 张 / PICK UP ${rating.list_pickup.length} 张 / rating_value ${rating.rating_value}`);
}

// ---------------------------------------------------------------- 3. 曲库元数据
const SONGS = path.join(ROOT, 'data', 'songs-meta.json');
const songs = readJson(SONGS, {});
if (songs && Object.keys(songs).length) {
  const played = new Set(recs.map((r) => String(r.sid)));
  const missing = [...played].filter((s) => !songs[s]);
  if (!missing.length) pass('曲库元数据', `${Object.keys(songs).length} 首，已游玩的全部覆盖`);
  else warn('曲库元数据', `${Object.keys(songs).length} 首；已游玩的 ${played.size} 首里 ${missing.length} 首查不到（会按规则兜底）`);
}

// ---------------------------------------------------------------- 4. 封面与图标
const COVERS = path.join(ROOT, 'covers');
const byId = listDir(path.join(COVERS, 'by-id'), /\.png$/i).length;
const thumbs = listDir(path.join(COVERS, 'thumb'), /\.(jpg|png)$/i).length;
const manifest = readJson(path.join(COVERS, 'manifest.json'), []);
if (byId === 0) fail('封面', 'covers/by-id 是空的（跑 node covers.mjs）');
else {
  const okCount = Array.isArray(manifest) ? manifest.filter((m) => m && m.ok).length : 0;
  if (thumbs >= byId * 0.95) pass('封面', `原图 ${byId} / 缩略图 ${thumbs} / manifest ok ${okCount}`);
  else warn('封面', `原图 ${byId} / 缩略图 ${thumbs}（缩略图不足，报告会退化成占位图；跑 node covers.mjs --thumbs-only）`);
}
const grades = loadGradeIcons({ root: ROOT }).byGrade.size;
const maps = listDir(path.join(ROOT, 'data', 'maps'), /\.png$/i).length;
const gradeSummary = `内置评级 ${grades}/${GRADE_ORDER.length} · 解禁 ${maps}/5`;
if (grades === GRADE_ORDER.length && maps >= 5) pass('图标', gradeSummary);
else warn('图标', gradeSummary);

// ---------------------------------------------------------------- 5. 产物
const OUT = path.join(ROOT, 'out');
const html = path.join(OUT, 'report.html');
if (!exists(html)) warn('报告', 'out/report.html 还没生成（node report.mjs --no-open）');
else {
  const s = size(html);
  const text = fs.readFileSync(html, 'utf8');
  const covers = (text.match(/data:image\/jpeg;base64,/g) || []).length;
  const checks = [
    ['自检通过', text.includes('自检通过')],
    ['不含 undefined', !/>undefined<|"undefined"/.test(text)],
    ['含雷达', /class="radar"/.test(text) || /radar-mine/.test(text)],
    ['含评级次数', /grade-tile|grade-bar/.test(text)],
    ['含解禁进度', /unlock-route|unlock-grid/.test(text)],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([k]) => k);
  if (bad.length) warn('报告', `${kb(s)} · 缺：${bad.join('、')}`);
  else pass('报告', `${kb(s)} · 封面 ${covers} 张内联 · 自检/雷达/评级/解禁齐全`);
  if (s > 22 * 1024 * 1024) warn('报告体积', `${kb(s)} 偏大（字体约 8 MB + 封面约 2.6 MB 是正常量级，超过 22 MB 要查是不是重复内联）`);
}
for (const [name, f] of [['看板图', 'jubility-curve.png'], ['手机长图', 'mobile-poster.png']]) {
  const p = path.join(OUT, f);
  if (exists(p)) pass(name, `${f} · ${kb(size(p))}`);
  else info(name, `${f} 未生成（可选）`);
}

// ---------------------------------------------------------------- 6. 缓存与日志
const cache = path.join(ROOT, 'data', 'cache', 'details.json');
if (exists(cache)) {
  const j = readJson(cache, {});
  pass('增量缓存', `data/cache/details.json · ${Object.keys(j || {}).length} 条`);
} else info('增量缓存', '还没建立（下次 fetch 会自动写）');
const logs = path.join(ROOT, 'data', 'logs');
if (isDir(logs)) {
  const n = listDir(logs, /\.ndjson$/).length;
  pass('抓取日志', `data/logs · ${n} 份 ndjson`);
} else info('抓取日志', '还没建立（下次 fetch 会自动写）');
if (exists(path.join(ROOT, 'data', '.sysproxy-backup.json'))) fail('系统代理', '发现未还原的代理快照 —— 跑 node fetch.mjs --restore');
else pass('系统代理', '没有残留快照');

// ---------------------------------------------------------------- 输出
const order = { FAIL: 0, WARN: 1, INFO: 2, PASS: 3 };
rows.sort((a, b) => order[a.level] - order[b.level]);
if (asJson) {
  console.log(JSON.stringify({ ok: !rows.some((r) => r.level === 'FAIL'), strictOk: !rows.some((r) => r.level === 'FAIL' || r.level === 'WARN'), rows }, null, 1));
} else {
  const icon = { PASS: '✅', WARN: '⚠️ ', FAIL: '❌', INFO: 'ℹ️ ' };
  console.log('\n音游街抓取 · 交付自检\n' + '─'.repeat(64));
  for (const r of rows) console.log(` ${icon[r.level]} ${r.name.padEnd(10)} ${r.detail}`);
  const fails = rows.filter((r) => r.level === 'FAIL').length;
  const warns = rows.filter((r) => r.level === 'WARN').length;
  console.log('─'.repeat(64));
  console.log(` ${fails ? '❌ 有 ' + fails + ' 项失败' : '✅ 没有失败项'}${warns ? ' · ⚠️ ' + warns + ' 项提醒' : ''}\n`);
}
process.exit(rows.some((r) => r.level === 'FAIL') ? 1 : (strict && rows.some((r) => r.level === 'WARN') ? 2 : 0));
