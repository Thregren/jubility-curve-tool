// 评级（EXC / SSS / SS / S / A / B / C / D / E）的次数统计与图标。
//
// 数据来源（截包实测 2026-12-08）：
//   player_info.data.gradeStat = [{grade:9,count:2},{grade:8,count:90},…,{grade:1,count:109}]
//     —— grade 就是 rank_grade 里的 rate_lv（9=EXC … 1=E）
//   rank_grade.data = [{id, name:'exc', pic:'https://music-st…/res_out/grade/<md5>.png',
//                       rate_lv:9, score_min:'1000000', score_max:'1000000'}, …]
// 截图里那张「评级次数」= EXC 2 / SSS 90 / SS 134 / S 176 / A 66 / B 27 / C 9 / D 0 / E 109。
//
// 图标是公开 CDN 上的小 PNG（不需要 token），这里下到 data/grades/<rate_lv>.png，
// 报告再 base64 内联（9 张，几十 KB 级别）。
import fs from 'node:fs';
import path from 'node:path';
import { shrinkInPlace } from './img-resize.mjs';

export const GRADE_ORDER = [9, 8, 7, 6, 5, 4, 3, 2, 1];
export const GRADE_NAME = { 9: 'EXC', 8: 'SSS', 7: 'SS', 6: 'S', 5: 'A', 4: 'B', 3: 'C', 2: 'D', 1: 'E' };

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

export function readGradeTable(root = path.resolve(import.meta.dirname, '..')) {
  const files = [
    path.join(root, 'data', 'grade-table.json'),
    path.join(root, 'data', 'player.json'),
  ];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const list = j.grades || (j.extras && j.extras.rankGrade) || null;
      if (Array.isArray(list) && list.length) {
        const arr = list.data && Array.isArray(list.data) ? list.data : list;
        return arr.map((g) => ({
          rateLv: Number(g.rate_lv ?? g.rateLv ?? g.grade) || null,
          name: String(g.name || '').toUpperCase() || GRADE_NAME[Number(g.rate_lv)] || '',
          pic: typeof g.pic === 'string' ? g.pic : '',
          scoreMin: g.score_min ?? null,
          scoreMax: g.score_max ?? null,
        })).filter((g) => g.rateLv);
      }
    } catch { /* 下一个 */ }
  }
  return GRADE_ORDER.map((lv) => ({ rateLv: lv, name: GRADE_NAME[lv], pic: '', scoreMin: null, scoreMax: null }));
}

async function download(url, dest, { retries = 3, fetchImpl = null } = {}) {
  const f = fetchImpl || fetch;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await f(url, { headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 200) throw new Error('太小 ' + buf.length);
      const tmp = dest + '.' + process.pid + '.part';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dest);
      return { ok: true, bytes: buf.length };
    } catch (e) {
      if (i === retries - 1) return { ok: false, err: e.message };
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  return { ok: false, err: 'unknown' };
}

// 下载 9 张评级图标到 dir（默认 data/grades）。已有且 > 200B 就跳过。
export async function syncGradeIcons(opts = {}) {
  const root = opts.root || path.resolve(import.meta.dirname, '..');
  const dir = opts.dir || path.join(root, 'data', 'grades');
  const table = opts.table || readGradeTable(root);
  const out = { ok: 0, skipped: 0, failed: 0, missing: [] };
  fs.mkdirSync(dir, { recursive: true });
  for (const g of table) {
    if (!g.pic || !g.rateLv) { out.missing.push(g.rateLv); out.failed++; continue; }
    const dest = path.join(dir, g.rateLv + '.png');
    try {
      const st = fs.statSync(dest);
      if (st.size > 200 && !opts.force) { out.skipped++; continue; }
    } catch { /* 没下过 */ }
    const r = await download(g.pic, dest, { fetchImpl: opts.fetchImpl });
    if (r.ok) { shrinkInPlace(dest, 96, { skip: opts.noResize, hook: opts.resizeHook }); out.ok++; }
    else { out.failed++; out.missing.push(g.rateLv); }
  }
  return out;
}

// 读成 data URI，给报告内联用。
export function loadGradeIcons(opts = {}) {
  const root = opts.root || path.resolve(import.meta.dirname, '..');
  const dir = opts.dir || path.join(root, 'data', 'grades');
  const maxBytes = opts.maxBytes || 96 * 1024;
  const byGrade = new Map();
  const missing = [];
  for (const lv of GRADE_ORDER) {
    const f = path.join(dir, lv + '.png');
    try {
      const st = fs.statSync(f);
      if (!st.size || st.size > maxBytes) { missing.push(lv); continue; }
      const b64 = fs.readFileSync(f).toString('base64');
      byGrade.set(lv, { uri: 'data:image/png;base64,' + b64, bytes: st.size });
    } catch { missing.push(lv); }
  }
  return { byGrade, missing, totalBytes: [...byGrade.values()].reduce((s, x) => s + x.bytes, 0) };
}

// 报告用：按「EXC → E」顺序出 9 行，含占比。
export function gradeRows(profile) {
  const counts = new Map();
  for (const g of (profile && profile.grades) || []) counts.set(Number(g.grade), Number(g.count) || 0);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return GRADE_ORDER.map((lv) => {
    const count = counts.get(lv) ?? 0;
    return {
      grade: lv, name: GRADE_NAME[lv], count,
      share: total ? Math.round((count / total) * 1000) / 10 : 0,
    };
  }).map((r) => Object.assign(r, { total }));
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const root = path.resolve(import.meta.dirname, '..');
  const mode = process.argv[2] || 'sync';
  if (mode === 'sync') {
    syncGradeIcons({ root, force: process.argv.includes('--force') }).then((r) => {
      console.log('评级图标：下载 ' + r.ok + ' / 跳过 ' + r.skipped + ' / 失败 ' + r.failed);
    });
  } else {
    const icons = loadGradeIcons({ root });
    const { loadPlayerProfile } = await import('./player-profile.mjs');
    const p = loadPlayerProfile(root);
    for (const r of gradeRows(p)) {
      console.log(`  ${r.name.padEnd(4)} ${String(r.count).padStart(4)}  ${r.share}%  ${icons.byGrade.has(r.grade) ? '有图标' : '无图标'}`);
    }
    console.log('图标合计 ' + icons.totalBytes + ' B，缺 ' + (icons.missing.join(',') || '无'));
  }
}
