// 主题化导出：调色板展开、chart/poster 的 --theme CLI、构建期导出扫描。
//
// 这里要 spawn 真正的 chart.mjs / poster.mjs（--svg-only，不起浏览器），所以先落一份
// 合成快照到临时目录：不依赖本机 data/records.json（那是 .gitignore 里的本机数据）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_THEME, THEMES, themeList, themePalette } from '../lib/report-themes.mjs';
import { hasExport, scanExports } from '../lib/report-exports.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKENS = ['bg', 'paper', 'surface', 'hair', 'ink', 'ink3', 'accent', 'glow'];

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 一份够画满所有面板的小快照：3 个月 / 6 个游玩日 / 12 首 / 带 judgeErrors（判定延迟面板）
function makeFixture() {
  const dir = tmpDir('yyj-theme-fixture-');
  const days = ['2026-06-03', '2026-06-12', '2026-07-01', '2026-07-20', '2026-08-05', '2026-08-19'];
  const songs = Array.from({ length: 12 }, (_, i) => ({
    sid: String(20000000 + i),
    title: 'Test Song ' + String.fromCharCode(65 + i),
    lv: [6.5, 7, 8, 9, 9.5, 10, 10.2, 10.4, 10.5, 10.7, 10.9, 10.2][i],
  }));
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const recs = [];
  for (const day of days) {
    const base = Date.parse(day + 'T12:00:00+08:00') / 1000;
    songs.forEach((s, si) => {
      for (let p = 0; p < 2 + (si % 3); p++) {
        const sc = Math.round(880000 + rnd() * 130000);
        recs.push({
          t: Math.round(base) + p * 3600 + si * 180,
          sid: s.sid, d: (si % 3) + 1, lv: s.lv, sc,
          rate: Math.round((sc / 1000000) * 10000) / 100,
          g: sc >= 1000000 ? 9 : sc >= 980000 ? 8 : sc >= 950000 ? 7 : sc >= 900000 ? 6 : 5,
          name: s.title, title: s.title, artist: 'Artist', scope: 'common', scopeNow: 'common',
          scopeSrc: 'tag', guessScope: 'common', ex: 0, notes: 600 + si * 20, len: 110 + si,
          jud: { p: 400 + si, g: 60, gd: 12, po: 2, ms: 1 },
          fast: 10, slow: 6, combo: 500 + si, marker: 1001,
          err: [-14 + (si % 7), -6, 2, -9, 5, -3],
        });
      }
    });
  }
  const file = path.join(dir, 'records.json');
  fs.writeFileSync(file, JSON.stringify(recs));
  return { dir, file };
}

function run(script, args) {
  return spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { YYJ_STATE_DIR: path.join(os.tmpdir(), 'yyj-theme-nostate') }),
    timeout: 120000,
  });
}

let fixture;   // spawn 一次就够，各 test 共用（node --test 同文件内串行）
function getFixture() {
  if (!fixture) fixture = makeFixture();
  return fixture;
}

test('themePalette: jubeat 的 bg、未知 id 回落、8 个 token 都不为空', () => {
  const jubeat = themePalette('jubeat');
  assert.equal(jubeat.id, 'jubeat');
  assert.equal(jubeat.bg, '#070f20');
  assert.equal(jubeat.dark, true);
  assert.equal(jubeat.label, '初代');

  const fallback = themePalette('nope');
  assert.equal(fallback.id, DEFAULT_THEME, '未知 id 回落到 DEFAULT_THEME');
  assert.deepEqual(fallback, themePalette(DEFAULT_THEME));

  for (const theme of THEMES) {
    const p = themePalette(theme.id);
    assert.equal(p.id, theme.id);
    assert.equal(p.dark, !!theme.dark);
    for (const token of TOKENS) {
      assert.match(p[token], /^#[0-9a-f]{6}$/, theme.id + ' 的 ' + token + ' 应该是 #rrggbb');
    }
  }
  // 14 套主题：id 不重复、label 不为空
  const list = themeList();
  assert.equal(list.length, THEMES.length);
  assert.equal(new Set(list.map((t) => t.id)).size, list.length);
  for (const t of list) assert.ok(t.label && t.label.length);
});

test('chart.mjs --theme：浅色主题 saucer 的出图带自己的底色和字色', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-chart-');
  const r = run('chart.mjs', ['--data', file, '--out', out, '--theme', 'saucer', '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'jubility-curve-saucer.svg'), 'utf8');
  const saucer = themePalette('saucer');
  assert.ok(svg.includes(saucer.bg), 'SVG 里应有 saucer 的底色 ' + saucer.bg);
  assert.ok(svg.includes(saucer.ink), 'SVG 里应有 saucer 的文字色 ' + saucer.ink);
  assert.ok(svg.includes('2400'), '看板宽度还是 2400');
});

test('chart.mjs --theme：深色主题 beyond 的出图是深底浅字', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-chart-dark-');
  const r = run('chart.mjs', ['--data', file, '--out', out, '--theme', 'beyond', '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const svg = fs.readFileSync(path.join(out, 'jubility-curve-beyond.svg'), 'utf8');
  const beyond = themePalette('beyond');
  assert.equal(beyond.dark, true);
  assert.ok(svg.includes(beyond.bg), 'SVG 里应有 beyond 的底色 ' + beyond.bg);
  assert.ok(svg.includes(beyond.ink), 'SVG 里应有 beyond 的文字色 ' + beyond.ink);
  // 深色主题下不能再出现旧浅色那套「白纸黑字」
  assert.ok(!svg.includes('#edf2fa'), '深色主题不该混进旧的浅色底 #edf2fa');
  assert.ok(!svg.includes('#15223c'), '深色主题不该混进旧的墨色 #15223c');
});

test('poster.mjs --theme：saucer / beyond 同上（1080 宽长图）', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-poster-');
  for (const id of ['saucer', 'beyond']) {
    const r = run('poster.mjs', ['--data', file, '--out', out, '--theme', id, '--svg-only']);
    assert.equal(r.status, 0, r.stderr);
    const svg = fs.readFileSync(path.join(out, 'mobile-poster-' + id + '.svg'), 'utf8');
    const p = themePalette(id);
    assert.ok(svg.includes(p.bg), id + ' 的底色应该出现在长图里');
    assert.ok(svg.includes(p.ink), id + ' 的文字色应该出现在长图里');
    assert.ok(svg.includes('1080'), '长图宽度还是 1080');
  }
});

test('不带 --theme 时输出文件名与配色都不变', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-default-');
  const chart = run('chart.mjs', ['--data', file, '--out', out, '--svg-only']);
  assert.equal(chart.status, 0, chart.stderr);
  const poster = run('poster.mjs', ['--data', file, '--out', out, '--svg-only']);
  assert.equal(poster.status, 0, poster.stderr);

  assert.ok(fs.existsSync(path.join(out, 'jubility-curve.svg')));
  assert.ok(fs.existsSync(path.join(out, 'mobile-poster.svg')));
  for (const stale of ['jubility-curve-jubeat.svg', 'mobile-poster-saucer.svg']) {
    assert.ok(!fs.existsSync(path.join(out, stale)), '不该冒出主题后缀的文件：' + stale);
  }
  // 默认配色还是改造前那套浅色
  const svg = fs.readFileSync(path.join(out, 'jubility-curve.svg'), 'utf8');
  assert.ok(svg.includes('#edf2fa'), '默认底色 #edf2fa');
  assert.ok(svg.includes('#15223c'), '默认墨色 #15223c');
  assert.ok(svg.includes('#101d38'), '默认英雄区 #101d38');
});

test('--theme 校验：未知 id 退出码非 0 并列出可选主题', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-bad-');
  for (const script of ['chart.mjs', 'poster.mjs']) {
    const r = run(script, ['--data', file, '--out', out, '--theme', 'nope', '--svg-only']);
    assert.notEqual(r.status, 0, script + ' 应该以非 0 退出');
    assert.match(r.stderr, /未知主题：nope/);
    for (const id of ['jubeat', 'saucer', 'beyond']) {
      assert.ok(r.stderr.includes(id), script + ' 的可选列表里应该有 ' + id);
    }
    assert.equal(fs.readdirSync(out).length, 0, '校验失败时不该写任何文件');
  }
});

test('--all-themes --svg-only：14 套主题各出一张，走同一条渲染管线', () => {
  const { file } = getFixture();
  const out = tmpDir('yyj-theme-all-');
  const r = run('chart.mjs', ['--data', file, '--out', out, '--all-themes', '--svg-only']);
  assert.equal(r.status, 0, r.stderr);
  const names = fs.readdirSync(out).filter((n) => n.endsWith('.svg')).sort();
  assert.deepEqual(names, THEMES.map((t) => 'jubility-curve-' + t.id + '.svg').sort());
  for (const theme of THEMES) {
    const svg = fs.readFileSync(path.join(out, 'jubility-curve-' + theme.id + '.svg'), 'utf8');
    assert.ok(svg.includes(themePalette(theme.id).bg), theme.id + ' 的底色没落到 SVG 里');
  }
});

test('scanExports: out/ → { chart, poster } 的映射（png 优先 + _default 兜底）', () => {
  const dir = tmpDir('yyj-exports-');
  for (const name of ['jubility-curve.png', 'jubility-curve-jubeat.png', 'jubility-curve-saucer.svg',
    'mobile-poster.png', 'mobile-poster-jubeat.png', 'jubility-curve-jubeat.bak.png', 'unrelated.png']) {
    fs.writeFileSync(path.join(dir, name), 'x');
  }
  const map = scanExports(dir);
  assert.deepEqual(map.chart, {
    jubeat: 'jubility-curve-jubeat.png',
    saucer: 'jubility-curve-saucer.svg',
    _default: 'jubility-curve.png',
  });
  assert.deepEqual(map.poster, { jubeat: 'mobile-poster-jubeat.png', _default: 'mobile-poster.png' });
  assert.equal(hasExport(map.chart, dir), true);
  assert.equal(hasExport(map.poster, dir), true);

  // 空目录：只留约定文件名的 _default，hasExport 判 false（页面就不显示「图表」那一组）
  const empty = tmpDir('yyj-exports-empty-');
  const none = scanExports(empty);
  assert.deepEqual(none.chart, { _default: 'jubility-curve.png' });
  assert.deepEqual(none.poster, { _default: 'mobile-poster.png' });
  assert.equal(hasExport(none.chart, empty), false);
  assert.equal(hasExport(none.poster, empty), false);
  assert.deepEqual(scanExports(path.join(empty, 'not-created')), none, '目录不存在也不能抛');

  // 只有主题图、没有默认图：_default 退回约定名，但 hasExport 仍为 true
  const themed = tmpDir('yyj-exports-themed-');
  fs.writeFileSync(path.join(themed, 'mobile-poster-clan.svg'), 'x');
  const only = scanExports(themed);
  assert.equal(only.poster._default, 'mobile-poster.png');
  assert.equal(hasExport(only.poster, themed), true);
});
