// 六维雷达数据导出器
//
// 数据来源：`play_record_detail` → `musicDetail.radarData`
//   { notes(物量), peak(尖峰), slide(钢琴), handTrip(出张), hold(长押), chord(同时押) }
// 量纲 0–100。fetch.mjs 抓详情时会顺手存进 data/records.json 的 `radar` 字段。
//
// 用法：
//   node radar.mjs            出 radar/radar.json + radar.csv + INDEX.md + 每张谱面的 SVG
//   node radar.mjs --no-svg   只出数据，不画图
//   node radar.mjs --csv      额外单独打一份 csv 到标准输出
//
// 注意：只有「你打过」的谱面才有详情可查，没打过的曲子这里没有数值（不是抓漏了，
// 接口就是按游玩记录查的）。覆盖率会在结尾打印。
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 11)) {
  console.error('需要 Node.js 20.11 或更新版本（现在跑的是 ' + process.versions.node + '）。');
  process.exit(1);
}

const HERE = import.meta.dirname;
const RECORDS = path.join(HERE, 'data', 'records.json');
const SONGS = path.join(HERE, 'data', 'songs-meta.json');
const PIC_CACHE = path.join(HERE, 'covers', 'pics.json');
const OUT = path.join(HERE, 'radar');

// 六轴：顺序与游戏里一致（12 点方向开始顺时针）
const AXES = [
  { key: 'notes', cn: '物量', en: 'NOTES' },
  { key: 'peak', cn: '尖峰', en: 'PEAK' },
  { key: 'slide', cn: '钢琴', en: 'SLIDE' },
  { key: 'handTrip', cn: '出张', en: 'HAND-TRIP' },
  { key: 'hold', cn: '长押', en: 'HOLD' },
  { key: 'chord', cn: '同时押', en: 'CHORD' },
];

const DIFF_NAME = { 1: 'BASIC', 2: 'ADVANCED', 3: 'EXTREME' };

function parseArgs(argv) {
  const o = { svg: true, csvStdout: false, token: '', fetch: false, workers: 3 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-svg') o.svg = false;
    else if (a === '--csv') o.csvStdout = true;
    else if (a === '--fetch') o.fetch = true;
    else if (a === '--token') o.token = argv[++i] || '';
    else if (a.startsWith('--token=')) o.token = a.slice(8);
    else if (a === '--workers') o.workers = Math.max(1, Math.min(6, Number(argv[++i]) || 3));
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：node radar.mjs [选项]',
        '',
        '  --fetch            直接查接口（music_detail）把全曲库六维拉下来，需要 --token',
        '  --token <t>        access_token（小程序里重开一次、用 MITM 截一个即可）',
        '  --workers <n>      并发（默认 3）',
        '  --no-svg           只出数据不画图',
        '  --csv              顺便把 CSV 打到标准输出',
        '',
        '不带 --fetch 时只从 data/records.json 里已有的 radar 字段导（只有打过的谱面）。',
      ].join('\n'));
      process.exit(0);
    } else if (a.startsWith('--')) {
      console.error('不认识的参数：' + a);
      process.exit(1);
    }
  }
  return o;
}

function loadMeta() {
  const out = {};
  for (const f of [SONGS, PIC_CACHE]) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const [sid, v] of Object.entries(j)) {
        out[sid] = Object.assign({}, out[sid], { title: v.title || (out[sid] || {}).title, gen: v.gen || (out[sid] || {}).gen, unlock: v.unlock || (out[sid] || {}).unlock });
      }
    } catch {}
  }
  return out;
}

function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// 同一张谱面（sid + diff）只保留一份；radar 取第一条非空
function collect() {
  if (!fs.existsSync(RECORDS)) {
    console.error('找不到快照：' + RECORDS + '（先跑 fetch.mjs 抓数据）');
    process.exit(1);
  }
  const recs = JSON.parse(fs.readFileSync(RECORDS, 'utf8'));
  const meta = loadMeta();
  const charts = new Map();
  for (const r of recs) {
    if (!r.radar) continue;
    const key = r.sid + '_' + r.d;
    if (charts.has(key)) continue;
    const m = meta[String(r.sid)] || {};
    charts.set(key, {
      sid: String(r.sid),
      diff: Number(r.d),
      diffName: DIFF_NAME[Number(r.d)] || String(r.d),
      lv: r.lv,
      title: m.title || r.title || r.name || String(r.sid),
      artist: r.artist || '',
      gen: m.gen || '',
      noteCount: r.notes != null ? r.notes : null,
      length: r.len != null ? r.len : null,
      radar: {
        notes: Number(r.radar.notes) || 0,
        peak: Number(r.radar.peak) || 0,
        slide: Number(r.radar.slide) || 0,
        handTrip: Number(r.radar.handTrip) || 0,
        hold: Number(r.radar.hold) || 0,
        chord: Number(r.radar.chord) || 0,
      },
    });
  }
  return { charts: [...charts.values()], totalRecords: recs.length, totalSongs: new Set(recs.map((r) => String(r.sid))).size };
}

// ---------- 直接查接口 ----------
const HOST = 'wamusic.wahlap.net';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf2541f38) XWEB/25799';
const REF = 'https://servicewechat.com/wx133c9dfee00bbfec/60/page-frame.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(token) {
  let nonce = Math.floor(Math.random() * 900000) + 100000;
  const sign = () => {
    const ts = Math.floor(Date.now() / 1000);
    return JSON.stringify({ timestamp: ts, nonce, sign: crypto.createHash('sha256').update(token + ts + nonce).digest('hex') });
  };
  return (body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      host: HOST, path: '/api/info/mp', method: 'POST', timeout: 25000,
      headers: {
        atk: sign(), 'User-Agent': UA, xweb_xhr: '1', 'Content-Type': 'application/json',
        Referer: REF, 'Accept-Encoding': 'gzip', 'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        let b = Buffer.concat(ch);
        if (res.headers['content-encoding'] === 'gzip') b = zlib.gunzipSync(b);
        try { resolve(JSON.parse(b.toString('utf8'))); } catch { resolve(null); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.end(payload);
  });
}

// 用 music_detail + songId/diff 把整个曲库的六维抓下来（没打过的曲子也返回 radarData）
async function fetchAll(token, opts) {
  const catalog = (() => { try { return JSON.parse(fs.readFileSync(PIC_CACHE, 'utf8')); } catch { return {}; } })();
  const sids = Object.keys(catalog).sort();
  if (!sids.length) { console.error('covers/pics.json 里没有曲库，先跑 covers.mjs --harvest'); process.exit(1); }
  const call = makeClient(token);
  const charts = new Map();
  // 已抓过的直接跳过（重跑只补缺口）
  try {
    for (const c of JSON.parse(fs.readFileSync(path.join(OUT, 'radar.json'), 'utf8'))) {
      charts.set(c.sid + '_' + c.diff, c);
    }
    if (charts.size) console.log('  已有 ' + charts.size + ' 张，本次只补缺口');
  } catch {}
  const have = new Set(charts.keys());
  let idx = 0, songs = 0, failed = 0, expired = 0;

  const one = async (sid, diff) => {
    for (let t = 0; t < 3; t++) {
      let j;
      try { j = await call({ action: 'music_detail', roleid: ROLEID, songId: Number(sid), diff, isHard: 0, project: 'jubeat_release' }); }
      catch { await sleep(300); continue; }
      if (!j) { await sleep(300); continue; }
      if (j.ok === false) {
        const msg = String(j.message || '');
        if (/token/i.test(msg)) { expired++; return 'expired'; }
        await sleep(400);
        continue;
      }
      const md = j.data;
      if (md && md.radarData) return md;
      await sleep(250);
    }
    return null;
  };

  const worker = async () => {
    while (idx < sids.length) {
      const sid = sids[idx++];
      let any = false;
      for (const diff of [1, 2, 3]) {
        if (have.has(sid + '_' + diff)) continue;
        const md = await one(sid, diff);
        if (md === 'expired') { idx = sids.length + 1; return; }
        if (md) {
          any = true;
          const m = catalog[sid] || {};
          charts.set(sid + '_' + diff, {
            sid, diff,
            diffName: DIFF_NAME[diff] || String(diff),
            lv: md.lv,
            title: m.title || md.name || sid,
            artist: md.artist || m.artist || '',
            gen: m.gen || '',
            noteCount: md.noteCount != null ? md.noteCount : null,
            length: md.songLength != null ? md.songLength : null,
            radar: {
              notes: Number(md.radarData.notes) || 0,
              peak: Number(md.radarData.peak) || 0,
              slide: Number(md.radarData.slide) || 0,
              handTrip: Number(md.radarData.handTrip) || 0,
              hold: Number(md.radarData.hold) || 0,
              chord: Number(md.radarData.chord) || 0,
            },
          });
        } else failed++;
        await sleep(140);
      }
      if (any) songs++;
      if (++songs % 50 === 0) console.log(`  进度 ${idx}/${sids.length} 首，谱面 ${charts.size} 张，失败 ${failed}`);
    }
  };
  await Promise.all(Array.from({ length: opts.workers }, worker));
  if (expired) console.error('  !! token 过期了，中途断了；重新截一个 token 再跑一次（已抓到的会保留）');
  return { charts: [...charts.values()], failed, expired };
}
// roleid 不再写死：优先级 环境变量 > data/account.json > 抓取时写进 data/fetch-meta.json 的那份
function resolveRoleid() {
  if (process.env.YYJ_ROLEID) return String(process.env.YYJ_ROLEID).trim();
  for (const f of [path.join(HERE, 'data', 'account.json'), path.join(HERE, 'data', 'fetch-meta.json')]) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const v = j.roleid || (j.account && j.account.roleid);
      if (v) return String(v).trim();
    } catch {}
  }
  return '';
}
let ROLEID = resolveRoleid();

// ---------- 单张谱面的雷达 SVG ----------
function radarSvg(chart, opts = {}) {
  const S = opts.size || 420;
  const cx = S / 2;
  const cy = S * 0.575;
  const R = S * 0.265;
  const MAXV = 200;   // 实测各行最大值：slide 200 / peak 188 / handTrip 177，量纲是 0–200
  const RINGS = 4;
  const pt = (i, frac) => {
    const a = -Math.PI / 2 + (i * Math.PI) / 3; // 从 12 点开始顺时针
    return [cx + Math.cos(a) * R * frac, cy + Math.sin(a) * R * frac];
  };
  const poly = (frac) => Array.from({ length: 6 }, (_, i) => pt(i, frac).map((n) => n.toFixed(1)).join(',')).join(' ');
  const parts = [];
  parts.push(`<rect width="${S}" height="${S}" rx="${S * 0.05}" fill="#dff7fb"/>`);
  // 背景装饰方块
  for (let i = 0; i < 6; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 3 + Math.PI / 6;
    const x = cx + Math.cos(a) * R * 1.55;
    const y = cy + Math.sin(a) * R * 1.55;
    parts.push(`<rect x="${(x - 18).toFixed(1)}" y="${(y - 18).toFixed(1)}" width="36" height="36" rx="9" transform="rotate(20 ${x.toFixed(1)} ${y.toFixed(1)})" fill="#cbf1f8" opacity="0.8"/>`);
  }
  for (let r = 1; r <= RINGS; r++) {
    parts.push(`<polygon points="${poly(r / RINGS)}" fill="${r === RINGS ? '#ffffff' : 'none'}" fill-opacity="0.35" stroke="#9fd3de" stroke-width="1.3"/>`);
  }
  for (let i = 0; i < 6; i++) {
    const [x, y] = pt(i, 1);
    parts.push(`<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#9fd3de" stroke-width="1.3"/>`);
  }
  const shape = AXES.map((a, i) => pt(i, Math.max(0, Math.min(MAXV, chart.radar[a.key])) / MAXV));
  parts.push(`<polygon points="${shape.map(([x, y]) => x.toFixed(1) + ',' + y.toFixed(1)).join(' ')}" fill="#3b62f6" fill-opacity="0.2" stroke="#3b62f6" stroke-width="2.6" stroke-linejoin="round"/>`);
  for (const [x, y] of shape) parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.8" fill="#3b62f6"/>`);
  // 轴名：中文在上、英文在下，贴六边形外侧
  for (let i = 0; i < 6; i++) {
    const a = AXES[i];
    const [x, y] = pt(i, 1.235);
    const anchor = i === 0 ? 'middle' : i < 3 ? 'start' : i === 3 ? 'middle' : 'end';
    const f1 = S * 0.044;
    const f2 = S * 0.038;
    let ty = y + f1 * 0.35;
    if (i === 3) ty = y + f1 * 0.1;
    parts.push(`<text x="${x.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" font-size="${f1}" fill="#12455c" font-family="PingFang SC,sans-serif">${a.cn}</text>`);
    parts.push(`<text x="${x.toFixed(1)}" y="${(ty + f2 * 1.15).toFixed(1)}" text-anchor="${anchor}" font-size="${f2}" fill="#2a6b80" opacity="0.9" font-family="PingFang SC,sans-serif">${a.en}</text>`);
  }
  if (opts.title !== false) {
    parts.push(`<text x="${cx}" y="${S * 0.075}" text-anchor="middle" font-size="${S * 0.055}" font-weight="bold" fill="#0d3b4d" font-family="PingFang SC,sans-serif">${esc(chart.title)}</text>`);
    parts.push(`<text x="${cx}" y="${S * 0.125}" text-anchor="middle" font-size="${S * 0.042}" fill="#24647a" font-family="PingFang SC,sans-serif">${chart.diffName} Lv.${chart.lv}${chart.noteCount ? ' · ' + chart.noteCount + ' notes' : ''}</text>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">${parts.join('\n')}</svg>`;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let charts, totalRecords = 0, totalSongs = 0;
  if (opts.fetch) {
    if (!opts.token) { console.error('--fetch 需要 --token <access_token>'); process.exit(1); }
    if (!ROLEID) {
      console.error('缺少 roleid：先跑一次 fetch.mjs（它会把 roleid 记到 data/fetch-meta.json），');
      console.error('或者直接给：YYJ_ROLEID=12345 node radar.mjs --fetch --token <t>');
      process.exit(1);
    }
    const r = await fetchAll(opts.token, opts);
    charts = r.charts;
    totalSongs = Object.keys((() => { try { return JSON.parse(fs.readFileSync(PIC_CACHE, 'utf8')); } catch { return {}; } })()).length;
    console.log('接口抓取完成：' + charts.length + ' 张谱面' + (r.failed ? '，失败 ' + r.failed : ''));
  } else {
    const c = collect();
    charts = c.charts; totalRecords = c.totalRecords; totalSongs = c.totalSongs;
    // 之前 --fetch 抓过的更全，合并进来别丢
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(OUT, 'radar.json'), 'utf8'));
      const seen = new Set(charts.map((x) => x.sid + '_' + x.diff));
      for (const x of prev) if (!seen.has(x.sid + '_' + x.diff)) charts.push(x);
    } catch {}
  }
  if (!charts.length) {
    console.error('快照里没有 radar 数据。用新版 fetch.mjs 重抓一次（它会存 radarData）。');
    process.exit(1);
  }
  const playedSongs = new Set(charts.map((c) => c.sid)).size;
  const catalogSize = (() => {
    try { return Object.keys(JSON.parse(fs.readFileSync(PIC_CACHE, 'utf8'))).length; } catch { return totalSongs; }
  })();

  fs.mkdirSync(OUT, { recursive: true });

  // 1) JSON
  const json = charts.slice().sort((a, b) => a.sid.localeCompare(b.sid) || a.diff - b.diff);
  fs.writeFileSync(path.join(OUT, 'radar.json'), JSON.stringify(json, null, 1));

  // 2) CSV
  const head = ['songId', 'title', 'artist', 'gen', 'diff', 'diffName', 'lv', 'noteCount', 'length',
    ...AXES.map((a) => a.key)];
  const lines = [head.join(',')];
  for (const c of json) {
    lines.push([
      c.sid, '"' + String(c.title).replace(/"/g, '""') + '"', '"' + String(c.artist).replace(/"/g, '""') + '"',
      '"' + String(c.gen) + '"', c.diff, c.diffName, c.lv, c.noteCount == null ? '' : c.noteCount, c.length == null ? '' : c.length,
      ...AXES.map((a) => c.radar[a.key]),
    ].join(','));
  }
  const csv = lines.join('\n') + '\n';
  fs.writeFileSync(path.join(OUT, 'radar.csv'), csv);
  if (opts.csvStdout) process.stdout.write(csv);

  // 3) 每张谱面的 SVG
  if (opts.svg) {
    const dir = path.join(OUT, 'svg');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.svg')) fs.unlinkSync(path.join(dir, f));
    for (const c of json) {
      const name = safeName(`${c.title} [${c.sid}] ${c.diffName}`);
      fs.writeFileSync(path.join(dir, name + '.svg'), radarSvg(c, { size: 420 }));
    }
  }

  // 4) Markdown 索引（按版本分节，便于对照）
  const m = [];
  m.push('# 六维雷达数据（radarData）');
  m.push('');
  m.push('数据来源：`play_record_detail` → `musicDetail.radarData`。');
  m.push('');
  m.push(`- 谱面（曲目×难度）：**${json.length}**`);
  m.push(`- 曲目：**${playedSongs}** / 曲库 ${catalogSize} 首（没打过的拿不到 \`radarData\`，清单见 \`missing.md\`）`);
  m.push(`- 游玩记录：${totalRecords} 条`);
  m.push('- 文件：`radar.json` / `radar.csv` / `svg/<曲名> [songId] <难度>.svg`');
  m.push('');
  m.push('量纲说明：六个数不是 0–100，实测最大到 200（`slide` 最高 200、`peak` 188、`handTrip` 177）；');
  m.push('画雷达时外圈按 **200** 归一，这和游戏里那个偏小的多边形对得上。');
  m.push('');
  m.push('| 轴 | 含义 | 接口字段 |');
  m.push('| --- | --- | --- |');
  for (const a of AXES) m.push(`| ${a.cn} | ${a.en} | \`radarData.${a.key}\` |`);
  m.push('');
  const byGen = new Map();
  for (const c of json) {
    const g = c.gen || '未分类';
    if (!byGen.has(g)) byGen.set(g, []);
    byGen.get(g).push(c);
  }
  for (const [g, list] of [...byGen.entries()].sort((a, b) => b[1].length - a[1].length)) {
    m.push(`## ${g}（${list.length} 张）`);
    m.push('');
    m.push('| songId | 曲名 | 难度 | 定数 | 物量 | 尖峰 | 钢琴 | 出张 | 长押 | 同时押 |');
    m.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of list.sort((a, b) => a.sid.localeCompare(b.sid) || a.diff - b.diff)) {
      m.push(`| ${c.sid} | ${c.title.replace(/\|/g, '\\|')} | ${c.diffName} | ${c.lv} | ${c.radar.notes} | ${c.radar.peak} | ${c.radar.slide} | ${c.radar.handTrip} | ${c.radar.hold} | ${c.radar.chord} |`);
    }
    m.push('');
  }
  fs.writeFileSync(path.join(OUT, 'INDEX.md'), m.join('\n'));

  // 5) 没玩过 = 没有六维的曲子，单独列出来，别让人以为漏抓
  const meta2 = loadMeta();
  const have = new Set(json.map((c) => c.sid));
  const picsCache = (() => { try { return JSON.parse(fs.readFileSync(PIC_CACHE, 'utf8')); } catch { return {}; } })();
  const missing = Object.keys(picsCache).filter((sid) => !have.has(sid)).map((sid) => ({
    sid, title: (meta2[sid] || {}).title || picsCache[sid].name || sid, gen: (meta2[sid] || {}).gen || picsCache[sid].gen || '未分类',
  }));
  if (missing.length) {
    const mm = ['# 没有六维数据的曲子', '',
      '这些曲目**没有打过**，接口按游玩记录查详情，所以拿不到 `radarData`（不是抓漏）。',
      `共 ${missing.length} 首。`, ''];
    const byG = new Map();
    for (const x of missing) { if (!byG.has(x.gen)) byG.set(x.gen, []); byG.get(x.gen).push(x); }
    for (const [g, list] of [...byG.entries()].sort((a, b) => b[1].length - a[1].length)) {
      mm.push(`## ${g}（${list.length} 首）`, '', '| songId | 曲名 |', '| --- | --- |');
      for (const x of list.sort((a, b) => a.sid.localeCompare(b.sid))) mm.push(`| ${x.sid} | ${x.title.replace(/\|/g, '\\|')} |`);
      mm.push('');
    }
    fs.writeFileSync(path.join(OUT, 'missing.md'), mm.join('\n'));
  }

  console.log('谱面 ' + json.length + ' 张 / 曲目 ' + playedSongs + ' 首（快照 ' + totalSongs + ' 首；没打过的 ' + missing.length + ' 首见 missing.md）');
  console.log('输出：' + OUT);
  console.log('  radar.json / radar.csv / INDEX.md' + (opts.svg ? ' / svg/（每张谱面一张）' : ''));
}

main().catch((e) => { console.error('失败：', e.message); process.exit(1); });
