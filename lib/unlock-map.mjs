// 歌曲解禁（跑图路线）进度 —— 小程序里那五张「RAINBOW / CHERRY / KUMQUAT / LIME / BLUEBERRY」卡片。
//
// 数据来源：`music_map` 接口，实测（2026-12-08）：
//   { mapId: 201, list: [
//       {id:205, name:'RAINBOW',   curProg:3,  maxProg:13, color:'#BA5FFF', pic:'https://music-st…/res_out/map/…png'},
//       {id:201, name:'CHERRY',    curProg:11, maxProg:12, color:'#F6609E', …},
//       {id:202, name:'KUMQUAT',   curProg:2,  maxProg:12, color:'#FF8800', …},
//       {id:203, name:'LIME',      curProg:3,  maxProg:12, color:'#71CA22', …},
//       {id:204, name:'BLUEBERRY', curProg:1,  maxProg:12, color:'#499AFF', …} ] }
// 和界面对得上：3/13 = 23.08%、11/12 = 91.67%、2/12 = 16.67%、3/12 = 25.00%、1/12 = 8.33%。
//
// 水果图标是公开 CDN 上的 PNG（不需要 token），下到 data/maps/<id>.png，报告 base64 内联。
import fs from 'node:fs';
import path from 'node:path';
import { shrinkInPlace } from './img-resize.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';
const ROOT = () => path.resolve(import.meta.dirname, '..');
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// 从 data/unlock-map.json 或 data/player.json 的 extras.musicMap 里读
export function readUnlockMap(root = ROOT()) {
  const raw = (() => {
    for (const f of [path.join(root, 'data', 'unlock-map.json'), path.join(root, 'data', 'player.json')]) {
      try {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'));
        const m = j.list ? j : (j.extras && j.extras.musicMap) || (j.data && j.data.list ? j.data : null);
        if (m && Array.isArray(m.list)) return m;
      } catch { /* 下一个 */ }
    }
    return null;
  })();
  if (!raw) return null;
  const routes = raw.list.map((r, i) => {
    const cur = n(r.curProg) ?? n(r.cur) ?? 0;
    const max = n(r.maxProg) ?? n(r.max) ?? 0;
    return {
      id: n(r.id) ?? i, name: String(r.name || '').toUpperCase(),
      cur, max,
      pct: max > 0 ? Math.round((cur / max) * 1000) / 10 : 0,
      left: Math.max(0, max - cur),
      done: max > 0 && cur >= max,
      color: typeof r.color === 'string' ? r.color : '#7a86a1',
      pic: typeof r.pic === 'string' ? r.pic : '',
    };
  }).filter((r) => r.name);
  return { mapId: n(raw.mapId), routes, total: routes.reduce((s, r) => s + r.max, 0), unlocked: routes.reduce((s, r) => s + r.cur, 0) };
}

async function download(url, dest, { retries = 3, fetchImpl = null } = {}) {
  const f = fetchImpl || fetch;
  for (let i = 0; i < retries; i++) {
    try {
      // 超时兜底：CDN 卡住时别让整个抓取流程无限期挂在这里
      const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined;
      const res = await f(url, { headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' }, signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 200) throw new Error('太小 ' + buf.length);
      if (buf.length > 8 * 1024 * 1024) throw new Error('图标过大 ' + buf.length);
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

export async function syncMapIcons(opts = {}) {
  const root = opts.root || ROOT();
  const dir = opts.dir || path.join(root, 'data', 'maps');
  const map = opts.map || readUnlockMap(root);
  const out = { ok: 0, skipped: 0, failed: 0, missing: [] };
  if (!map) return out;
  fs.mkdirSync(dir, { recursive: true });
  for (const r of map.routes) {
    if (!r.pic) { out.failed++; out.missing.push(r.id); continue; }
    const dest = path.join(dir, r.id + '.png');
    try {
      const st = fs.statSync(dest);
      if (st.size > 200 && !opts.force) { out.skipped++; continue; }
    } catch { /* 没下过 */ }
    const got = await download(r.pic, dest, { fetchImpl: opts.fetchImpl });
    if (got.ok) { shrinkInPlace(dest, 160, { skip: opts.noResize, hook: opts.resizeHook }); out.ok++; }
    else { out.failed++; out.missing.push(r.id); }
  }
  return out;
}

export function loadMapIcons(opts = {}) {
  const root = opts.root || ROOT();
  const dir = opts.dir || path.join(root, 'data', 'maps');
  const maxBytes = opts.maxBytes || 128 * 1024;
  const byId = new Map();
  const missing = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/\.png$/i.test(f)) continue;
    const id = Number(f.replace(/\.png$/i, ''));
    const full = path.join(dir, f);
    try {
      const st = fs.statSync(full);
      if (!st.size || st.size > maxBytes) { missing.push(id); continue; }
      byId.set(id, { uri: 'data:image/png;base64,' + fs.readFileSync(full).toString('base64'), bytes: st.size });
    } catch { missing.push(id); }
  }
  return { byId, missing, totalBytes: [...byId.values()].reduce((s, x) => s + x.bytes, 0) };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 一段可直接塞进报告的 HTML（类名配合 lib/report.css 的 .unlock-* 规则）
export function unlockCardHtml(map, icons, opts = {}) {
  if (!map || !map.routes.length) return '';
  const title = opts.title || '歌曲解禁进度';
  const rows = map.routes.map((r) => {
    const icon = Icons(icons, r);
    const pct = r.pct;
    const mark = r.done ? '<span class="unlock-done">已全解</span>' : '';
    const labelStyle = pct >= 45 ? 'color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.35)' : `color:${esc(r.color)}`;
    return `<div class="unlock-route" style="--route:${esc(r.color)}">
  <div class="unlock-head"><b>${esc(r.name)}</b>${mark}</div>
  <div class="unlock-progress"><i style="width:${pct}%"></i><span style="${labelStyle}">${pct.toFixed(2)}%</span></div>
  <div class="unlock-num">当前进度 ${r.cur} / ${r.max}${r.left ? ' · 还差 ' + r.left : ''}</div>
  ${icon}
</div>`;
  }).join('\n');
  return `<section class="card unlock-card" id="unlock-card">
  <h3>${esc(title)}<span class="unlock-total">已解锁 ${map.unlocked} / ${map.total}</span></h3>
  <div class="unlock-grid">${rows}</div>
</section>`;
}

function Icons(icons, route) {
  const hit = icons && icons.byId && icons.byId.get(route.id);
  if (hit) return `<img class="unlock-pic" src="${hit.uri}" width="56" height="56" alt="">`;
  return '<span class="unlock-pic unlock-pic-empty" aria-hidden="true"></span>';
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const root = ROOT();
  const mode = process.argv[2] || 'sync';
  if (mode === 'sync') {
    syncMapIcons({ root, force: process.argv.includes('--force') }).then((r) => {
      console.log('解禁图标：下载 ' + r.ok + ' / 跳过 ' + r.skipped + ' / 失败 ' + r.failed);
    });
  } else {
    const map = readUnlockMap(root);
    const icons = loadMapIcons({ root });
    for (const r of (map ? map.routes : [])) {
      console.log(`  ${r.name.padEnd(10)}${String(r.cur).padStart(3)}/${String(r.max).padEnd(3)} ${String(r.pct).padStart(6)}%  ${r.color}  ${icons.byId.has(r.id) ? '有图标' : '无图标'}`);
    }
    console.log('图标合计 ' + icons.totalBytes + ' B');
  }
}
