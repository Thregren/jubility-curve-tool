import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

// 和 report-plan / report-group 同一招：把 IIFE 的收尾换成导出，只暴露纯函数，不跑 DOM 初始化。
const clientPath = fileURLToPath(new URL('../lib/report-client.js', import.meta.url));
const source = readFileSync(clientPath, 'utf8').replace(/\}\)\(\);\s*$/, `
  globalThis.__grid = {
    bandOf, gradeColor, gridSelectCharts, mergeGridCatalog, buildGridGroups, gridSummary,
    gridCellHtml, gridSummaryHtml, GRID_GRADE_COLORS, GRID_NEUTRAL,
  };
})();`);
const script = new Script(source, { filename: clientPath });

function load(data) {
  const context = {
    window: { DATA: Object.assign({ songs: {}, charts: [], recs: [] }, data) },
    document: { readyState: 'loading', addEventListener() {} },
  };
  script.runInNewContext(context);
  return context.__grid;
}

function chart(over) {
  const out = Object.assign({
    sid: 's', d: 3, lv: 10.4, br: 0, bR: 0, bS: 0, gr: '—', vp: 0, p: 0,
  }, over);
  // 现实 payload 里 rate > 0 的谱面 rating 也 > 0；测试默认补上，免得每条都手写 bR
  if (out.br > 0 && !(over && 'bR' in over)) out.bR = out.br;
  return out;
}
// vm 里 new 出来的数组/对象原型和测试进程不同，先在测试域里拍平成普通数组再 deepEqual
const ids = (list) => Array.from(list, (c) => c.sid);
const bands = (list) => Array.from(list, (g) => g.band);

test('bandOf: 10.x 各成一档，10 以下统一并到 ≤9.9', () => {
  const api = load();

  assert.equal(api.bandOf(10.4), '10.4');
  assert.equal(api.bandOf(9.9), '≤9.9');
  assert.equal(api.bandOf(10), '10.0');
  assert.equal(api.bandOf(10.9), '10.9');
  assert.equal(api.bandOf(9.8), '≤9.9', '9.8 也属于 10 以下那一档');
  assert.equal(api.bandOf('10.2'), '10.2', 'payload 里的定数偶尔是字符串');
});

test('buildGridGroups: 定数按数值降序；同定数内按达成率降序', () => {
  const api = load();
  const charts = [
    chart({ sid: 'a', lv: 10.4, br: 80, bS: 800000 }),
    chart({ sid: 'b', lv: 10.4, br: 95, bS: 950000 }),
    chart({ sid: 'c', lv: 10.4, br: 90, bS: 970000 }),
    chart({ sid: 'd', lv: 10.9, br: 70, bS: 700000 }),
    chart({ sid: 'e', lv: 10.0, br: 88, bS: 880000 }),
    chart({ sid: 'f', lv: 9.9, br: 93, bS: 930000 }),
    chart({ sid: 'g', lv: 9.5, br: 85, bS: 850000 }),
  ];

  const groups = api.buildGridGroups(charts, 'lv');
  assert.deepEqual(bands(groups), ['10.9', '10.4', '10.0', '≤9.9']);
  assert.deepEqual(ids(groups[1].charts), ['b', 'c', 'a']);
  assert.deepEqual(ids(groups[3].charts), ['f', 'g'], '≤9.9 档内部仍先按定数降序');
  assert.equal(groups[1].n, 3);
  assert.ok(Math.abs(groups[1].avg - (95 + 90 + 80) / 3) < 1e-9);
  assert.equal(groups[1].max, 95);

  // 换主键只改组内顺序：组与组之间始终按定数从高到低
  assert.deepEqual(bands(api.buildGridGroups(charts, 'rate')), bands(groups));
  assert.deepEqual(ids(api.buildGridGroups(charts, 'score')[1].charts), ['c', 'b', 'a']);
  assert.deepEqual(ids(api.buildGridGroups(charts, 'score')[0].charts), ['d']);
});

test('gridSummary: 张数 / 有效数 / 平均 / 最高 / 最低 / EXC / 未达 S', () => {
  const api = load();
  const charts = [
    chart({ sid: 'a', br: 95, bS: 950000, gr: 'S' }),
    chart({ sid: 'b', br: 100, bS: 1000000, gr: 'EXC' }),
    chart({ sid: 'c', br: 89.9, bS: 899000, gr: 'A' }),
    chart({ sid: 'd', br: 0, bS: 0, gr: '—', vp: 0 }),
  ];

  const s = api.gridSummary(charts);
  assert.equal(s.n, 4);
  assert.equal(s.valid, 3, '0 分不算有效成绩');
  assert.equal(s.unscored, 1);
  assert.equal(s.unplayed, 0);
  assert.ok(Math.abs(s.avg - (95 + 100 + 89.9) / 3) < 1e-9);
  assert.equal(s.max, 100);
  assert.equal(s.min, 89.9);
  assert.equal(s.best.sid, 'b');
  assert.equal(s.worst.sid, 'c', '最低只在有效成绩里挑');
  assert.equal(s.exc, 1);
  assert.equal(s.belowS, 1, '89.9 是唯一一张有效但未达 90% 的');

  const html = api.gridSummaryHtml(s, '10 级谱面');
  assert.match(html, /10 级谱面/);
  assert.match(html, /未达 S（&lt;90%）/);
  assert.match(html, /有成绩 3 \/ 无成绩 1/);
  assert.match(html, /（仅有效）/);
  assert.match(html, /data-chart="b_3"/, '小结里的最高分可以下钻');

  // rate 有值但 rating 为 0：同样按「无成绩」处理，不进平均/最低
  const half = api.gridSummary([chart({ sid: 'e', br: 70, bR: 0, bS: 700000, gr: 'C' })]);
  assert.equal(half.valid, 0);
  assert.equal(half.unscored, 1);
  assert.equal(half.best, null);
  assert.match(api.gridSummaryHtml(half, '10 级谱面'), /有成绩 0 \/ 无成绩 1/);
});

test('gradeColor: 9 档色环 + 未知兜底', () => {
  const api = load();
  const expected = {
    EXC: '#ffd166', SSS: '#f7b731', SS: '#f2705a', S: '#f79a3e',
    A: '#7ec8e3', B: '#8ea6f4', C: '#b8c0cc', D: '#9aa3b2', E: '#7d8694',
  };
  for (const [grade, color] of Object.entries(expected)) {
    assert.equal(api.gradeColor(grade), color, grade);
    assert.equal(api.gradeColor(grade.toLowerCase()), color, grade + ' 小写也认');
  }
  assert.equal(api.gradeColor('—'), api.GRID_NEUTRAL);
  assert.equal(api.gradeColor(''), api.GRID_NEUTRAL);
  assert.equal(api.gradeColor(null), api.GRID_NEUTRAL);
  assert.equal(api.gradeColor('Z'), api.GRID_NEUTRAL);
  assert.equal(Object.keys(api.GRID_GRADE_COLORS).length, 9);
});

test('gridSelectCharts: 多选 OR；all / 空选择都是全部', () => {
  const api = load();
  const charts = [
    chart({ sid: 'a', lv: 10.4 }),
    chart({ sid: 'b', lv: 10.9 }),
    chart({ sid: 'c', lv: 10.0 }),
    chart({ sid: 'd', lv: 9.9 }),
    chart({ sid: 'e', lv: 8.2 }),
  ];
  const sids = (selected) => api.gridSelectCharts(charts, selected).map((c) => c.sid);

  assert.deepEqual(sids({ ten: true }), ['a', 'b', 'c']);
  assert.deepEqual(sids({ le99: true }), ['d', 'e']);
  assert.deepEqual(sids({ '10.4': true }), ['a']);
  assert.deepEqual(sids({ ten: true, '10.4': true }), ['a', 'b', 'c'], 'OR 不会把 ten 收窄');
  assert.deepEqual(sids({ '9.9': true }), ['d'], '9.9 的精确 chip 仍然命中 9.9');
  assert.deepEqual(sids({ all: true }), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(sids({}), ['a', 'b', 'c', 'd', 'e']);
});

test('gridCellHtml: 大字 / 角标 / 成绩色 / 封面降级', () => {
  const api = load({ songs: { a: { t: '飽和世界' }, b: { t: 'Bass 2 Bass', c: 'data:image/jpeg;base64,AAA' } } });

  const rateCell = api.gridCellHtml(chart({ sid: 'a', d: 3, lv: 10.9, br: 99.58, bR: 107, bS: 996134, gr: 'SSS' }), 'rate');
  assert.match(rateCell, /class="grid-cell"/);
  assert.match(rateCell, /data-chart="a_3"/);
  assert.match(rateCell, /data-grade="SSS"/);
  assert.match(rateCell, /--grade:#f7b731/);
  assert.match(rateCell, /<b>99\.58%<\/b>/);
  assert.match(rateCell, /<span class="grid-diff diff-EXTREME">EXT<\/span>/);
  assert.match(rateCell, /class="grid-blank"/);
  assert.match(rateCell, />飽</);
  assert.match(rateCell, /title="飽和世界 · EXTREME 10\.9 · SSS · 99\.58% · 107\.0"/);

  const scoreCell = api.gridCellHtml(chart({ sid: 'b', d: 2, lv: 10.4, br: 88.12, bS: 996134, gr: 'A' }), 'score');
  assert.match(scoreCell, /<b>996134<\/b>/, '分数不要千分位');
  assert.match(scoreCell, /<span class="grid-diff diff-ADVANCED">ADV<\/span>/);
  assert.match(scoreCell, /loading="lazy"/);
  assert.match(scoreCell, /decoding="async"/);
  assert.match(scoreCell, /width="96" height="96"/);
  assert.match(scoreCell, /src="data:image\/jpeg;base64,AAA"/);

  const zeroCell = api.gridCellHtml(chart({ sid: 'a', br: 0, bS: 0, gr: '—' }), 'rate');
  assert.match(zeroCell, /grid-cell--none/);
  assert.match(zeroCell, /data-grade="—"/);
  assert.match(zeroCell, /--grade:#8a94a6/);
  assert.match(zeroCell, /<b>—<\/b>/);
  assert.match(zeroCell, /无成绩/);

  const halfZero = api.gridCellHtml(chart({ sid: 'a', br: 70, bR: 0, bS: 700000, gr: 'C' }), 'rate');
  assert.match(halfZero, /grid-cell--none/, 'rate > 0 但 rating 为 0 也算无成绩');
  assert.match(halfZero, /<b>—<\/b>/);
});

test('mergeGridCatalog: 全曲库补入未游玩谱面，重复键不覆盖 records', () => {
  const api = load();
  const played = [chart({ sid: 'a', lv: 10.4, br: 95, bR: 95 })];
  const merged = api.mergeGridCatalog(played, [
    { sid: 'a', d: 3, lv: 10.4 },
    { sid: 'b', d: 3, lv: 10.9 },
    { sid: 'c', d: 2, lv: 9.8 },
  ]);

  assert.equal(merged.length, 3);
  assert.equal(merged[0].br, 95, 'records 里已有的不被 catalog 覆盖');
  assert.equal(merged[1].sid, 'b');
  assert.equal(merged[1].catalog, true);
  assert.equal(merged[1].br, 0);
  assert.equal(merged[1].bR, 0);
  assert.equal(merged[1].gr, '—');
});

test('未游玩谱面：无成绩、不可下钻、有评级图标时优先用图', () => {
  const api = load({
    songs: { a: { t: '有成绩' } },
    gridSongs: { b: { t: '还没打过的歌' } },
    catalog: [{ sid: 'b', d: 3, lv: 10.9 }],
    gradeIcons: { SSS: 'data:image/png;base64,ICON' },
  });

  const played = api.gridCellHtml(chart({ sid: 'a', lv: 10.9, br: 99.58, bR: 107, bS: 996134, gr: 'SSS' }), 'rate');
  assert.match(played, /class="grid-grade" src="data:image\/png;base64,ICON"/);
  assert.match(played, /alt="SSS"/);

  const merged = api.mergeGridCatalog([], [{ sid: 'b', d: 3, lv: 10.9 }]);
  const cell = api.gridCellHtml(merged[0], 'rate');
  assert.match(cell, /grid-cell--unplayed/);
  assert.doesNotMatch(cell, /data-chart=/);
  assert.match(cell, /<b>—<\/b>/);
  assert.match(cell, /尚未游玩/);
  assert.match(cell, /class="grid-blank"/);
  assert.match(cell, />还</);

  const stats = api.gridSummary(merged.concat([chart({ sid: 'a', lv: 10.9, br: 99.58, bR: 107 })]));
  assert.equal(stats.n, 2);
  assert.equal(stats.valid, 1);
  assert.equal(stats.unscored, 1);
  assert.equal(stats.unplayed, 1);
  assert.match(api.gridSummaryHtml(stats, '10 级谱面'), /未游玩 1/);
});

test('空数据 / 缺字段不炸', () => {
  const api = load({ songs: {}, charts: null });

  assert.deepEqual(Array.from(api.buildGridGroups(null, 'lv')), []);
  assert.deepEqual(Array.from(api.buildGridGroups([], 'score')), []);
  const empty = api.gridSummary([]);
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), {
    n: 0, valid: 0, unscored: 0, unplayed: 0, avg: null, max: null, min: null,
    best: null, worst: null, exc: 0, belowS: 0,
  });
  assert.match(api.gridSummaryHtml(empty, '10 级谱面'), /10 级谱面/);
  assert.match(api.gridCellHtml({ sid: 'x', d: 3, lv: 10.4 }, 'rate'), /<b>—<\/b>/);
  assert.match(api.gridCellHtml({ sid: 'x', d: 3, lv: 10.4 }, 'score'), /<b>—<\/b>/);
});
