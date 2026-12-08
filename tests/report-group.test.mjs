import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

// 和 tests/report-plan.test.mjs 同一招：把 IIFE 的收尾换成导出，只暴露纯函数，不跑 DOM 初始化。
const clientPath = fileURLToPath(new URL('../lib/report-client.js', import.meta.url));
const recordsPath = fileURLToPath(new URL('../data/records.json', import.meta.url));
const source = readFileSync(clientPath, 'utf8').replace(/\}\)\(\);\s*$/, `
  globalThis.__group = {
    buildGroups, selectGroups, sortGroups, coverHtml, songCell,
    recordCols, recordColSpan, recordHeadHtml, cellHtml, groupRowHtml, groupDetail,
    GROUP_PER, REC_PER,
  };
})();`);
const script = new Script(source, { filename: clientPath });

function loadClient(data) {
  const context = {
    window: { DATA: data },
    document: { readyState: 'loading', addEventListener() {} },
  };
  script.runInNewContext(context);
  return context.__group;
}

// ---------- 用真数据（data/records.json 基线快照）造 payload 等价的输入 ----------
const raw = JSON.parse(readFileSync(recordsPath, 'utf8'));

// 紧凑记录行：下标含义与 report.mjs 的 buildPayload 一致。
function toRow(r) {
  return [
    r.t, r.sid, r.d, r.lv, r.rate, r.sc, r.g, r.rating,
    r.scope === 'pick' ? 1 : 0, r.fc ? 1 : 0, r.err == null ? null : r.err,
    r.hard ? 1 : 0, r.exc ? 1 : 0, r.combo, r.easy ? 1 : 0, r.slow, r.fast,
    { notes: r.notes, pb: false },
  ];
}

// 谱面表的等价物（report.mjs 的 chartTable 那几列），只算分组视图要用的字段。
function deriveCharts(rows) {
  const byChart = new Map();
  for (const r of rows) {
    const key = r[1] + '_' + r[2];
    let c = byChart.get(key);
    if (!c) {
      c = { sid: r[1], d: r[2], lv: r[3], scope: r[8] ? 'pick' : 'common', br: null, bR: null, bS: null, p: 0, vp: 0, in: false, f: null, l: null };
      byChart.set(key, c);
    }
    const day = new Date(r[0] * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
    c.p += 1;
    if (r[5] > 0) {
      c.vp += 1;
      if (c.br == null || r[4] > c.br) c.br = r[4];
    }
    if (c.bR == null || r[7] > c.bR) c.bR = r[7];
    if (c.bS == null || r[5] > c.bS) c.bS = r[5];
    if (c.f == null || day < c.f) c.f = day;
    if (c.l == null || day > c.l) c.l = day;
  }
  return byChart;
}

const songs = {};
for (const r of raw) if (!songs[r.sid]) songs[r.sid] = { t: r.title, g: 'g' + (r.g == null ? '' : r.g) };
const rows = raw.map(toRow);
const charts = deriveCharts(rows);
const data = { songs, recs: rows, charts: [], daily: [], meta: { gens: [] }, check: null };

test('real snapshot groups into 309 songs / 608 charts with the expected difficulty spread', () => {
  const api = loadClient(data);
  const groups = api.buildGroups(rows, charts);

  assert.equal(groups.length, 309);
  assert.equal(groups.reduce((n, g) => n + g.plays, 0), 1145);

  const chartCount = groups.reduce((n, g) => n + [1, 2, 3].filter((d) => g.cells[d].n > 0).length, 0);
  assert.equal(chartCount, 608);

  const playedCounts = groups.map((g) => [1, 2, 3].filter((d) => g.cells[d].n > 0).length);
  assert.equal(playedCounts.filter((n) => n === 3).length, 114, '三难度齐全的曲目');
  assert.equal(playedCounts.filter((n) => n === 1).length, 124, '只有一个难度的曲目');
  assert.equal(playedCounts.filter((n) => n === 2).length, 71, '两个难度的曲目');
  assert.ok(playedCounts.every((n) => n >= 1), '每首歌至少由一个难度撑起来');
});

test('per-difficulty cells come from the chart table when it has a personal best', () => {
  const api = loadClient(data);
  const groups = api.buildGroups(rows, charts);
  const chartOf = (g, d) => charts.get(g.sid + '_' + d);

  for (const g of groups) {
    for (const d of [1, 2, 3]) {
      const cell = g.cells[d];
      if (!cell.n) {
        assert.equal(cell.lv, null);
        assert.equal(cell.br, null);
        assert.equal(cell.in, null);
        continue;
      }
      const chart = chartOf(g, d);
      assert.equal(cell.lv, chart.lv);
      if (chart.vp > 0) {
        assert.equal(cell.br, chart.br, '有有效局就取谱面个人最佳');
        assert.equal(cell.bR, chart.bR);
      } else {
        // 只有 0 分记录：不给达成率（和平铺视图的 r[5] > 0 ? rate : '—' 一致）
        assert.equal(cell.br, null);
        assert.equal(cell.bR, chart.bR);
      }
      assert.equal(cell.first, chart.f);
      assert.equal(cell.last, chart.l);
      assert.ok(cell.n >= 1);
    }
    // 排序键 = 三难度里最好的单曲值
    assert.equal(g.best, Math.max(...[1, 2, 3].map((d) => g.cells[d].bR).filter(Number.isFinite)));
  }
});

test('difficulty chips keep songs that have at least one selected difficulty', () => {
  const api = loadClient(data);
  const groups = api.buildGroups(rows, charts);

  const extremeSids = new Set(raw.filter((r) => r.d === 3).map((r) => r.sid));
  const onlyExtreme = api.selectGroups(groups, { 3: true });
  assert.equal(onlyExtreme.length, extremeSids.size);
  assert.ok(onlyExtreme.every((g) => g.cells[3].n > 0 && extremeSids.has(g.sid)));

  const expected = new Set(raw.filter((r) => r.d === 1 || r.d === 2).map((r) => r.sid));
  const orResult = api.selectGroups(groups, { 1: true, 2: true });
  assert.equal(orResult.length, expected.size);
  assert.ok(orResult.every((g) => (g.cells[1].n > 0 || g.cells[2].n > 0) && expected.has(g.sid)));

  // 选中难度只决定「哪些歌入选」：被选中的歌里其它难度的格子照常保留（展开面板口径）
  const allThree = groups.find((g) => [1, 2, 3].every((d) => g.cells[d].n > 0) && g.cells[3].n > 0);
  assert.ok(allThree, '基线里有三难度齐全的曲目');
  const kept = onlyExtreme.find((g) => g.sid === allThree.sid);
  assert.ok(kept && kept.cells[1].n > 0 && kept.cells[2].n > 0);

  // 没选难度 = 不筛
  assert.equal(api.selectGroups(groups, {}).length, groups.length);
  // 空选（全删）= 不筛
  assert.equal(api.selectGroups(groups, { 1: false }).length, groups.length);
});

test('groups sort by the best rating across difficulties, descending', () => {
  const api = loadClient(data);
  const sorted = api.sortGroups(api.buildGroups(rows, charts));
  for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i - 1].best >= sorted[i].best);
  assert.ok(sorted[0].best > 0);
  assert.equal(sorted.length, 309);
});

test('coverHtml falls back to the CSS placeholder and never inlines style', () => {
  const api = loadClient({
    songs: {
      '1': { t: 'With cover', g: '', c: 'data:image/jpeg;base64,AAAA' },
      '2': { t: 'No cover', g: '' },
    },
    recs: [], charts: [], daily: [], meta: { gens: [] },
  });

  const withCover = api.coverHtml('1');
  assert.match(withCover, /^<img class="cover" src="data:image\/jpeg;base64,AAAA" width="40" height="40"/);
  assert.ok(withCover.includes('alt=""'));
  assert.ok(withCover.includes('loading="lazy"'));
  assert.ok(withCover.includes('decoding="async"'));
  assert.ok(!withCover.includes('style='), '样式只走 class，不内联');
  assert.ok(api.coverHtml('1', 32).includes('width="32" height="32"'));

  const placeholder = '<span class="cover cover-empty" aria-hidden="true">♪</span>';
  assert.equal(api.coverHtml('2'), placeholder);
  assert.equal(api.coverHtml('does-not-exist'), placeholder);

  const cell = api.songCell('2', 'Song');
  assert.ok(cell.includes('class="song-cell"') && cell.includes(placeholder) && cell.includes('<span>Song</span>'));
});

test('expand-row colspan always equals the header column count', () => {
  const api = loadClient(data);

  for (const view of ['group', 'flat']) {
    const head = api.recordHeadHtml(view);
    const ths = (head.match(/<th\b/g) || []).length;
    assert.equal(ths, api.recordCols(view).length);
    assert.equal(ths, api.recordColSpan(view));
  }
  assert.equal(api.recordColSpan('group'), 2);
  assert.equal(api.recordColSpan('flat'), 11);
  assert.equal(api.recordColSpan('unknown-view'), 11, '未知视图回落到平铺，不返回 undefined');
  assert.ok(api.recordHeadHtml('flat').includes('>曲目<'));
  assert.equal(api.GROUP_PER, 30);
  assert.equal(api.REC_PER, 60);

  const groups = api.buildGroups(rows, charts);
  const row = api.groupRowHtml(groups[0], 0, api.recordColSpan('group'));
  assert.ok(row.includes('colspan="2"'), '展开行用同一份列数');
  assert.ok(row.includes('data-record="0"'));
  assert.ok(row.includes('class="diff-cells"'));
  assert.equal((row.match(/class="diff-cell[ "]/g) || []).length, 3, '三格都要有（没打过的也占一格）');
});

test('group detail lists only the difficulties actually played, each with a drill link', () => {
  const api = loadClient(data);
  const groups = api.buildGroups(rows, charts);
  const one = groups.find((g) => [1, 2, 3].filter((d) => g.cells[d].n > 0).length === 1);
  const three = groups.find((g) => [1, 2, 3].every((d) => g.cells[d].n > 0));
  assert.ok(one && three);

  const oneHtml = api.groupDetail(one);
  assert.equal((oneHtml.match(/data-chart="/g) || []).length, 1);
  assert.ok(oneHtml.includes('data-chart="' + one.sid + '_' + [1, 2, 3].find((d) => one.cells[d].n) + '"'));

  const threeHtml = api.groupDetail(three);
  assert.equal((threeHtml.match(/data-chart="/g) || []).length, 3);
  for (const d of [1, 2, 3]) assert.ok(threeHtml.includes('data-chart="' + three.sid + '_' + d + '"'));
  for (const label of ['定数', '最佳达成率', '最佳单曲值', '局数', '首次日', '最近日', '在 best60']) {
    assert.ok(threeHtml.includes('>' + label + '<'), label);
  }
});

test('group view does not need the new payload fields (old reports stay readable)', () => {
  const api = loadClient(data);
  // 只有 18 个元素的旧记录 + 没有 c 的 songs + 没有谱面表
  const oldRows = rows.map((r) => r.slice(0, 18));
  const oldData = { songs: { [raw[0].sid]: { t: raw[0].title, g: '' } }, recs: oldRows, charts: [], daily: [], meta: { gens: [] } };
  const oldApi = loadClient(oldData);
  const groups = oldApi.buildGroups(oldRows, new Map());
  assert.equal(groups.length, 309);
  const g = groups[0];
  assert.equal(g.cells[1].in, null, '没有谱面数据时 in 未知而不是 false');
  const played = [1, 2, 3].find((d) => g.cells[d].n > 0);
  assert.ok(Number.isFinite(g.cells[played].br), '没有谱面表时退回用记录自己算最佳达成率');
  assert.match(oldApi.coverHtml(g.sid), /cover-empty/);
  assert.equal(oldApi.groupDetail(g).includes('data-chart="'), true);
});
