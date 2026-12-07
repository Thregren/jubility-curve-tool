// 音游街 / 音乐魔方 曲绘（封面大图）下载器
//
// 封面地址从哪来：抓取时每条 `play_record_detail` 的响应里都有 `musicDetail.pic`，
// fetch.mjs 已经把它写进 data/records.json 的 `pic` 字段。这个脚本只做两件事：
//   1. 按 sid 去重、整理成清单（曲名/作者/世代/封面地址）
//   2. 把图下到 covers/ 下（music-st.wahlap.net 是公开的，不需要 token）
//
// 用法：
//   node covers.mjs                    下载快照里出现过的所有曲目的封面
//   node covers.mjs --only 音乐魔方     只下某个世代（gen）的，按 data/songs-meta.json 分类
//   node covers.mjs --list             只打印清单，不下载
//   node covers.mjs --out <目录>       换个输出目录
//   node covers.mjs --force            已存在也重下
//   node covers.mjs --harvest 180      边浏览边收集：临时接管系统代理，你在微信里翻一遍
//                                      音乐魔方的曲目列表，把没玩过的曲子的封面地址也收下来
//
// 注意：只能覆盖「你玩过」的曲子（快照里没有的曲目就没有 pic）。
// 想凑齐整个音乐魔方曲库，需要在微信里翻一遍曲目列表让小程序把列表拉下来（见 README）。
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 11)) {
  console.error('需要 Node.js 20.11 或更新版本（现在跑的是 ' + process.versions.node + '）。');
  process.exit(1);
}

const HERE = import.meta.dirname;
const RECORDS = path.join(HERE, 'data', 'records.json');
const SONGS_META = path.join(HERE, 'data', 'songs-meta.json');

function parseArgs(argv) {
  const o = { out: path.join(HERE, 'covers'), only: '', list: false, force: false, concurrency: 3, harvest: 0, gen: '', dumpRaw: false, index: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => {
      if (inline !== null) return inline;
      const v = argv[++i];
      if (v === undefined) throw new Error(key + ' 需要跟一个值');
      return v;
    };
    switch (key) {
      case '--out': o.out = path.resolve(val()); break;
      case '--only': o.only = val(); break;
      case '--list': o.list = true; break;
      case '--force': o.force = true; break;
      case '--concurrency': o.concurrency = Math.max(1, Math.min(8, Number(val()) || 3)); break;
      case '--harvest': o.harvest = Number(val()) || 180; break;
      case '--gen': o.gen = val(); break;
      case '--dump-raw': o.dumpRaw = true; break;
      case '--index': o.index = true; break;
      case '--help': case '-h': o.help = true; break;
      default:
        if (a.startsWith('--')) throw new Error('不认识的参数：' + a + '（--help 看用法）');
    }
  }
  return o;
}

function printHelp() {
  console.log([
    '用法：node covers.mjs [选项]',
    '',
    '  --only <世代>       只处理这个世代（按 data/songs-meta.json 的 gen，如 音乐魔方 / Ave. / festo）',
    '  --list              只打印清单，不下载',
    '  --out <目录>        输出目录（默认 ./covers）',
    '  --force             已存在也重新下载',
    '  --concurrency <n>   并发数（默认 3）',
    '  --harvest <秒>      边浏览边收集：临时接管系统代理，让你在微信里翻曲目列表，',
    '                      把快照里没有的曲子的封面地址也收下来（默认 180 秒）',
    '  --gen <版本名>      给这一次收集到的曲子打版本标签（音乐魔方/festo/Qubell/…），',
    '                      落进 covers/pics.json 的 gen 字段，并按版本分目录',
    '  --dump-raw          把拦截到的 JSON 原文存到 covers/raw/（分析接口用）',
    '  --index             只重建 Markdown 索引 covers/INDEX.md（下载完会自动跑一次）',
    '',
    '封面地址来自 data/records.json 的 pic 字段（抓取时从 play_record_detail 拿到）；',
    '想补齐没玩过的曲子，先按 README 的「补曲绘」那一节操作。',
  ].join('\n'));
}

// 文件名里不能出现的字符换掉，顺便压掉超长曲名
function safeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

const PIC_CACHE = path.join(HERE, 'covers', 'pics.json');
let harvestStop = false;   // 收到 SIGINT/SIGTERM 时置位，让收集循环优雅收尾

function loadPicCache() {
  try { return JSON.parse(fs.readFileSync(PIC_CACHE, 'utf8')); } catch { return {}; }
}

function savePicCache(map) {
  try {
    fs.mkdirSync(path.dirname(PIC_CACHE), { recursive: true });
    fs.writeFileSync(PIC_CACHE, JSON.stringify(map, null, 1));
  } catch {}
}

function loadMeta() {
  try {
    return JSON.parse(fs.readFileSync(SONGS_META, 'utf8'));
  } catch {
    return {};
  }
}

// 边浏览边收集：接管系统代理 + 起 MITM，把小程序响应里所有「songId + pic」抠出来
async function harvest(seconds, harvestOpts = {}) {
  const { createSysProxy } = await import('./lib/sysproxy.mjs');
  const { MitmProxy } = await import('./lib/proxy.mjs');
  const found = new Map();
  const tagGen = harvestOpts.gen || '';
  const rawDir = path.join(HERE, 'covers', 'raw');
  const dumpRaw = () => harvestOpts.dumpRaw === true;
  const dumpCount = { n: 0 };
  const dump = (text) => {
    if (!dumpRaw() || dumpCount.n > 800) return;
    const interesting = text.includes('res_out/song/') || text.includes('musicDetail') || text.includes('radarData') || text.length > 120;
    if (!interesting) return;
    try {
      fs.mkdirSync(rawDir, { recursive: true });
      const name = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
      const f = path.join(rawDir, name + '.json');
      if (!fs.existsSync(f)) { fs.writeFileSync(f, text); dumpCount.n++; }
    } catch {}
  };
  const scan = (text) => {
    let obj = null;
    try { obj = JSON.parse(text); } catch { return; }
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      const sid = node.songId ?? node.musicId ?? node.sid;
      const pic = node.pic ?? node.jacket ?? node.cover;
      if (sid && typeof pic === 'string' && /res_out\/song\//.test(pic)) {
        const prev = found.get(String(sid));
        found.set(String(sid), {
          sid: String(sid), pic, gen: tagGen || (prev && prev.gen) || '',
          name: node.name || node.title || (prev && prev.name) || '', artist: node.artist || (prev && prev.artist) || '',
        });
      }
      for (const v of Object.values(node)) walk(v);
    };
    walk(obj);
  };

  const proxy = createSysProxy({
    mode: 'pac', mitmPort: 8899, pacPort: 45931, upstream: null,
    backupFile: path.join(HERE, 'data', '.sysproxy-backup.json'),
  });
  const mitm = new MitmProxy({ port: 8899, certDir: path.join(HERE, 'certs'), upstream: null });
  mitm.on('body', (e) => {
    if (!e.text) return;
    if (e.text.includes('res_out/song/')) scan(e.text);
    dump(e.text);
  });
  // 想把全曲库补齐时，需要 token 自己去批量查 music_detail；调试模式下打到日志里
  mitm.on('token', (t) => { if (process.env.YYJ_DEBUG && t) console.log('TOKEN ' + t); });
  mitm.on('connect', (h) => { if (h.includes('wahlap')) console.log('  连接 ' + h); });

  let applied = false;
  const stop = async () => {
    try { mitm.stop(); } catch {}
    if (applied) { try { proxy.release(); console.log('  已还原系统代理'); } catch (e) { console.error('  !! ' + e.message); } }
  };
  // 边收边落盘：万一中途被强杀，已经收的地址不丢
  const flush = () => {
    if (!found.size) return;
    const cache = loadPicCache();
    for (const f of found.values()) {
        cache[f.sid] = { pic: f.pic, name: f.name, artist: f.artist, gen: f.gen || (cache[f.sid] && cache[f.sid].gen) || '' };
      }
    savePicCache(cache);
  };
  const onSignal = () => { harvestStop = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let lastFlush = 0;
  let lastReport = 0;
  try {
    await proxy.capture();
    applied = true;
    await mitm.start();
    console.log('>>> 现在请在微信里把' + (tagGen ? '「' + tagGen + '」版本的' : '') + '曲目列表从头滚到底（最多 ' +
      seconds + ' 秒；Ctrl-C 可提前收尾）<<<');
    const t0 = Date.now();
    while (!harvestStop && Date.now() - t0 < seconds * 1000) {
      await sleep(500);
      const now = Date.now();
      if (now - lastFlush > 10000) { lastFlush = now; flush(); }
      if (now - lastReport > 10000) {
        lastReport = now;
        const m99 = [...found.keys()].filter((s) => /^99/.test(s)).length;
        console.log('  已收集 ' + found.size + ' 首（99 段 ' + m99 + ' 首）· 还可收集 ' +
          Math.max(0, Math.round((seconds * 1000 - (now - t0)) / 1000)) + ' 秒');
      }
    }
    if (harvestStop) console.log('  收到停止信号，提前收尾');
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    flush();
    await stop();
  }
  console.log('  收集到 ' + found.size + ' 首曲目的封面地址');
  return found;
}

function collect() {
  if (!fs.existsSync(RECORDS)) {
    console.error('找不到快照：' + RECORDS + '（先跑 fetch.mjs）');
    process.exit(1);
  }
  const recs = JSON.parse(fs.readFileSync(RECORDS, 'utf8'));
  const meta = loadMeta();
  const bySid = new Map();
  let noPic = 0;
  for (const r of recs) {
    const sid = String(r.sid);
    if (!sid) continue;
    if (!bySid.has(sid)) bySid.set(sid, { sid, names: new Set(), artists: new Set(), pic: '', diffs: new Set() });
    const e = bySid.get(sid);
    if (r.name || r.title) e.names.add(r.title || r.name);
    if (r.artist) e.artists.add(r.artist);
    if (r.pic && !e.pic) e.pic = r.pic;
    if (r.d != null) e.diffs.add(Number(r.d));
  }
  const out = [];
  for (const e of bySid.values()) {
    const m = meta[e.sid] || {};
    if (!e.pic) noPic++;
    out.push({
      sid: e.sid,
      title: m.title || [...e.names][0] || e.sid,
      artist: [...e.artists][0] || '',
      gen: m.gen || '',
      unlock: m.unlock || '',
      diffs: [...e.diffs].sort(),
      pic: e.pic,
    });
  }
  // harvest 收来的地址缓存：sid -> {pic,name,artist}
  const cache = loadPicCache();
  for (const e of out) {
    const c = cache[e.sid];
    if (!c) continue;
    if (!e.pic && c.pic) e.pic = c.pic;
    if (c.gen) e.gen = c.gen;   // harvest 打的 tab 标签优先（这才是用户看到的版本名）
  }
  // 只存在于缓存里的曲子（没玩过、靠 --harvest 收来的）也得进清单，否则下载阶段会漏
  const seen = new Set(out.map((e) => e.sid));
  for (const [sid, c] of Object.entries(cache)) {
    if (seen.has(sid)) continue;
    const m = meta[sid] || {};
    out.push({
      sid, title: m.title || c.name || sid, artist: c.artist || '',
      gen: c.gen || m.gen || '', unlock: m.unlock || '', diffs: [], pic: c.pic || '',
    });
  }
  out.sort((a, b) => a.sid.localeCompare(b.sid));
  return { out, noPic };
}

function fetchImage(url, dest, tries = 3) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const req = https.get(url, { timeout: 30000 }, (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          return left > 1 ? setTimeout(() => attempt(left - 1), 500) : reject(new Error('HTTP ' + res.statusCode));
        }
        const tmp = dest + '.part';
        const ws = fs.createWriteStream(tmp);
        res.pipe(ws);
        ws.on('finish', () => {
          ws.close(() => {
            try {
              fs.renameSync(tmp, dest);
              resolve(fs.statSync(dest).size);
            } catch (e) { reject(e); }
          });
        });
        ws.on('error', reject);
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
      req.on('error', (e) => {
        if (left > 1) setTimeout(() => attempt(left - 1), 500);
        else reject(e);
      });
    };
    attempt(tries);
  });
}

// 读 PNG 的 IHDR 直接拿宽高，省得为 400 多张图反复起 sips
function pngSize(file) {
  try {
    const b = fs.readFileSync(file).subarray(0, 24);
    if (b.length >= 24 && b.toString('latin1', 1, 4) === 'PNG') return b.readUInt32BE(16) + '×' + b.readUInt32BE(20);
  } catch {}
  return '';
}

// 版本在列表里的顺序（和小程序 tab 一致）：有 tabSeq 就按它，没有就按这份兜底顺序
const GEN_ORDER = ['音乐魔方', 'jubeat初版', 'ripples', 'knit', 'copious', 'saucer', 'saucer fulfill', 'prop', 'Qubell', 'clan', 'festo', 'Ave.'];

function mdCell(s) {
  return String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

// 清单条目 → 磁盘上的文件名（没有对应文件就返回空）
function fileOf(x, outDir = path.join(HERE, 'covers')) {
  const ext = x.pic ? (path.extname(new URL(x.pic).pathname) || '.png').toLowerCase() : '.png';
  const base = x.title ? x.title + ' [' + x.sid + ']' : x.sid;
  const name = safeName(base) + ext;
  return fs.existsSync(path.join(outDir, name)) ? name : '';
}

function writeIndexMd(list, outDir) {
  const cache = loadPicCache();
  const seqOf = (g) => (cache && Object.values(cache).find((v) => v && v.gen === g && v.tabSeq) || {}).tabSeq || 0;
  const byGen = new Map();
  for (const x of list) {
    const key = x.gen || '未标版本';
    if (!byGen.has(key)) byGen.set(key, []);
    byGen.get(key).push(x);
  }
  const gens = [...byGen.keys()].sort((a, b) => {
    const sa = seqOf(a), sb = seqOf(b);
    if (sa && sb && sa !== sb) return sa - sb;
    const ia = GEN_ORDER.indexOf(a), ib = GEN_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });

  const links = (file, gen) => {
    const enc = (t) => encodeURIComponent(t).replace(/\(/g, '%28').replace(/\)/g, '%29');
    return (gen ? enc(gen) + '/' : '') + enc(file);
  };

  const lines = [];
  lines.push('# 音游街 jubeat 封面索引');
  lines.push('');
  lines.push('按版本（小程序的曲目列表 tab）分组，每首列出 **songId / 曲名 / 作者 / 原图尺寸 / 文件**。');
  lines.push('');
  lines.push('由 `node covers.mjs --index` 生成（每次下载后会自动重建）。');
  lines.push('');
  const total = list.length;
  const withFile = list.filter((x) => x.file).length;
  lines.push('- 曲目总数：**' + total + '**（其中已有封面文件 ' + withFile + '）');
  lines.push('- 版本数：**' + gens.length + '**');
  lines.push('- 总览图：[covers-all.png](../out/covers-all.png)');
  lines.push('');
  lines.push('## 目录');
  lines.push('');
  lines.push('| 版本 | 首数 | 目录 |');
  lines.push('| --- | ---: | --- |');
  for (const g of gens) {
    const n = byGen.get(g).length;
    const genc = encodeURIComponent(g).replace(/\(/g, '%28').replace(/\)/g, '%29');
    lines.push('| ' + mdCell(g) + ' | ' + n + ' | [' + mdCell(g).replace(/\[/g, '\\[').replace(/\]/g, '\\]') + '/](' + genc + '/) |');
  }
  lines.push('| **合计** | **' + total + '** | |');
  lines.push('');

  for (const g of gens) {
    const rows = byGen.get(g).slice().sort((a, b) => String(a.sid).localeCompare(String(b.sid)));
    lines.push('## ' + g + '（' + rows.length + ' 首）');
    lines.push('');
    lines.push('| # | songId | 曲名 | 作者 | 尺寸 | 文件 |');
    lines.push('| ---: | --- | --- | --- | --- | --- |');
    rows.forEach((x, i) => {
      const f = x.file;
      const abs = f ? path.join(outDir, f) : '';
      const dim = f ? pngSize(abs) : '';
      const name = mdCell(x.title || '').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      const nameCell = f ? '[' + name + '](' + links(f, g) + ')' : name;
      lines.push('| ' + (i + 1) + ' | ' + mdCell(x.sid) + ' | ' + nameCell + ' | ' + mdCell(x.artist || '') +
        ' | ' + (dim || '—') + ' | ' + (f ? '`' + mdCell(f) + '`' : '—') + ' |');
    });
    lines.push('');
  }
  const file = path.join(outDir, 'INDEX.md');
  fs.writeFileSync(file, lines.join('\n'));
  return { file, total, gens: gens.length };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }

  const { out: collected, noPic } = collect();
  let all = collected;
  if (!all.length) { console.error('快照是空的'); process.exit(1); }

  if (opts.harvest) {
    const found = await harvest(opts.harvest, { gen: opts.gen, dumpRaw: opts.dumpRaw });
    if (found.size) {
      const cache = loadPicCache();
      for (const f of found.values()) {
        cache[f.sid] = { pic: f.pic, name: f.name, artist: f.artist, gen: f.gen || (cache[f.sid] && cache[f.sid].gen) || '' };
      }
      savePicCache(cache);
      const bySid = new Map(all.map((s) => [s.sid, s]));
      const meta = loadMeta();
      for (const f of found.values()) {
        const hit = bySid.get(f.sid);
        if (hit) { if (!hit.pic) hit.pic = f.pic; continue; }
        const m = meta[f.sid] || {};
        bySid.set(f.sid, {
          sid: f.sid, title: m.title || f.name || f.sid, artist: f.artist || '',
          gen: m.gen || f.gen || '', unlock: m.unlock || '', diffs: [], pic: f.pic,
        });
      }
      all = [...bySid.values()].sort((a, b) => a.sid.localeCompare(b.sid));
      const still = all.filter((x) => !x.pic).length;
      console.log('  合并后共 ' + all.length + ' 首，仍缺封面地址的 ' + still + ' 首');
    }
  }

  const picked = opts.only ? all.filter((s) => s.gen === opts.only || s.unlock.includes(opts.only)) : all;
  if (!picked.length) {
    console.error('没有匹配「' + opts.only + '」的曲目。可用世代：' +
      JSON.stringify([...new Set(all.map((s) => s.gen).filter(Boolean))].sort()));
    process.exit(1);
  }
  const downloadable = picked.filter((s) => s.pic);
  console.log('曲目 ' + picked.length + ' 首（其中 ' + downloadable.length + ' 首有封面地址）' +
    (noPic ? '；快照里有 ' + noPic + ' 首没记录到封面地址（老快照？重跑 fetch.mjs 即可）' : ''));

  if (opts.index && !opts.list) {
    const r = writeIndexMd(all.map((x) => Object.assign({}, x, { file: fileOf(x) })), opts.out);
    console.log('索引：' + r.file + '（' + r.total + ' 首 / ' + r.gens + ' 个版本）');
    return;
  }
  if (opts.list) {
    for (const s of picked) {
      console.log('  ' + s.sid.padEnd(10) + (s.gen || '-').padEnd(8) + (s.pic ? '✓ ' : '✗ ') + s.title + (s.artist ? ' / ' + s.artist : ''));
    }
    return;
  }

  fs.mkdirSync(opts.out, { recursive: true });
  const manifest = [];
  let done = 0, skipped = 0, failed = 0, bytes = 0;
  const queue = downloadable.slice();
  const worker = async () => {
    while (queue.length) {
      const s = queue.shift();
      const ext = (path.extname(new URL(s.pic).pathname) || '.png').toLowerCase();
      const base = s.title ? s.title + ' [' + s.sid + ']' : s.sid;
      const file = path.join(opts.out, safeName(base) + ext);
      let size = 0;
      try {
        if (!opts.force && fs.existsSync(file) && fs.statSync(file).size > 1024) {
          size = fs.statSync(file).size;
          skipped++;
        } else {
          size = await fetchImage(s.pic, file);
          done++;
          bytes += size;
        }
        manifest.push(Object.assign({}, s, { file: path.basename(file), bytes: size }));
      } catch (e) {
        failed++;
        console.warn('  !! ' + s.title + '（' + s.sid + '）下载失败：' + e.message);
      }
      if ((done + skipped) % 50 === 0) console.log('  进度 ' + (done + skipped) + '/' + downloadable.length);
      await sleep(80);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  // 清单也带上没下载的（没封面地址的）曲目，方便以后补齐
  const missing = picked.filter((s) => !s.pic).map((s) => ({ sid: s.sid, title: s.title, artist: s.artist, gen: s.gen, pic: '' }));
  fs.writeFileSync(path.join(opts.out, 'manifest.json'), JSON.stringify(manifest.concat(missing), null, 1));

  console.log('');
  console.log('新下载 ' + done + ' 张，跳过已存在 ' + skipped + ' 张，失败 ' + failed + ' 张' +
    (bytes ? '，共 ' + (bytes / 1048576).toFixed(1) + ' MB' : ''));
  console.log('输出目录：' + opts.out);
  console.log('清单：' + path.join(opts.out, 'manifest.json'));
  const idx = writeIndexMd(manifest.concat(missing).map((x) => Object.assign({}, x, { file: x.file || fileOf(x) })), opts.out);
  console.log('索引：' + idx.file + '（' + idx.total + ' 首 / ' + idx.gens + ' 个版本）');
  // 按版本分目录（硬链接，不额外占空间）
  const byGen = new Map();
  for (const x of manifest) {
    if (!x.file) continue;
    const key = x.gen || '_未标版本';
    if (!byGen.has(key)) byGen.set(key, []);
    byGen.get(key).push(x);
  }
  for (const [gen, list] of byGen) {
    const dir = path.join(opts.out, safeName(gen));
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const x of list) {
        const src = path.join(opts.out, x.file);
        const dst = path.join(dir, x.file);
        if (!fs.existsSync(dst)) fs.linkSync(src, dst);
      }
      console.log('  ' + gen + ' → ' + dir + '（' + list.length + ' 首）');
    } catch (e) {
      console.warn('  !! 分目录 ' + gen + ' 失败：' + e.message);
    }
  }
  if (failed) process.exitCode = 2;
}

main().catch((e) => { console.error('失败：', e.message); process.exit(1); });
