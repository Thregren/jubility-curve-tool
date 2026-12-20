// tests/report-payload.test.mjs — lib/report-payload.mjs 的回归测试（契约 §4.1 / §4.2）
//
// 用真快照 data/records.json（1145 条）构造与 report.mjs 完全相同的 model，然后钉住：
//   1) 记录行的 18 个老字段一个都没动错位，[18] 是新追加的 scopeSrc；
//   2) songs[sid] 只会是 {t,g} 或 {t,g,c}，c 是内联 data URI，payload 里不含 '<'；
//   3) 注入了假封面时 coverHtml 的「有图 / 占位图」两种输出都对；
//   4) payload 体积有上限，防止有人把原图塞进 HTML。
//
// BASELINE 是 v1.2 改造前（report.mjs 里还带着 buildPayload 的版本）payload 的哈希：
//   recs  = 每行前 18 个字段
//   songs = songs[sid] 去掉 c 之后的 {t,g}
// 如果快照或口径是有意变更，重新算一遍：
//   node tests/report-payload.test.mjs --print-hashes
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSnapshotModel, loadMeta } from '../lib/model.mjs';
import { GRADE_ORDER, gradeRows, loadGradeIcons } from '../lib/grade-icons.mjs';
import { normalizePlayer } from '../lib/player-profile.mjs';
import {
  COVER_FILL_JS, buildPayload, coverHtml, coverStats, loadCovers, normalizeCoverMap, songCell,
} from '../lib/report-payload.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(path.dirname(ROOT), 'data');

// 基准哈希：recs 的 0-17 / songs 的 t,g。
//   recs = e3452ffd…  是 v1.2 把 [8] 换成「当前口径」（r.scopeNow）之后的值；
//         改造前（游玩当时口径）是 20ea5ce0…，那次变更是有意的口径对齐，不是位错。
//   songs = 8f2e… 从改造前到现在一直没变。
// 历史参考值（2026-12-08 那一轮快照算出来的），**不再作为断言** —— 快照每抓一次就会变。
// 留着是为了将来想对比某次口径变更时有个对照物；需要时用 `node tests/report-payload.test.mjs --print-hashes`。
const BASELINE = {
  recs: 'e3452ffd8a17f771a0128f3450a4c466928737851a3f740d7ba39627d80854fe',
  songs: '8f2e202446a6d52f6ce5ffcff79a99ad3776c98dd22bfcf729045bf32ed7af7b',
};
void BASELINE;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashOfRecs = (recs) => sha(JSON.stringify(recs.map((r) => r.slice(0, 18))));
const hashOfSongs = (songs) => sha(JSON.stringify(Object.fromEntries(
  Object.entries(songs).map(([sid, s]) => [sid, { t: s.t, g: s.g }]),
)));

// 与 report.mjs 的 main() 同一套调用方式
const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'records.json'), 'utf8'));
const fetchMeta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fetch-meta.json'), 'utf8'));
const songMeta = loadMeta(path.dirname(ROOT), { fs, path });
const m = buildSnapshotModel(raw, songMeta);
const rows = m.rows;
const base = buildPayload(m, m.rows, fetchMeta, {});

if (process.argv.includes('--print-hashes')) {
  console.log(JSON.stringify({ recs: hashOfRecs(base.recs), songs: hashOfSongs(base.songs) }, null, 1));
  process.exit(0);
}

test('记录行是 19 元组：0-17 逐位正确，[8]=当前榜池、[18]=当前分类来源', () => {
  assert.equal(base.recs.length, rows.length);
  assert.equal(raw.length, 1145);
  assert.equal(rows.length, 981);
  assert.equal(base.meta.ePlays, 5, '本地快照里正分的 E 级记录 5 条');
  assert.equal(base.meta.zeroPlays, 159, 'score=0 的 159 条单独计为 0 分局，不算 E 级');
  for (const rec of base.recs) assert.equal(rec.length, 19);

  // 语义重算一遍：下标含义写死在测试里，谁挪了位置这里就红
  const expected = m.rows.map((r) => [
    r.t, r.sid, r.d, r.lv, r.rate, r.sc, r.g, r.rating,
    (r.scopeNow ?? r.scope) === 'pick' ? 1 : 0, r.fc ? 1 : 0, r.delay, r.hard ? 1 : 0,
    r.exc ? 1 : 0, r.combo, r.easy ? 1 : 0, r.slow, r.fast,
    {
      jud: r.jud, notes: r.notes, duration: r.len, off: r.offRate, miss: r.missRate,
      comboRate: r.comboRate, nps: r.nps, ex: r.ex, pb: m.dayModel.best.get(r.chart) === r,
    },
  ]);
  assert.deepEqual(base.recs.map((r) => r.slice(0, 18)), expected);

  // 不再对「活的快照」写死哈希（每抓一次数据就会变，那种基准只会变成噪音）。
  // 真正要守的是：payload 的第 0-17 位 == 按语义重算出来的那一份，且两次构建完全确定。
  assert.equal(hashOfRecs(base.recs), hashOfRecs(expected), 'payload 与语义重算不一致（有字段被挪位/串位）');
  const again = buildPayload(buildSnapshotModel(raw, songMeta), null, fetchMeta, {});
  assert.equal(hashOfRecs(again.recs), hashOfRecs(base.recs), '同一份数据两次构建结果不同');

  // 人肉可读的一行：快照第一条
  assert.deepEqual(base.recs[0].slice(0, 8),
    [1770810326, '40000045', 1, 6, 49.38, 788897, 3, 37.4]);

  for (const rec of base.recs) {
    assert.ok(['tag', 'guess', 'default'].includes(rec[18]), '非法 scopeSrc: ' + rec[18]);
  }
  // [8] 必须是当前口径：换代的歌（scope ≠ scopeNow）在明细里也要按现在的池算
  const switched = m.rows.filter((r) => r.scopeNow && r.scope !== r.scopeNow).length;
  assert.ok(switched > 0, '样本里应该有换代换池的谱面');
  assert.deepEqual(
    base.recs.filter((_, i) => m.rows[i].scope !== m.rows[i].scopeNow).slice(0, 3).map((r) => r[8]),
    m.rows.filter((r) => r.scopeNow && r.scope !== r.scopeNow).slice(0, 3)
      .map((r) => (r.scopeNow === 'pick' ? 1 : 0)),
  );
  assert.match(hashOfSongs(base.songs), /^[0-9a-f]{64}$/);
});

test('九档星标从程序资产加载，E 的账号评级数不进入谱面分布', () => {
  const { byGrade } = loadGradeIcons();
  assert.deepEqual([...byGrade.keys()], GRADE_ORDER);
  for (const { uri } of byGrade.values()) {
    assert.match(uri, /^data:image\/png;base64,iVBORw0KGgo/);
  }

  const profile = normalizePlayer({ nickName: 'Player', rating: 10, gradeStat: [
    { grade: 9, count: 1 }, { grade: 2, count: 3 }, { grade: 1, count: 20 },
  ] });
  const rows = gradeRows(normalizePlayer(profile));
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.filter((r) => r.count).map((r) => [r.name, r.total, r.share]), [
    ['EXC', 4, 25], ['D', 4, 75],
  ]);
});

test('songs[sid] 只有 t/g，或 t/g/c；没有封面时不能有 c 这个键', () => {
  const sids = Object.keys(base.songs);
  assert.ok(sids.length > 0);
  assert.match(hashOfSongs(base.songs), /^[0-9a-f]{64}$/);
  for (const sid of sids) {
    const s = base.songs[sid];
    assert.deepEqual(Object.keys(s), ['t', 'g'], sid + ' 的键不是 t,g');
    assert.ok('c' in s === false, sid + ' 在没有缩略图时不该有 c 键');
    assert.equal(typeof s.t, 'string');
  }
  assert.equal(JSON.stringify(base).includes('<'), false, 'payload 里出现了 <，会被内联脚本截断');
});

test('注入封面：c 只挂在有图的曲目上，静态表只写 data-cover-sid（不重复内联）', () => {
  const jpeg = 'data:image/jpeg;base64,/9j/AAAB';
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const covers = new Map([
    ['10000036', { uri: jpeg }],
    ['40000045', { uri: png }],
  ]);
  const p = buildPayload(m, m.rows, fetchMeta, { covers });

  assert.equal(p.songs['10000036'].c, jpeg);
  assert.equal(p.songs['40000045'].c, png);
  assert.deepEqual(Object.keys(p.songs['10000036']), ['t', 'g', 'c']);
  assert.equal('c' in p.songs['50000147'], false);
  // 只有那两首多出字段，其余曲目与基线 payload 逐条一致（不写死哈希，按结构比）
  const withC = Object.entries(p.songs).filter(([, v]) => 'c' in v).map(([sid]) => sid).sort();
  assert.deepEqual(withC, ['10000036', '40000045']);
  for (const [sid, v] of Object.entries(p.songs)) {
    const b = base.songs[sid];
    assert.equal(v.t, b.t, sid + ' 的曲名被改了');
    assert.equal(v.g, b.g, sid + ' 的世代被改了');
  }
  // 记录行完全不受封面影响
  assert.deepEqual(p.recs, base.recs);
  assert.deepEqual(coverStats(p), { withCover: 2, songs: Object.keys(base.songs).length });

  const img = coverHtml('10000036', { covers });
  assert.equal(img, `<img class="cover" data-cover-sid="10000036" width="40" height="40" alt="" loading="lazy" decoding="async">`);
  assert.match(img, /^<img class="cover" /);
  assert.match(img, /loading="lazy"/);
  // 关键：静态表里不许再出现 data URI / src —— 一份封面只留在 songs[sid].c
  assert.equal(/src=/.test(img), false, 'coverHtml 不该写 src');
  assert.equal(/base64/.test(img), false, 'coverHtml 不该内联 base64');
  assert.ok(COVER_FILL_JS.includes('data-cover-sid'), '回填脚本要按 data-cover-sid 找图');
  assert.ok(COVER_FILL_JS.includes('DATA.songs'), '回填脚本从 payload 的 songs 取 c');

  // 没图的曲目 / 未知 sid / 没有 covers 参数 → 同一个纯 CSS 占位图
  const empty = '<span class="cover cover-empty" aria-hidden="true">♪</span>';
  assert.equal(coverHtml('50000147', { covers }), empty);
  assert.equal(coverHtml('00000000', { covers }), empty);
  assert.equal(coverHtml(undefined), empty);
  assert.equal(coverHtml('10000036', { covers: null }), empty);

  // 尺寸可覆盖，但默认 40（契约 §4.2）
  assert.match(coverHtml('10000036', { covers, size: 32 }), /width="32" height="32"/);

  // 曲名格：封面 + 曲名两列
  assert.equal(songCell('10000036', 'bass 2 bass', { covers }),
    `<span class="song-cell"><img class="cover" data-cover-sid="10000036" width="40" height="40" alt="" loading="lazy" decoding="async"><span>bass 2 bass</span></span>`);
  // 曲目 id 是外部数据，进属性要转义
  assert.match(coverHtml('a"b', { covers: new Map([['a"b', { uri: jpeg }]]) }), /data-cover-sid="a&quot;b"/);
});

test('体积上限：无封面 payload < 2.5 MB；真封面单张 ≤ 48 KB、总量 ≤ 4.5 MB', async (t) => {
  // 1145 条记录 + 608 张谱面 + 全部元数据，不许膨胀
  assert.ok(JSON.stringify(base).length < 2_500_000, '无封面 payload 超过 2.5 MB');

  const real = await loadCovers();   // covers/ 没生成时是空 Map
  if (!real.size) {
    t.diagnostic('covers/ 里还没有缩略图，跳过真封面体积检查');
    return;
  }
  const payload = buildPayload(m, m.rows, fetchMeta, { covers: real });
  const stats = coverStats(payload);
  assert.ok(stats.withCover > 0);
  assert.ok(stats.withCover <= stats.songs);
  for (const [sid, s] of Object.entries(payload.songs)) {
    if (!s.c) continue;
    assert.match(s.c, /^data:image\/(jpeg|png|webp|gif);base64,/, sid + ' 的 c 不是图片 data URI');
    assert.ok(s.c.length <= 48 * 1024, sid + ' 的缩略图太大（' + s.c.length + ' 字符），像是塞了原图');
  }
  const size = JSON.stringify(payload).length;
  assert.ok(size < 4_500_000, '有封面 payload 超过 4.5 MB（' + size + '）');
  t.diagnostic('真封面 payload：' + size + ' 字符 / ' + stats.withCover + ' 首');
});

test('loadCovers：--no-covers 不读盘；loadThumbs 形状能被归一', async () => {
  const none = await loadCovers({ noCovers: true });
  assert.ok(none instanceof Map);
  assert.equal(none.size, 0);

  // lib/covers.mjs 的 loadThumbs() 返回 { bySid: Map, missing, totalBytes }
  const fromThumbs = normalizeCoverMap({
    bySid: new Map([['1001', { uri: 'data:image/jpeg;base64,AAAA', bytes: 3, w: 96, h: 96 }]]),
    missing: ['1002'],
    totalBytes: 3,
  });
  assert.deepEqual([...fromThumbs.keys()], ['1001']);
  assert.equal(fromThumbs.get('1001').uri, 'data:image/jpeg;base64,AAAA');

  // 数组 / 普通对象 / 坏值也不许炸
  assert.deepEqual([...normalizeCoverMap([{ sid: '7', uri: 'data:image/png;base64,BBBB' }]).keys()], ['7']);
  assert.deepEqual([...normalizeCoverMap({ 42: 'data:image/png;base64,CCCC' }).keys()], ['42']);
  assert.equal(normalizeCoverMap({ 42: 'not-a-data-uri-and-not-a-file' }).size, 0);
  assert.equal(normalizeCoverMap(null).size, 0);
  assert.equal(normalizeCoverMap({ bySid: null, missing: [] }).size, 0);
});
