// 从本地曲库（jubeat.db）导出曲名/世代的辅助脚本
// 只在你换了一批记录、想顺手刷新 data/songs-meta.json 时才需要跑；抓取本身不依赖它。
//
// 用法：node meta.mjs [--db <jubeat.db 路径>]
//       JUBEAT_DB=/path/to/jubeat.db node meta.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = import.meta.dirname;
const OUT = path.join(HERE, 'data', 'songs-meta.json');

// 曲库路径：命令行 > 环境变量 > 平台默认位置（Windows 沿用原版写死的 F 盘，macOS 放在家目录）
const di = process.argv.indexOf('--db');
const candidates = [
  di >= 0 ? process.argv[di + 1] : '',
  process.env.JUBEAT_DB || '',
  process.platform === 'win32' ? 'F:/Beyond_JUBEAT/data/jubeat.db' : '',
  path.join(os.homedir(), 'Beyond_JUBEAT', 'data', 'jubeat.db'),
  path.join(HERE, 'jubeat.db'),
].filter(Boolean);
const DB = candidates.find((p) => fs.existsSync(p)) || candidates[0];

if (!fs.existsSync(DB)) {
  console.log('没找到曲库 %s，跳过（沿用现有 songs-meta.json）', DB);
  console.log('想更新就指明路径：node meta.mjs --db /path/to/jubeat.db');
  process.exit(0);
}

const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(DB, { readOnly: true });
const ids = fs.readFileSync(path.join(HERE, 'data', 'ids.txt'), 'utf8').trim().split(/\r?\n/).filter(Boolean);
const q = db.prepare('select song_id,title,gen_name,unlock_note from songs where song_id = ?');
const out = {};
for (const id of ids) {
  const r = q.get(id);
  if (r) out[String(r.song_id)] = { title: r.title || '', gen: r.gen_name || '', unlock: r.unlock_note || '' };
}
fs.writeFileSync(OUT, JSON.stringify(out));
console.log('元数据 %d / %d 首', Object.keys(out).length, ids.length);
