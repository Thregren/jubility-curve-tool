// 手机长图的「定数一览」：分段 / 合并曲库 / 平均口径 / 每行 8 格的几何，
// 外加一条真跑 poster.mjs 的烟测（--svg-only，不起浏览器）。
//
// 纯函数在 lib/level-grid.mjs，直接 import 就能测；poster.mjs 是 CLI，
// 只能 spawn 着测，和 tests/theme-export.test.mjs 同一招（临时快照 + 临时 YYJ_STATE_DIR）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GRID_CELL, GRID_COLS, GRID_GAP,
  bandOf, bandStats, cellLayout, chartOf, groupByBand, hasScore, mergeCatalog, rateText,
} from '../lib/level-grid.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const catalogFile = path.join(ROOT, 'assets', 'level-10', 'catalog.json');
const bundled = JSON.parse(fs.readFileSync(catalogFile, 'utf8')).items;
const bundledCharts = Object.values(bundled).reduce((total, song) => total + Object.keys(song.lv).length, 0);

// 报告 payload 的短字段名；poster 的 chartTable 用长字段名，两种都得认
function chart(over) {
  const out = Object.assign({
    sid: 's', d: 3, lv: 10.4, br: 0, bR: 0, bS: 0, gr: '—', vp: 0, p: 0,
  }, over);
  if (out.br > 0 && !(over && 'bR' in over)) out.bR = out.br;
  return out;
}
const ids = (list) => Array.from(list, (c) => c.sid);
const bands = (list) => Array.from(list, (g) => g.band);

test('bandOf: 10.x 各成一档，10 以下统一并到 ≤9.9（和报告同口径）', () => {
  assert.equal(bandOf(10.4), '10.4');
  assert.equal(bandOf(10.9), '10.9');
  assert.equal(bandOf(10), '10.0');
  assert.equal(bandOf(9.9), '≤9.9');
  assert.equal(bandOf(9.8), '≤9.9');
  assert.equal(bandOf('10.2'), '10.2', '定数偶尔是字符串');
  // 和报告用的是同一条公式 Math.round(lv*10)/10，浮点边界（10.15→10.2、10.05→10.1）也得一致
  for (const lv of [10.15, 10.05, 10.35, 10.25]) {
    assert.equal(bandOf(lv), (Math.round(lv * 10) / 10).toFixed(1), '浮点边界要跟报告一致：' + lv);
  }
  assert.equal(bandOf(undefined), '≤9.9');
  assert.equal(bandOf(''), '≤9.9');
});

test('chartOf: 长短两套字段名都认，且幂等', () => {
  const short = chartOf(chart({ sid: 123, lv: 10.4, br: 95.25, bR: 33.4, bS: 950000 }));
  assert.deepEqual(short, {
    sid: '123', d: 3, lv: 10.4, rate: 95.25, rating: 33.4, score: 950000, title: '', catalog: false,
  });
  const long = chartOf({ sid: 'x', d: 2, lv: 10.1, bestRate: 88.5, bestRating: 12.3, bestScore: 885000, title: 'T' });
  assert.deepEqual(long, {
    sid: 'x', d: 2, lv: 10.1, rate: 88.5, rating: 12.3, score: 885000, title: 'T', catalog: false,
  });
  assert.deepEqual(chartOf(short), short, 'chartOf(chartOf(x)) 结果不变');
  assert.deepEqual(chartOf(null), {
    sid: '', d: 0, lv: 0, rate: 0, rating: 0, score: 0, title: '', catalog: false,
  });
});

test('hasScore: 0 分 / 缺单曲值的谱面都不算有效成绩', () => {
  assert.equal(hasScore(chart({ br: 98, bR: 20 })), true);
  assert.equal(hasScore(chart({ br: 0, bR: 0 })), false);
  assert.equal(hasScore(chart({ br: 95, bR: 0 })), false, '达成率 > 0 但单曲值 0，也是无成绩');
  assert.equal(hasScore(chart({ br: 0, bR: 12 })), false);
  assert.equal(hasScore(null), false);
});

test('groupByBand: 段间定数降序、段内达成率降序、0 分排段尾且不进平均', () => {
  const charts = [
    chart({ sid: 'a', lv: 10.4, br: 80, bS: 800000 }),
    chart({ sid: 'b', lv: 10.4, br: 95, bS: 950000 }),
    chart({ sid: 'c', lv: 10.4, br: 0, bS: 0, gr: '—' }),           // 0 分：摸过但没成绩
    chart({ sid: 'd', lv: 10.9, br: 70, bS: 700000 }),
    chart({ sid: 'e', lv: 10.0, br: 88, bS: 880000 }),
    chart({ sid: 'f', lv: 9.9, br: 93, bS: 930000 }),                 // 10 级以下：不进网格
  ];

  const groups = groupByBand(charts);
  assert.deepEqual(bands(groups), ['10.9', '10.4', '10.0'], '只有 10 级，且从高到低');
  assert.deepEqual(ids(groups[1].charts), ['b', 'a', 'c'], '段内达成率降序，0 分的在最后');
  assert.equal(groups[1].n, 3);
  assert.equal(groups[1].valid, 2);
  assert.equal(groups[1].unscored, 1);
  assert.ok(Math.abs(groups[1].avg - (95 + 80) / 2) < 1e-9, '0 分不进平均');
  assert.equal(groups[1].max, 95);
  assert.equal(groups[2].avg, 88);
});

test('groupByBand: 全都没成绩的段，平均是 null 而不是 0 / NaN', () => {
  const groups = groupByBand([chart({ sid: 'a', lv: 10.7 }), chart({ sid: 'b', lv: 10.7 })]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].valid, 0);
  assert.equal(groups[0].avg, null);
  assert.equal(groups[0].max, null);
  assert.equal(groups[0].unscored, 2);
});

test('mergeCatalog: 曲库里没打过的 10 级谱面补进来，打过的一律以 records 为准', () => {
  const played = [chart({ sid: 'p1', lv: 10.4, br: 90, bS: 900000 })];
  const catalog = [
    { sid: 'p1', d: 3, lv: 10.4, title: '打过的' },         // 已在 records：不能再补一条
    { sid: 'n1', d: 3, lv: 10.4, title: '没打过' },
    { sid: 'n2', d: 2, lv: 10.9, title: '没打过 2' },
    { sid: 'lo', d: 3, lv: 9.9, title: '9 级不要' },         // 定数不到 10：丢掉
    { sid: null, d: 3, lv: 10.5 },                            // 脏数据：丢掉
    { d: 3, lv: 10.5 },
  ];
  const merged = mergeCatalog(played, catalog);
  assert.deepEqual(merged.map((c) => c.sid + '_' + c.d), ['p1_3', 'n1_3', 'n2_2']);
  assert.equal(merged[0].rate, 90, '打过的保留成绩');
  assert.equal(merged[0].catalog, false);
  assert.equal(merged[1].rate, 0);
  assert.equal(merged[1].catalog, true);
  assert.equal(merged[1].title, '没打过');
  assert.equal(merged[1].lv, 10.4);

  const groups = groupByBand(merged);
  assert.deepEqual(bands(groups), ['10.9', '10.4']);
  assert.equal(groups[1].n, 2);
  assert.equal(groups[1].valid, 1);
  assert.equal(groups[1].unplayed, 1);
});

test('rateText: 未游玩 / 0 分写「—」，有效成绩两位小数（取整同 poster 的 f2）', () => {
  assert.equal(rateText(chart({ br: 98.76, bS: 987600 })), '98.76');
  assert.equal(rateText(chart({ br: 100, bS: 1000000 })), '100.00');
  assert.equal(rateText(chart({ br: 98.765, bS: 987650 })), '98.77', 'round 到百分位再 toFixed');
  assert.equal(rateText(chart({ br: 0 })), '—');
  assert.equal(rateText({ sid: 'x', d: 3, lv: 10.5, catalog: true }), '—', '未游玩');
  assert.equal(rateText(null), '—');
});

test('cellLayout: 每行 8 格、间距 8、格子 96 见方，145 张正好 19 行', () => {
  const lay = cellLayout(145);
  assert.equal(lay.cols, GRID_COLS);
  assert.equal(lay.rows, Math.ceil(145 / 8));
  assert.equal(lay.rows, 19);
  assert.equal(lay.cells.length, 145);
  assert.equal(lay.width, 8 * 96 + 7 * 8, '一行 824 宽');
  assert.equal(lay.width, 824);
  assert.equal(lay.height, 19 * 96 + 18 * 8);
  // 第 9 个格子换行：x 回到 0，y 下移一格
  assert.deepEqual(lay.cells[8], { i: 8, row: 1, col: 0, x: 0, y: GRID_CELL + GRID_GAP });
  assert.deepEqual(lay.cells[7], { i: 7, row: 0, col: 7, x: 7 * 104, y: 0 });
  // 每行不超过 8 个
  const perRow = new Map();
  for (const c of lay.cells) perRow.set(c.row, (perRow.get(c.row) || 0) + 1);
  for (const [row, n] of perRow) assert.ok(n <= 8, '第 ' + row + ' 行有 ' + n + ' 格');
  assert.equal(perRow.get(18), 145 - 18 * 8, '最后一行只放剩下的');
});

test('cellLayout: 空数据 / 0 张不炸，且不返回负尺寸', () => {
  for (const n of [0, -3, null, undefined, NaN]) {
    const lay = cellLayout(n);
    assert.equal(lay.cells.length, 0);
    assert.equal(lay.rows, 0);
    assert.equal(lay.height, 0);
    assert.equal(lay.width, 824, '宽度按整行算，方便居中');
  }
  assert.equal(cellLayout(1).cells.length, 1);
  assert.equal(cellLayout(1).height, 96);
});

test('空数据不炸：groupByBand / bandStats / mergeCatalog', () => {
  assert.deepEqual(groupByBand([]), []);
  assert.deepEqual(groupByBand(null), []);
  assert.deepEqual(mergeCatalog(null, null), []);
  assert.deepEqual(bandStats([]), {
    n: 0, valid: 0, unscored: 0, unplayed: 0, avg: null, max: null, min: null,
  });
  assert.equal(groupByBand([{ sid: 'x', lv: 8 }]).length, 0, '不到 10 级全被过滤');
});

test('bandStats: 未游玩的单独计数，平均只算有效成绩', () => {
  const rows = mergeCatalog(
    [chart({ sid: 'a', lv: 10.4, br: 90 }), chart({ sid: 'b', lv: 10.4, br: 0 })],
    [{ sid: 'c', d: 3, lv: 10.4 }, { sid: 'd', d: 3, lv: 10.6 }],
  );
  const stats = bandStats(rows);
  assert.equal(stats.n, 4);
  assert.equal(stats.valid, 1);
  assert.equal(stats.unscored, 3);
  assert.equal(stats.unplayed, 2);
  assert.equal(stats.avg, 90);
  assert.equal(stats.min, 90);
});

// ---------------------------------------------------------------- poster.mjs 烟测

// 一份小快照：3 个游玩日、4 首歌（含 10.9 / 10.4 / 9.8），外加曲库里一张没玩过的 10.2
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-poster-grid-'));
  const songs = [
    { sid: '30000001', title: 'Grid Song A', lv: 10.4 },
    { sid: '30000002', title: 'Grid Song B', lv: 10.4 },
    { sid: '30000003', title: 'Grid Song C', lv: 10.9 },
    { sid: '30000004', title: 'Grid Song D', lv: 9.8 },     // 10 级以下，不该进网格
  ];
  const days = ['2026-09-01', '2026-09-11', '2026-09-21'];
  const recs = [];
  songs.forEach((s, si) => {
    days.forEach((day, di) => {
      const t = Math.round(Date.parse(day + 'T12:00:00+08:00') / 1000) + si * 900;
      const sc = 850000 + si * 10000 + di * 12000;
      recs.push({
        t, sid: s.sid, d: 3, lv: s.lv, sc,
        rate: Math.round((sc / 1000000) * 10000) / 100,
        g: 5, name: s.title, title: s.title, artist: 'Artist',
        scope: 'common', scopeNow: 'common', scopeSrc: 'tag', guessScope: 'common',
        ex: 0, notes: 700, len: 120, jud: { p: 500, g: 40, gd: 8, po: 1, ms: 0 },
        fast: 4, slow: 3, combo: 600, marker: 1001, err: [0, 0, 0, 0, 0, 0],
      });
    });
  });
  const file = path.join(dir, 'records.json');
  fs.writeFileSync(file, JSON.stringify(recs));
  // 曲库：30000009 是「没打过但定数 10.2」，30000008 是 9.9（不该出现）
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'songs-meta.auto.json'), JSON.stringify({
    at: '2026-09-22T00:00:00+08:00',
    items: {
      30000009: { title: 'Unplayed Ten', lv: { 1: 5, 2: 8, 3: 10.2 } },
      30000008: { title: 'Nine Nine', lv: { 1: 4, 2: 7, 3: 9.9 } },
    },
  }));
  return { dir, file, state };
}

function runPoster(fixture, args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'poster.mjs'), '--data', fixture.file, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { YYJ_STATE_DIR: fixture.state }),
    timeout: 120000,
  });
}

const CELL_RE = /<g class="(gc|gc gc-none)" transform="translate\(([\d.]+),([\d.]+)\)"/g;
function readCells(svg) {
  const cells = [];
  let m;
  CELL_RE.lastIndex = 0;
  while ((m = CELL_RE.exec(svg))) cells.push({ scored: m[1] === 'gc', x: Number(m[2]), y: Number(m[3]) });
  return cells;
}
const svgSize = (svg) => {
  const m = svg.match(/<svg[^>]*width="(\d+)" height="(\d+)"/);
  return { w: Number(m[1]), h: Number(m[2]) };
};

test('poster.mjs 烟测：长图里有「定数一览」，未游玩的 10 级谱面补成「—」格', () => {
  const fx = makeFixture();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-poster-grid-out-'));
  const r = runPoster(fx, ['--out', out, '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'mobile-poster.svg'), 'utf8');

  assert.ok(svg.includes('定数一览'), '段标题在');
  assert.ok(svg.includes('10.9'), '有 10.9 段头');
  assert.ok(svg.includes('10.4'), '有 10.4 段头');
  assert.ok(svg.includes('10.2'), '曲库里补的 10.2 也成一段');
  assert.ok(!svg.includes('>9.9<'), '9.9 段头不该出现（定数 < 10 不进网格）');
  assert.ok(svg.includes('平均'), '段头带平均');
  assert.ok(svg.includes('（有效 '), '段头写清有效张数');

  const cells = readCells(svg);
  // 打过的 3 张 10 级 + 曲库补的 1 张 = 4 格（9.8 那张不算）
  assert.equal(cells.length, bundledCharts + 4, '内置谱面 + 3 张打过的 + 1 张本地曲库谱面');
  const unplayed = cells.filter((c) => !c.scored);
  assert.equal(unplayed.length, bundledCharts + 1, '无成绩的谱面画成虚线格');
  assert.ok(svg.includes('>—<'), '无成绩的格子写「—」');

  // 版式：不越过 1080 - PAD(64)，同排不超过 8 格，且整块都在画布里
  const { w, h } = svgSize(svg);
  assert.equal(w, 1080);
  for (const c of cells) {
    assert.ok(c.x >= 64 && c.x + 96 <= w - 64, '格子横向越界：x=' + c.x);
    assert.ok(c.y >= 0 && c.y + 96 <= h, '格子纵向越界：y=' + c.y);
  }
  const perRow = new Map();
  for (const c of cells) perRow.set(c.y, (perRow.get(c.y) || 0) + 1);
  for (const [y, n] of perRow) assert.ok(n <= 8, 'y=' + y + ' 这一排有 ' + n + ' 格');
});

test('poster.mjs 烟测：jubeat 深色主题下网格照样出，颜色跟着画笔走', () => {
  const fx = makeFixture();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-poster-grid-dark-'));
  const r = runPoster(fx, ['--out', out, '--theme', 'jubeat', '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'mobile-poster-jubeat.svg'), 'utf8');
  assert.ok(svg.includes('定数一览'));
  assert.equal(readCells(svg).length, bundledCharts + 4);
  // 深色主题：格子底条用英雄区深色，不该混进默认浅色的墨色
  assert.ok(svg.includes('#070f20'), 'jubeat 底色在');
  assert.ok(!svg.includes('#15223c'), '不该混进默认浅色的墨色 #15223c');
});

test('poster.mjs 烟测：没有本地曲库时仍补齐内置 10 级谱面', () => {
  const fx = makeFixture();
  fs.rmSync(path.join(fx.state, 'songs-meta.auto.json'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-poster-grid-nocat-'));
  const r = runPoster(fx, ['--out', out, '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'mobile-poster.svg'), 'utf8');
  assert.ok(svg.includes('定数一览'));
  assert.equal(readCells(svg).length, bundledCharts + 3);
  assert.ok(svg.includes('>10.2<'), '内置曲库也包含 10.2 段');
});

test('poster.mjs 烟测：没有 10 级成绩时，内置谱面仍逐张显示曲绘', () => {
  const fx = makeFixture();
  // 把快照里的定数全压到 9 级以下，清掉账号的本地曲库。
  const rows = JSON.parse(fs.readFileSync(fx.file, 'utf8')).map((r) => Object.assign({}, r, { lv: 8.5 }));
  fs.writeFileSync(fx.file, JSON.stringify(rows));
  fs.rmSync(path.join(fx.state, 'songs-meta.auto.json'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-poster-grid-empty-'));
  const r = runPoster(fx, ['--out', out, '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'mobile-poster.svg'), 'utf8');
  const cells = readCells(svg);
  assert.equal(cells.length, bundledCharts);
  assert.ok(cells.every((cell) => !cell.scored));
  assert.equal([...svg.matchAll(/href="data:image\/jpeg;base64,[^"]+" filter="url\(#grid-mute\)"/g)].length, bundledCharts);
});
