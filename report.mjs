// 游玩 & jubility 透视板生成器
//
// 一份快照进，一个自包含的网页出（out/report.html），双击就能看，不联网、不需要服务器、
// 不依赖任何前端库。页面里四个区：
//   概览      —— 看图 + 自动生成的结论要点 + 最近的成绩刷新
//   游玩透视  —— 行/列/度量随便换的透视表，外加时段、星期、成绩段、重复度分布
//    jubility 透视 —— best60 两个池子逐槽拆解、结构占比、门槛与候选、边际收益、目标规划、进出榜历史
//   谱面库 / 明细 —— 每张谱面的个人最佳（含与同定数水平的差、潜力），以及 1000+ 条原始记录
//
// 同时导出 Excel/Numbers 直接能开的 CSV 和一份人读的 SUMMARY.md 到 out/pivot/。
//
// 用法：
//   node report.mjs                 生成 out/report.html + out/pivot/*
//   node report.mjs --data <快照>   换一份快照
//   node report.mjs --no-open       不自动打开浏览器
//   node report.mjs --csv-only      只导 CSV / MD，不生成网页
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fontFaceCss, fontSummary, hasJapaneseKana } from './lib/fonts.mjs';
import { loadPlayer } from './lib/player.mjs';
import { DEFAULT_THEME, THEMES, reportThemeCss } from './lib/report-themes.mjs';
import {
  DIFF_NAME, GRADE_TABLE, TOP_N,
  loadMeta, normalize, buildModel, buildPivot, pivotToCsv, toCsv,
  sensitivity, lvBand,
} from './lib/model.mjs';

const HERE = import.meta.dirname;
const STATE_DIR = process.env.YYJ_STATE_DIR || path.join(HERE, 'data');
const DATA_FILE = path.join(STATE_DIR, 'records.json');
const OUT_DIR = path.join(HERE, 'out');
const PIVOT_DIR = path.join(OUT_DIR, 'pivot');
const OUT_HTML = path.join(OUT_DIR, 'report.html');

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const songText = (s) => hasJapaneseKana(s) ? '<span lang="ja">' + esc(s) + '</span>' : esc(s);
const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const f2 = (v) => (Math.round(v * 100) / 100).toFixed(2);
const intc = (v) => Math.round(v).toLocaleString('en-US');

function parseArgs(argv) {
  const o = { data: DATA_FILE, open: true, csvOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') o.data = argv[++i] || o.data;
    else if (a.startsWith('--data=')) o.data = a.slice(7);
    else if (a === '--no-open') o.open = false;
    else if (a === '--csv-only') o.csvOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法：node report.mjs [--data <快照>] [--no-open] [--csv-only]');
      process.exit(0);
    }
  }
  return o;
}

// ---------- 极简柱状图（内联 SVG，不引图表库） ----------
function barSvg(items, o = {}) {
  const w = o.w || 520;
  const h = o.h || 120;
  const n = items.length;
  const max = Math.max(...items.map((i) => i.v), 1);
  const bw = (w - 8) / n;
  const out = [`<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img">`];
  items.forEach((it, i) => {
    const bh = (it.v / max) * (h - 30);
    const x = 4 + i * bw;
    out.push(`<rect x="${(x + bw * 0.16).toFixed(1)}" y="${(h - 18 - bh).toFixed(1)}" width="${(bw * 0.68).toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${it.v === max ? 'var(--accent)' : 'var(--chart-muted)'}"/>`);
    if (n <= 12 || i % Math.ceil(n / 8) === 0) {
      var ta = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
      var tx = i === 0 ? 2 : i === n - 1 ? w - 2 : x + bw / 2;
      out.push(`<text x="${tx.toFixed(1)}" y="${h - 5}" font-size="10" fill="var(--ink3)" text-anchor="${ta}">${esc(it.k)}</text>`);
    }
    if (it.v === max && max > 0) {
      out.push(`<text x="${(x + bw / 2).toFixed(1)}" y="${(h - 22 - bh).toFixed(1)}" font-size="10.5" font-weight="700" fill="var(--accent)" text-anchor="middle">${it.v}</text>`);
    }
  });
  out.push(`<line x1="4" y1="${h - 17}" x2="${w - 4}" y2="${h - 17}" stroke="var(--hair)"/>`);
  out.push('</svg>');
  return out.join('');
}

// 横向条形（结构分解）
function breakdownHtml(list, { color = 'var(--primary)' } = {}) {
  const max = Math.max(...list.map((x) => x.sum), 1);
  return list.map((x) => `<div class="kv">
    <span class="lab" title="${esc(x.label)}">${esc(x.label)}</span>
    <span class="track"><i class="fill" style="width:${((x.sum / max) * 100).toFixed(1)}%;background:${color}"></i></span>
    <span class="val">${f1(x.sum)}<span class="muted"> · ${x.n} 张 (${f1(x.share)}%)</span></span>
  </div>`).join('');
}

function insights(m) {
  const daily = m.dayModel.daily;
  const out = [];
  const growth = daily.reduce((best, day) => day.delta > best.delta ? day : best);
  if (growth.delta > 0) {
    out.push(`<li>最大单日涨幅出现在 <a href="#detail" data-day="${growth.date}">${growth.date}</a>，` +
      `best60 <b>+${f1(growth.delta)}</b>，共打了 ${growth.plays} 局。</li>`);
  }
  const candidate = m.candidates[0];
  if (candidate) {
    out.push(`<li>最接近入榜的是 <b>${songText(candidate.title)} ${candidate.diffName}</b>，` +
      `还差 ${f1(candidate.gapToCutoff)} 单曲值，预计需要 ${f2(candidate.rateToEnter)}% 达成率。</li>`);
  }
  const top = m.best60[0];
  if (top) out.push(`<li>最高单曲值是 <b>${f1(top.rating)}</b>，来自 ${songText(top.title)} · ${DIFF_NAME[top.d]}。</li>`);
  if (m.delay.n) {
    const byDiff = Object.entries(m.delay.byDiff).filter(([, stat]) => stat);
    out.push(`<li>平均判定延迟 <b>${f1(m.delay.avg)} ms</b>（${m.delay.n} 局）。` +
      byDiff.map(([d, stat]) => `${DIFF_NAME[d]} ${f1(stat.avg)} ms（${stat.n} 局）`).join('、') + '。</li>');
  }
  const h = m.habits;
  out.push(`<li>共上机 <b>${h.sessions}</b> 次，每次游玩中位数 ${f1(h.medianSessionSongs)} 局，` +
    `用时中位数 ${f1(h.medianSessionMin)} 分钟。</li>`);
  return out.join('');
}

function trendSvg(daily) {
  const left = 70, right = 930, top = 24, bottom = 220;
  const min = Math.min(...daily.map((d) => d.total));
  const max = Math.max(...daily.map((d) => d.total));
  const rawStep = Math.max(1, (max - min) / 3, max * 0.01);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((m) => m >= rawStep);
  const lo = Math.max(0, Math.floor((min - step / 2) / step) * step);
  const hi = Math.ceil((max + step / 2) / step) * step;
  const x = (index) => daily.length === 1 ? (left + right) / 2 : left + (index / (daily.length - 1)) * (right - left);
  const y = (value) => bottom - ((value - lo) / (hi - lo)) * (bottom - top);
  const points = daily.map((d, index) => `${x(index).toFixed(2)} ${y(d.total).toFixed(2)}`).join(' L');
  const grid = [];
  for (let tick = lo; tick <= hi; tick += step) {
    grid.push(`<line x1="${left}" x2="${right}" y1="${y(tick)}" y2="${y(tick)}"/>`,
      `<text x="${left - 12}" y="${y(tick) + 4}" text-anchor="end">${intc(tick)}</text>`);
  }
  const labels = Array.from({ length: Math.min(6, daily.length) }, (_, i) => i);
  const dates = labels.map((i) => {
    const index = labels.length === 1 ? 0 : Math.round(i * (daily.length - 1) / (labels.length - 1));
    return `<text x="${x(index)}" y="249" text-anchor="middle">${daily[index].date.slice(5)}</text>`;
  }).join('');
  const targets = daily.map((d, index) => {
    const center = x(index);
    const start = index ? (x(index - 1) + center) / 2 : left - 10;
    const end = index < daily.length - 1 ? (x(index + 1) + center) / 2 : right + 10;
    const label = `${d.date} · best60 ${f1(d.total)} · ${d.plays} 局`;
    return `<a href="#detail" data-day="${d.date}" aria-label="${label}">
      <title>${label}</title><rect class="trend-hit" x="${start}" y="0" width="${end - start}" height="230"/>
      <circle class="trend-dot${index === daily.length - 1 || daily.length <= 12 ? ' visible' : ''}" cx="${center}" cy="${y(d.total)}" r="4.5"/>
    </a>`;
  }).join('');
  return `<div class="trend-scroll"><svg class="trend" viewBox="0 0 970 260" aria-label="best60 逐日趋势">
    <defs><linearGradient id="report-trend-fill" x2="0" y2="1"><stop stop-color="var(--glow)" stop-opacity=".34"/><stop offset="1" stop-color="var(--glow)" stop-opacity=".025"/></linearGradient></defs>
    <g class="trend-grid">${grid.join('')}${dates}</g>
    ${daily.length > 1 ? `<path fill="url(#report-trend-fill)" d="M${points} L${right} ${bottom} H${left} Z"/>` : ''}
    <path class="trend-line" d="M${points}"/>${targets}</svg></div>`;
}

// ---------- 组装页面 ----------
function buildPayload(m, meta) {
  const songs = {};
  for (const r of m.rows) {
    if (!songs[r.sid]) songs[r.sid] = { t: r.title, g: r.gen || '' };
  }
  const recs = m.rows.map((r) => [
    r.t, r.sid, r.d, r.lv, r.rate, r.sc, r.g, r.rating,
    r.scope === 'pick' ? 1 : 0, r.fc ? 1 : 0, r.delay, r.hard ? 1 : 0,
    r.exc ? 1 : 0, r.combo, r.easy ? 1 : 0, r.slow, r.fast,
    { jud: r.jud, notes: r.notes, duration: r.len, off: r.offRate, miss: r.missRate,
      comboRate: r.comboRate, nps: r.nps, ex: r.ex, pb: m.dayModel.best.get(r.chart) === r },
  ]);
  const charts = m.chartTable.map((c) => ({
    sid: c.sid, d: c.d, lv: c.lv,
    br: c.bestRate, bR: c.bestRating, bS: c.bestScore, gr: c.bestGrade,
    p: c.plays, vp: c.validPlays, in: c.inBest60,
    cut: c.cutoff, gap: c.gapToCutoff, rte: c.rateToEnter,
    sens: c.sens, bench: c.benchRate, bg: c.benchGap, pot: c.potential,
    f: c.firstDate, l: c.lastDate, ids: c.inDays, rk: c.rank,
  }));
  // 结构分解只留统计值，别把整组谱面对象也塞进页面
  const slimBreakdowns = {};
  for (const [k, list] of Object.entries(m.breakdowns)) {
    slimBreakdowns[k] = list.map((x) => ({
      key: x.key, label: x.label, n: x.n, sum: x.sum, share: x.share, avg: x.avg, avgRate: x.avgRate, avgLv: x.avgLv,
    }));
  }
  const gens = [...new Set(m.rows.map((r) => r.gen || '未分类'))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      fetchedAt: meta.fetchedAt || '',
      records: m.rows.length,
      charts: m.chartTable.length,
      days: m.dayModel.daily.length,
      first: m.dayModel.daily[0].date,
      last: m.dayModel.daily.at(-1).date,
      total: m.currentTotal,
      gens,
    },
    songs, recs, charts,
    churn: m.dayModel.churn,
    habits: m.habits,
    breakdowns: slimBreakdowns,
    weakness: m.weakness,
    check: { plays: m.rows.length, charts: m.chartTable.length, best60: m.best60.length },
    daily: m.dayModel.daily.map(({ date, total, delta, commonTotal, pickTotal, entered, exited, newCharts, refreshed }) =>
      ({ date, total, delta, commonTotal, pickTotal, entered, exited, newCharts, refreshed })),
  };
}

function best60Table(list, title, note) {
  const total = list.reduce((s, c) => s + c.rating, 0);
  const rows = list.map((c, i) => {
    const share = total ? (c.rating / total) * 100 : 0;
    return `<tr>
      <td class="n muted">${i + 1}</td>
      <td class="name">${songText(c.title)}</td>
      <td><span class="diff-${DIFF_NAME[c.d]}">${DIFF_NAME[c.d]}</span></td>
      <td class="n">${c.lv}</td>
      <td class="n">${f2(c.rate)}</td>
      <td class="n"><b>${f1(c.rating)}</b></td>
      <td class="n">${f2(share)}%</td>
      <td class="n">${f2(sensitivity(c.lv))}</td>
    </tr>`;
  }).join('');
  return `<div class="card">
    <h2>${esc(title)} <span class="muted" style="font-size:13px;font-weight:400">合计 ${f1(total)}</span></h2>
    <p class="hint">${note}</p>
    <div class="scroll tall"><table>
      <thead><tr><th class="n">#</th><th>曲目</th><th>难度</th><th class="n">定数</th><th class="n">达成率</th><th class="n">单曲值</th><th class="n">占比</th><th class="n">+1% 收益</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </div>`;
}

function renderHtml(m, meta, opts) {
  const d = m.dayModel.daily;
  const last = d.at(-1);
  const first = d[0];
  const player = m.player || { name: '音游街玩家', initials: '街', avatar: '' };
  const cand = m.candidates.slice(0, 15);
  const marginal = m.marginal.slice(0, 15);
  const weakness = m.weakness;
  const habits = m.habits;
  const replay = m.replay;
  const hours = Array.from({ length: 24 }, (_, h) => ({ k: h + '时', v: m.rows.filter((r) => r.hour === h).length }));
  const dows = ['日', '一', '二', '三', '四', '五', '六'].map((n, i) => ({ k: '周' + n, v: m.rows.filter((r) => r.dow === i).length }));
  const grades = GRADE_TABLE.map((g) => ({ k: g.code, v: m.rows.filter((r) => r.sc >= g.min && r.sc <= g.max).length }));
  const kpi = [
    { cls: 'deep', k: 'COMMON', v: f1(last.commonTotal), n: m.best60Common.length + ' / ' + TOP_N + ' 张' + (m.best60Common.length === TOP_N ? ' · 门槛 ' + f1(last.cutoffCommon) : '') },
    { cls: 'green', k: 'PICK UP', v: f1(last.pickTotal), n: m.best60Pick.length + ' / ' + TOP_N + ' 张' + (m.best60Pick.length === TOP_N ? ' · 门槛 ' + f1(last.cutoffPick) : '') },
    m.delay.n
      ? { cls: 'deep', k: '平均判定延迟', v: (m.delay.avg >= 0 ? '+' : '') + f1(m.delay.avg), unit: 'ms', n: m.delay.n + ' 局有值 · 负值为偏早' }
      : { cls: 'green', k: '榜内平均达成率', v: last.members ? f2(last.avgRate) : '—', unit: last.members ? '%' : '', n: last.members + ' 张榜内谱面' },
  ].filter(Boolean).map((c) => `<div class="kpi ${c.cls}"><div class="k">${esc(c.k)}</div>
      <div class="v">${c.v}${c.unit ? '<em>' + c.unit + '</em>' : ''}</div><div class="n">${c.n}</div></div>`).join('');

  const recentRows = [...m.dayModel.best.values()].sort((a, b) => b.t - a.t).slice(0, 8).map((r) => {
    return `<tr><td><a href="#detail" data-day="${r.date}">${r.date}</a></td><td class="name"><a href="#detail" data-chart="${esc(r.chart)}">${songText(r.title)}</a></td>
      <td><span class="diff-${DIFF_NAME[r.d]}">${DIFF_NAME[r.d]}</span></td>
      <td class="n">${r.valid ? f2(r.rate) + '%' : '—'}</td>
      <td class="n">${f1(r.rating)}</td></tr>`;
  }).join('');

  const churnRows = m.dayModel.churn.slice(-12).reverse().map((c) => `<tr>
      <td>${c.date}</td>
      <td class="name">${c.enteredNames.length ? esc(c.enteredNames.join('、')) : '<span class="muted">—</span>'}</td>
      <td class="name">${c.exitedNames.length ? esc(c.exitedNames.join('、')) : '<span class="muted">—</span>'}</td>
    </tr>`).join('');

  const weakRows = weakness.map((w) => `<div class="kv">
      <span class="lab">${esc(w.cn)}</span>
      <span class="track"><i class="fill" style="width:${Math.min(100, (Math.abs(w.diff) / 3) * 100).toFixed(0)}%;background:${w.diff >= 0 ? 'var(--green)' : 'var(--red)'}"></i></span>
      <span class="val" style="color:${w.diff >= 0 ? 'var(--green)' : 'var(--red)'}">${w.diff >= 0 ? '+' : ''}${f2(w.diff)}</span>
    </div>`).join('');

  const candRows = cand.map((c) => `<tr>
      <td class="name">${songText(c.title)}</td>
      <td><span class="diff-${c.diffName}">${c.diffName}</span></td>
      <td class="n">${c.lv}</td>
      <td class="n">${f1(c.bestRating)}</td>
      <td class="n"><span class="tag w">+${f2(c.gapToCutoff)}</span></td>
      <td class="n">${f2(c.rateToEnter)}%</td>
      <td class="n">${c.bestRate ? f2(c.bestRate) + '%' : '<span class="muted">0 分</span>'}</td>
    </tr>`).join('');

  const marginalRows = marginal.map((c) => `<tr>
      <td class="name">${songText(c.title)}</td>
      <td><span class="diff-${c.diffName}">${c.diffName}</span></td>
      <td class="n">${c.lv}</td>
      <td class="n">${f2(c.bestRate)}%</td>
      <td class="n"><b>${f2(c.value1pct)}</b></td>
    </tr>`).join('');

  const css = fs.readFileSync(path.join(HERE, 'lib', 'report.css'), 'utf8');
  const themeControl = fs.readFileSync(path.join(HERE, 'lib', 'report-theme-control.js'), 'utf8');
  const themeLabels = Object.fromEntries(THEMES.map(({ id, label }) => [id, label]));
  const client = fs.readFileSync(path.join(HERE, 'lib', 'report-client.js'), 'utf8');
  const compare = fs.readFileSync(path.join(HERE, 'lib', 'report-compare.js'), 'utf8');
  const data = JSON.stringify(buildPayload(m, meta)).replace(/</g, '\\u003c');

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="${DEFAULT_THEME}"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>音游街 · ${esc(player.name)} · 游玩报告</title>
<style>${reportThemeCss()}\n${css}</style>
<style id="embedded-fonts"></style>
<script data-themes="${esc(JSON.stringify(themeLabels))}">${themeControl}</script>
</head><body>
<div class="wrap">

  <div class="app-toolbar">
    <div class="report-brand"><span class="brand-mark" aria-hidden="true"></span><span>音游街 <small>音乐魔方</small></span></div>
    <div class="toolbar-actions">
      <details class="download-menu" id="report-downloads">
        <summary class="btn">导出</summary>
        <div class="download-list">
          ${opts.chartFile ? `<a href="${opts.chartFile}" target="_blank" rel="noreferrer">横版看板</a>` : ''}
          ${opts.posterFile ? `<a href="${opts.posterFile}" target="_blank" rel="noreferrer">手机长图</a>` : ''}
          <a href="pivot/plays.csv" download>明细 CSV</a>
          <a href="pivot/charts.csv" download>谱面 CSV</a>
          <a href="pivot/best60.csv" download>best60 CSV</a>
          <a href="pivot/SUMMARY.md" target="_blank" rel="noreferrer">文字摘要</a>
        </div>
      </details>
      <button type="button" class="btn theme-trigger" id="theme-open" aria-haspopup="dialog" aria-controls="theme-picker">
        <span class="theme-dot" aria-hidden="true"></span><span>主题 <b id="theme-current">${themeLabels[DEFAULT_THEME]}</b></span>
      </button>
    </div>
  </div>

  <header class="masthead">
    <div>
      <div class="player-strip">
        ${player.avatar
          ? `<img class="player-avatar" src="${player.avatar}" alt="${esc(player.name)} 的头像">`
          : `<span class="player-avatar" aria-hidden="true">${esc(player.initials || '街')}</span>`}
        <div class="player-meta"><small>玩家</small><strong>${esc(player.name)}</strong></div>
      </div>
      <h1>游玩报告</h1>
      <div class="period">${first.date} — ${last.date}</div>
      <div class="sub">${intc(m.rows.length)} 次游玩 · ${m.chartTable.length} 张谱面 · ${new Set(m.rows.map((r) => r.sid)).size} 首曲目 · ${d.length} 个游玩日</div>
    </div>
    <div class="hero-score">
      <span>best60 合计</span><strong>${f1(last.total)}</strong>
      <span>较首日 <b>${last.total >= first.total ? '+' : ''}${f1(last.total - first.total)}</b></span>
    </div>
  </header>

  <div class="kpis">${kpi}</div>

  <nav class="tabs">
    <button data-tab="overview" aria-selected="true">概览</button>
    <button data-tab="play" aria-selected="false">游玩透视</button>
    <button data-tab="jubility" aria-selected="false">jubility 透视</button>
    <button data-tab="compare" aria-selected="false">进步与对比</button>
    <button data-tab="library" aria-selected="false">谱面库</button>
    <button data-tab="detail" aria-selected="false">明细记录</button>
  </nav>

  <!-- ============ 概览 ============ -->
  <section class="panel on" id="tab-overview">
    <div class="card">
      <div class="trend-header">
        <div>
          <h2>best60 趋势</h2>
          <p class="hint">点选曲线上的日期，查看当天记录。</p>
        </div>
        <form id="trend-date" class="trend-date">
          <select aria-label="选择游玩日">${d.slice().reverse().map((day) => `<option value="${day.date}">${day.date}</option>`).join('')}</select>
          <button class="btn" type="submit">查看当日</button>
        </form>
      </div>
      ${trendSvg(d)}
    </div>
    <div class="grid2">
      <div class="card">
        <h2>关键数据</h2>
        <ul class="bullets">${insights(m)}</ul>
      </div>
      <div class="card">
        <h2>近期个人最佳</h2>
        ${recentRows ? `<div class="scroll"><table>
          <thead><tr><th>日期</th><th>曲目</th><th>难度</th><th class="n">达成率</th><th class="n">单曲值</th></tr></thead>
          <tbody>${recentRows}</tbody>
        </table></div>` : '<p class="note">当前快照暂无有效成绩。</p>'}
      </div>
    </div>
  </section>

  <!-- ============ 游玩透视 ============ -->
  <section class="panel" id="tab-play">
    <div class="card">
      <h2>透视表</h2>
      <p class="hint">点击单元格或行列合计可查看对应记录。日期、难度、分类、世代和关键词在透视与明细中共用。</p>
      <div class="controls">
        <label class="f">行 <select id="pv-row"></select></label>
        <label class="f">列 <select id="pv-col"></select></label>
        <label class="f">度量 <select id="pv-meas"></select></label>
        <span class="sep"></span>
        <label class="f">从 <input type="date" id="f-from"></label>
        <label class="f">到 <input type="date" id="f-to"></label>
        <label class="f">世代 <select id="f-gen"></select></label>
        <label class="f">搜 <input type="search" id="f-q" placeholder="曲名 / 难度 / 世代" size="22"></label>
      </div>
      <div class="controls">
        <button class="chip" data-diff="1" aria-pressed="false">BASIC</button>
        <button class="chip" data-diff="2" aria-pressed="false">ADVANCED</button>
        <button class="chip" data-diff="3" aria-pressed="false">EXTREME</button>
        <span class="sep"></span>
        <button class="chip" data-scope="0" aria-pressed="false">COMMON</button>
        <button class="chip" data-scope="1" aria-pressed="false">PICK UP</button>
        <span class="sep"></span>
        <button class="chip" data-preset="month,diff,plays">月 × 难度</button>
        <button class="chip" data-preset="lvBand,grade,plays">定数段 × 成绩段</button>
        <button class="chip" data-preset="gen,diff,avgRate">世代 × 难度（平均达成率）</button>
        <button class="chip" data-preset="hour,dow,plays">时段 × 星期</button>
        <button class="chip" data-preset="diff,grade,maxRating">难度 × 成绩段（最佳单曲值）</button>
      </div>
      <div id="pv-summary" class="note"></div>
      <div class="scroll" id="pv-out"></div>
    </div>

    <div class="grid4">
      <div class="card"><h2>时段分布</h2><p class="hint">按小时（UTC+8）</p>${barSvg(hours, { w: 320, h: 120 })}</div>
      <div class="card"><h2>星期分布</h2><p class="hint">按星期统计局数</p>${barSvg(dows, { w: 320, h: 120 })}</div>
      <div class="card"><h2>成绩段分布</h2><p class="hint">按分数划分成绩段</p>${barSvg(grades, { w: 320, h: 120 })}</div>
      <div class="card"><h2>重复游玩</h2><p class="hint">同一张谱面打了多少次</p>${barSvg(replay.distribution.slice(0, 10).map((x) => ({ k: x.times + '次', v: x.n })), { w: 320, h: 120 })}</div>
    </div>

    <div class="card">
      <h2>逐日一览</h2>
      <p class="hint">每个游玩日一行：局数、有效局、HARD/FC/EXC 局数、新谱面、刷新数、入榜门槛、best60 合计与增量、平均达成率${m.delay.n ? '，以及当天的平均判定延迟（负值＝判定偏早；这个字段只有部分日子的局有，没数据的日子显示 —）' : '（这份快照没有判定延迟数据，重新抓一次才会有）'}。</p>
      <div class="scroll" style="max-height:460px"><table>
        <thead><tr><th>游玩日</th><th class="n">局数</th><th class="n">有效</th>${m.modes.hasData ? '<th class="n">HARD</th><th class="n">FC</th><th class="n">EXC</th>' : ''}<th class="n">新谱面</th><th class="n">刷新 PB</th>
        <th class="n">榜内最低</th><th class="n">best60</th><th class="n">增量</th><th class="n">平均达成率</th>${m.delay.n ? '<th class="n">判定延迟 ms（负=早）</th>' : ''}</tr></thead>
        <tbody>${m.dayModel.daily.slice().reverse().map((d) => `<tr>
          <td><a href="#detail" data-day="${d.date}">${d.date}</a></td><td class="n">${d.plays}</td><td class="n">${d.validPlays}</td>
          ${m.modes.hasData ? `<td class="n">${d.hardPlays || ''}</td><td class="n">${d.fcPlays || ''}</td><td class="n">${d.excPlays || ''}</td>` : ''}
          <td class="n">${d.newCharts}</td><td class="n">${d.refreshed}</td>
          <td class="n">${d.members ? f1(d.cutoff) : '—'}</td><td class="n"><b>${f1(d.total)}</b></td>
          <td class="n">${d.delta > 0 ? '+' : ''}${f1(d.delta)}</td><td class="n">${d.validPlays ? f2(d.dayAvgRate) + '%' : '—'}</td>
          ${m.delay.n ? `<td class="n">${d.delayAvg == null ? '<span class="muted">—</span>' : f1(d.delayAvg)}</td>` : ''}
        </tr>`).join('')}</tbody>
      </table></div>
    </div>

    ${m.quality.n ? `<div class="card">
      <h2>判定质量</h2>
      <p class="hint">从每局的 perfect / great / good / poor / miss 算出来的：非 PERFECT 率越低越准，MISS 率是断谱比例，连击率＝最大连击 ÷ 物量，密度＝物量 ÷ 曲长。</p>
      <div class="grid4">
        <div class="kpi"><div class="k">非 PERFECT 率</div><div class="v">${f2(m.quality.offRate * 100)}<em>%</em></div><div class="n">${m.quality.n} 局有判定数据</div></div>
        <div class="kpi"><div class="k">MISS 率</div><div class="v">${f2(m.quality.missRate * 100)}<em>%</em></div><div class="n">断谱占比</div></div>
        <div class="kpi"><div class="k">连击率</div><div class="v">${f2(m.quality.comboRate * 100)}<em>%</em></div><div class="n">最大连击 ÷ 物量</div></div>
        <div class="kpi"><div class="k">平均密度</div><div class="v">${f2(m.quality.nps)}<em>物量/秒</em></div><div class="n">FAST/SLOW ${m.quality.fastBias > 0 ? '偏早' : '偏晚'} ${f2(Math.abs(m.quality.fastBias) * 100)}%</div></div>
      </div>
      <h3>按定数段</h3>
      <div class="scroll" style="max-height:none"><table>
        <thead><tr><th>定数段</th><th class="n">局数</th><th class="n">非 PERFECT 率</th><th class="n">MISS 率</th><th class="n">连击率</th><th class="n">平均达成率</th></tr></thead>
        <tbody>${['≤7', '8 – 8.9', '9 – 9.9', '≥10'].map((bandKey) => {
          const rs = m.rows.filter((r) => lvBand(r.lv) === bandKey && r.offRate != null);
          if (!rs.length) return '';
          const avg = (f) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
          return `<tr><td>${bandKey}</td><td class="n">${rs.length}</td>
            <td class="n">${f2(avg((r) => r.offRate) * 100)}%</td>
            <td class="n">${f2(avg((r) => r.missRate) * 100)}%</td>
            <td class="n">${f2(avg((r) => r.comboRate || 0) * 100)}%</td>
            <td class="n">${f2(avg((r) => r.rate))}%</td></tr>`;
        }).join('')}</tbody>
      </table></div>
      ${m.delay.n ? `<h3>抢拍检查</h3>
      <p class="hint" style="margin-bottom:10px">负值＝判定偏早（抢拍）。把 <b>−3 ms 以下</b>算明显抢拍、<b>+3 ms 以上</b>算明显拖拍：
        这份快照里 <b>${f1(m.delay.earlyShare)}%</b> 的局在抢拍、<b>${f1(m.delay.lateShare)}%</b> 在拖拍，
        整体 <b>${m.delay.avg >= 0 ? '+' : ''}${f1(m.delay.avg)} ms</b>${m.delay.byDiff[3] && m.delay.byDiff[3].avg < -6 ? '，而且难度越高抢得越早（EXTREME ' + f1(m.delay.byDiff[3].avg) + ' ms）' : ''}。</p>
      <div class="scroll" style="max-height:none"><table>
        <thead><tr><th>游玩日</th><th class="n">BASIC</th><th class="n">ADVANCED</th><th class="n">EXTREME</th><th class="n">全部</th><th class="n">局数</th></tr></thead>
        <tbody>${m.dayModel.daily.filter((d) => d.delayN > 0).slice().reverse().map((d) => {
          const cell = (x) => (x ? `${x.avg >= 0 ? '+' : ''}${f1(x.avg)}<span class="muted" style="font-size:11px"> (${x.n})</span>` : '<span class="muted">—</span>');
          return `<tr><td>${d.date}</td>
            <td class="n">${cell(d.delayByDiff && d.delayByDiff[1])}</td>
            <td class="n">${cell(d.delayByDiff && d.delayByDiff[2])}</td>
            <td class="n">${cell(d.delayByDiff && d.delayByDiff[3])}</td>
            <td class="n">${d.delayAvg >= 0 ? '+' : ''}${f1(d.delayAvg)}</td>
            <td class="n muted">${d.delayN}</td></tr>`;
        }).join('')}</tbody>
      </table></div>
      <p class="note">括号里是当天该难度有延迟数据的局数；样本只有一两局的格子别太当真。</p>` : ''}

      ${m.delay.n ? `<h3>判定延迟 × 难度</h3>
      <div class="scroll" style="max-height:none"><table>
        <thead><tr><th>难度</th><th class="n">局数</th><th class="n">平均延迟 ms</th><th class="n">非 PERFECT 率</th><th class="n">平均达成率</th></tr></thead>
        <tbody>${[1, 2, 3].map((dd) => {
          const rs = m.rows.filter((r) => r.d === dd && r.delay != null);
          if (!rs.length) return '';
          const av = (f) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
          return `<tr><td class="diff-${DIFF_NAME[dd]}">${DIFF_NAME[dd]}</td><td class="n">${rs.length}</td>
            <td class="n">${av((r) => r.delay) >= 0 ? '+' : ''}${f1(av((r) => r.delay))}</td>
            <td class="n">${f2(av((r) => r.offRate || 0) * 100)}%</td>
            <td class="n">${f2(av((r) => r.rate))}%</td></tr>`;
        }).join('')}</tbody>
      </table></div>
      <p class="note">负值＝判定偏早（抢拍）。定数越高越偏早，和「非 PERFECT 率」负相关 —— 越早按，判定越容易脏。</p>` : ''}
      <h3>最不准的谱面（按最佳一局算，至少 2 局）</h3>
      <div class="scroll" style="max-height:320px"><table>
        <thead><tr><th>曲目</th><th>难度</th><th class="n">定数</th><th class="n">非 PERFECT 率</th><th class="n">MISS 率</th><th class="n">达成率</th></tr></thead>
        <tbody>${m.chartTable.filter((c) => c.offRate != null && c.plays >= 2).sort((a, b) => b.offRate - a.offRate).slice(0, 10).map((c) => `<tr>
          <td class="name">${songText(c.title)}</td><td><span class="diff-${c.diffName}">${c.diffName}</span></td>
          <td class="n">${c.lv}</td><td class="n">${f2(c.offRate * 100)}%</td>
          <td class="n">${f2((c.missRate || 0) * 100)}%</td><td class="n">${f2(c.bestRate)}%</td></tr>`).join('')}</tbody>
      </table></div>
    </div>` : ''}

    <div class="card">
      <h2>上机习惯</h2>
      <p class="hint">会话切分：相邻两条记录间隔超过 30 分钟算新的一次上机。${m.rows.some((r) => r.fc) ? '本快照含 FC 标记，明细里会显示。' : '本快照没带 FC / 判定数据（重抓一次才会有）。'}</p>
      <div class="grid4">
        <div class="kpi"><div class="k">上机次数</div><div class="v">${habits.sessions}</div><div class="n">中位 ${f1(habits.medianSessionSongs)} 首 / ${f1(habits.medianSessionMin)} 分钟</div></div>
        <div class="kpi warm"><div class="k">单次最长</div><div class="v">${habits.maxSessionSongs}<em>首</em></div><div class="n">${f1(habits.maxSessionMin)} 分钟</div></div>
        <div class="kpi"><div class="k">游玩日</div><div class="v">${habits.days}<em>天</em></div><div class="n">跨度 ${habits.spanDays} 天 · 日均 ${f1(habits.playsPerDay)} 次</div></div>
        <div class="kpi green"><div class="k">重复谱面</div><div class="v">${replay.repeatCharts}<em>张</em></div><div class="n">只打过一次 ${replay.onceOnly} 张 · 最多 ${replay.maxReplay} 次</div></div>
      </div>
      <h3>打最多的谱面</h3>
      <div class="scroll" style="max-height:240px;display:inline-block;max-width:100%"><table class="compact">
        <thead><tr><th>曲目</th><th class="n">次数</th></tr></thead>
        <tbody>${replay.top.map((x) => `<tr><td class="name">${esc(x.name)}</td><td class="n">${x.times}</td></tr>`).join('')}</tbody>
      </table></div>
    </div>
  </section>

  <!-- ============ jubility 透视 ============ -->
  <section class="panel" id="tab-jubility">
    ${best60Table(m.dayModel.finalCommon, 'COMMON 前 30', '服务端口径：COMMON 分类里取最高的 30 张。')}
    ${best60Table(m.dayModel.finalPick, 'PICK UP 前 30', '解禁 I / 音乐魔方 / Ave.（2026-06-30 前）与解禁 II（之后）归到这一池。')}

    <div class="card">
      <h2>结构分解</h2>
      <p class="hint">60 个槽位的单曲值（合计 ${f1(last.total)}）按四个角度看：难度、定数段、世代、池子。</p>
      <div class="grid2">
        <div>
          <h3>按难度</h3>${breakdownHtml(m.breakdowns.diff)}
          <h3>按定数段</h3>${breakdownHtml(m.breakdowns.lvBand)}
        </div>
        <div>
          <h3>按世代</h3>${breakdownHtml(m.breakdowns.gen)}
          <h3>两个池子</h3>${breakdownHtml(m.breakdowns.scope, { color: 'var(--warm)' })}
        </div>
      </div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2>离入榜最近的谱面</h2>
        <p class="hint">按「还差多少单曲值」排序。达成率那一列是把差额折算回你需要打到的达成率。</p>
        <div class="scroll" style="max-height:460px"><table>
          <thead><tr><th>曲目</th><th>难度</th><th class="n">定数</th><th class="n">现在单曲值</th><th class="n">差入榜</th><th class="n">需要达成率</th><th class="n">现在达成率</th></tr></thead>
          <tbody>${candRows}</tbody>
        </table></div>
      </div>
      <div class="card">
        <h2>边际收益：+1% 达成率值多少</h2>
        <p class="hint">单曲值 = 定数 × 12.5 × 达成率 / 99。定数越高，同样多的达成率越值钱。</p>
        <div class="scroll" style="max-height:460px"><table>
          <thead><tr><th>曲目</th><th>难度</th><th class="n">定数</th><th class="n">现在达成率</th><th class="n">+1% 换</th></tr></thead>
          <tbody>${marginalRows}</tbody>
        </table></div>
      </div>
    </div>

    <div class="card">
      <h2>目标规划</h2>
      <p class="hint">两种模型：<b>同定数×难度基准</b>＝把每张谱面拉到你在「同定数 + 同难度」上的中位水平（乐观上限）；<b>每首 +N%</b>＝每张谱面只提固定百分点（保守）。按「单位工作量换到的 jubility」排序。</p>
      <div class="controls">
        <label class="f">目标合计 <input type="number" id="plan-target" step="10" min="0"></label>
        <label class="f">模型 <select id="plan-mode"><option value="bench">同定数×难度基准</option><option value="step">每首 +N%</option></select></label>
        <label class="f">每首提 <input type="number" id="plan-step" value="3" step="0.5" min="0.5" max="10"> %</label>
      </div>
      <div id="plan-out"></div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2>六维短板</h2>
        <p class="hint">先把「定数越高越难」抹平（减去同定数中位达成率），再看哪类谱面拖后腿。数值是「高特征组 − 低特征组」的平均差，单位是百分点；样本里 80% 以上的谱面 hold/handTrip 是 0，这两项只能当参考。</p>
        ${weakRows}
        <p class="note">接近 0 = 没有明显偏科；明显为负 = 这类特征你打得比同定数水平差。</p>
      </div>
      <div class="card">
        <h2>进出榜历史</h2>
        <p class="hint">最近 12 个游玩日的 best60 成员变动。</p>
        <div class="scroll" style="max-height:420px"><table>
          <thead><tr><th>日期</th><th>进榜</th><th>出榜</th></tr></thead>
          <tbody>${churnRows}</tbody>
        </table></div>
      </div>
    </div>
  </section>

  <section class="panel" id="tab-compare">
    <div class="card">
      <h2>进步与对比</h2>
      <p class="hint">按曲目 ID、难度和模式配对。只纳入有有效成绩的共同谱面，每张谱面的权重相同。</p>
      <form id="compare-form">
        <div class="controls">
          <label class="f">比较对象 <select id="compare-type"><option value="period">自己 · 两个时段</option><option value="peer">我与好友</option></select></label>
          <label class="f">模式 <select id="compare-mode"><option>NORMAL</option><option>HARD</option><option>EASY</option></select></label>
          <label class="f">难度 <select id="compare-diff"><option value="">全部难度</option><option value="1">BASIC</option><option value="2">ADVANCED</option><option value="3">EXTREME</option></select></label>
        </div>
        <div id="compare-periods" class="compare-periods">
          <fieldset><legend>前期</legend><label class="f">从 <input type="date" id="compare-old-from" required></label><label class="f">到 <input type="date" id="compare-old-to" required></label></fieldset>
          <fieldset><legend>后期</legend><label class="f">从 <input type="date" id="compare-new-from" required></label><label class="f">到 <input type="date" id="compare-new-to" required></label></fieldset>
        </div>
        <div id="compare-peer" hidden>
          <div class="controls">
            <label class="f">导入好友摘要 <input type="file" id="compare-file" accept=".json,application/json"></label>
            <button type="button" class="btn" id="compare-export">下载我的对比摘要</button>
          </div>
          <p class="hint">双方各自下载摘要后交换。摘要含采样日期范围及按谱面和模式汇总的成绩、局数、判定指标，导入在本机完成。</p>
        </div>
        <p class="note" id="compare-status" role="status"></p>
      </form>
      <div id="compare-result" hidden>
        <p class="note" id="compare-coverage"></p>
        <dl class="drill-metrics compare-metrics" id="compare-metrics"></dl>
        <h3>分难度与定数段</h3>
        <div class="scroll" id="compare-bands"></div>
        <h3>逐谱面对比</h3>
        <p class="hint">最佳看突破，中位数看日常发挥。波动是中间 50% 达成率的跨度，双方各至少 5 个有效局才显示。判定延迟与 MISS 率各需至少 3 局有值，延迟也受机台和设定影响。点击局数可查看自己的对应记录。</p>
        <div class="controls">
          <label class="f">排序 <select id="compare-sort">
            <option value="gain">最佳达成率差 · 从高到低</option>
            <option value="drop">最佳达成率差 · 从低到高</option>
            <option value="plays">后期／我的有效局数</option>
            <option value="variation">后期／我的波动</option>
          </select></label>
        </div>
        <div class="scroll" id="compare-charts"></div>
      </div>
    </div>
  </section>

  <!-- ============ 谱面库 ============ -->
  <section class="panel" id="tab-library">
    <div class="card">
      <h2>谱面库</h2>
      <p class="hint">每张打过的谱面一行：个人最佳、次数、进出榜、与同定数基准的差、按基准估算的潜力。点曲名跳到该曲的每次游玩记录。</p>
      <div class="controls">
        <label class="f">看 <select id="lib-filter">
          <option value="all">全部</option>
          <option value="in">只看在榜</option>
          <option value="out">只看未在榜</option>
          <option value="pot">只看有潜力（&gt;1）</option>
          <option value="nopb">只看 0 分</option>
        </select></label>
        <label class="f">搜 <input type="text" id="lib-q" placeholder="曲名 / 难度 / 世代" size="22"></label>
        <span id="lib-summary" class="note"></span>
      </div>
      <div class="scroll" id="lib-out" style="max-height:640px"></div>
    </div>
  </section>

  <!-- ============ 明细 ============ -->
  <section class="panel" id="tab-detail">
    <div class="card">
      <h2>明细记录</h2>
      <p class="hint">点击曲名查看单局判定。每页 60 条，最新的记录排在前面。</p>
      <div class="drill-context" id="drill-context" hidden>
        <strong id="drill-label" tabindex="-1"></strong><button class="btn" id="drill-clear">退出下钻</button>
      </div>
      <div class="drill-summary" id="drill-summary" hidden></div>
      <div class="controls">
        <label class="f">搜 <input type="search" id="rec-q" placeholder="曲名 / 难度 / 世代" size="22"></label>
        <button class="btn" id="rec-prev">上一页</button>
        <button class="btn" id="rec-next">下一页</button>
        <span id="rec-summary" class="note"></span>
      </div>
      <div class="controls" id="rec-filters" hidden>
        <span class="note" id="rec-filter-label"></span><button class="btn" id="rec-reset">清除共用筛选</button>
      </div>
      <div class="scroll" id="rec-out" style="max-height:640px"></div>
    </div>
  </section>

  <footer class="note" style="margin-top:8px">
    <span id="selfcheck" class="tag">自检中…</span>
    <span style="margin-left:10px">数据只在这台机器上：${
      '音游街游玩记录快照 ' + esc((meta.fetchedAt || '').slice(0, 10)) + '，单曲 jubility 取服务端 rating，best60 = 累积历史最佳（COMMON / PICK UP 各 30 张）。'
    }</span>
  </footer>
</div>
<dialog id="theme-picker" aria-labelledby="theme-heading">
  <div class="theme-sheet">
    <div class="theme-heading">
      <h2 id="theme-heading">界面主题</h2>
      <form method="dialog"><button type="submit" class="btn">关闭</button></form>
    </div>
    <div class="theme-grid">
      ${THEMES.map(({ id, label }) => `<button type="button" data-theme-preview="${id}" aria-pressed="${id === DEFAULT_THEME}">
        <span class="theme-swatch" aria-hidden="true"><i></i></span><span>${label}</span>
      </button>`).join('')}
    </div>
  </div>
</dialog>
<script>window.DATA = ${data};</script>
<script>${compare}</script>
<script>${client}</script>
</body></html>`;
  return html.replace('<style id="embedded-fonts"></style>', () => fontFaceCss(html));
}

// ---------- 导出 ----------
function exportCsv(m, meta) {
  fs.mkdirSync(PIVOT_DIR, { recursive: true });

  // 1) 明细记录
  const bestByChart = m.dayModel.best;
  const plays = toCsv(
    ['日期', '时间', '曲目', '难度', '定数', '世代', '分类', '分数', '成绩段', '达成率', '单曲值', '备注',
      '模式', '延迟(ms)', 'FAST', 'SLOW', '最大连击', '物量', '曲长(秒)', 'EX 分', 'PERFECT', 'GREAT', 'GOOD', 'POOR', 'MISS'],
    m.rows.map((r) => {
      const bst = bestByChart.get(r.chart);
      const note = bst === r ? '个人最佳' : (r.valid ? '' : '0分');
      return [r.date, String(r.hour).padStart(2, '0') + ':' + String(new Date(r.t * 1000 + 8 * 3600e3).getUTCMinutes()).padStart(2, '0'),
        r.title, DIFF_NAME[r.d], r.lv, r.gen || '', r.scope === 'pick' ? 'PICK UP' : 'COMMON',
        r.sc, r.gradeCode, f2(r.rate), f1(r.rating), note,
        r.hard ? 'HARD' : r.easy ? 'EASY' : 'NORMAL', Number.isFinite(r.delay) ? f1(r.delay) : '',
        r.fast, r.slow, r.combo, r.notes, r.len, r.ex, r.jud?.p, r.jud?.g, r.jud?.gd, r.jud?.po, r.jud?.ms];
    })
  );
  fs.writeFileSync(path.join(PIVOT_DIR, 'plays.csv'), plays);

  // 2) 谱面库
  const charts = toCsv(
    ['排名', '曲目', '难度', '定数', '世代', '分类', '最佳达成率', '单曲值', '最高分', '成绩', '次数', '有效次数',
      '首打', '最近', '在榜', '在榜天数', '入榜门槛', '差入榜', '需要达成率', '每+1%收益', '基准(定数×难度)', '基准差', '潜力'],
    m.chartTable.map((c) => [
      c.rank, c.title, c.diffName, c.lv, c.gen || '', c.scope === 'pick' ? 'PICK UP' : 'COMMON',
      f2(c.bestRate), f1(c.bestRating), c.bestScore, c.bestGrade, c.plays, c.validPlays,
      c.firstDate, c.lastDate, c.inBest60 ? '是' : '', c.inDays, f1(c.cutoff), f1(c.gapToCutoff), f2(c.rateToEnter),
      f2(c.sens), c.benchRate == null ? '' : f2(c.benchRate), c.benchGap == null ? '' : f1(c.benchGap), f1(c.potential),
    ])
  );
  fs.writeFileSync(path.join(PIVOT_DIR, 'charts.csv'), charts);

  // 3) best60
  const total = m.best60.reduce((s, c) => s + c.rating, 0);
  const best60 = toCsv(
    ['槽位', '分类', '曲目', '难度', '定数', '达成率', '单曲值', '占比%', '每+1%收益', '在榜天数'],
    m.best60.map((c) => [c.slot, c.scope === 'pick' ? 'PICK UP' : 'COMMON', c.title, DIFF_NAME[c.d], c.lv,
      f2(c.rate), f1(c.rating), total ? f2((c.rating / total) * 100) : '', f2(sensitivity(c.lv)), m.dayModel.inDays.get(c.chart) || 0])
  );
  fs.writeFileSync(path.join(PIVOT_DIR, 'best60.csv'), best60);

  // 4) 几张常用交叉表
  const pv = [
    ['pivot-month-diff.csv', 'month', 'diff', 'plays'],
    ['pivot-lv-grade.csv', 'lvBand', 'grade', 'plays'],
    ['pivot-gen-diff.csv', 'gen', 'diff', 'avgRate'],
    ['pivot-hour-dow.csv', 'hour', 'dow', 'plays'],
    ['pivot-diff-grade.csv', 'diff', 'grade', 'maxRating'],
  ];
  for (const [file, r, c, meas] of pv) {
    fs.writeFileSync(path.join(PIVOT_DIR, file), pivotToCsv(buildPivot(m.rows, r, c, meas)));
  }

  // 5) 人读摘要
  const d = m.dayModel.daily;
  const last = d.at(-1);
  const h = m.habits;
  const md = [];
  md.push('# 音游街 游玩 & jubility 摘要', '');
  md.push('- 玩家：' + ((m.player && m.player.name) || '音游街玩家') + ((m.player && m.player.roleid) ? '（roleid ' + m.player.roleid + '）' : ''));
  md.push('- 快照：' + ((meta.fetchedAt || '').slice(0, 19).replace('T', ' ') || '未知'));
  md.push('- 记录：' + m.rows.length + ' 条（其中 ' + m.rows.filter((r) => !r.valid).length + ' 条 0 分只计次数）');
  md.push('- 谱面：' + m.chartTable.length + ' 张 / 曲目 ' + new Set(m.rows.map((r) => r.sid)).size + ' 首');
  md.push('- 游玩日：' + d.length + ' 天（' + d[0].date + ' ~ ' + last.date + '）');
  md.push('- best60 合计：**' + f1(last.total) + '**（COMMON ' + f1(last.commonTotal) + ' + PICK UP ' + f1(last.pickTotal) + '）');
  const common = m.best60Common.length === TOP_N ? f1(last.cutoffCommon) : '尚有空位';
  const pick = m.best60Pick.length === TOP_N ? f1(last.cutoffPick) : '尚有空位';
  md.push('- 入榜门槛：COMMON ' + common + ' / PICK UP ' + pick);
  md.push('- 上机：' + h.sessions + ' 次，中位 ' + f1(h.medianSessionSongs) + ' 首 / ' + f1(h.medianSessionMin) + ' 分钟，日均 ' + f1(h.playsPerDay) + ' 次');
  md.push('', '## 离入榜最近的 10 张', '');
  md.push('| 曲目 | 难度 | 定数 | 现在单曲值 | 差入榜 | 需要达成率 |');
  md.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const c of m.candidates.slice(0, 10)) md.push(`| ${c.title} | ${c.diffName} | ${c.lv} | ${f1(c.bestRating)} | +${f2(c.gapToCutoff)} | ${f2(c.rateToEnter)}% |`);
  md.push('', '## 按「定数×难度」基准的潜力前 10', '');
  md.push('| 曲目 | 难度 | 定数 | 现在达成率 | 同定数中位 | 潜力 |');
  md.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const c of m.chartTable.filter((x) => x.valid && x.potential > 0).sort((a, b) => b.potential - a.potential).slice(0, 10)) {
    md.push(`| ${c.title} | ${c.diffName} | ${c.lv} | ${f2(c.bestRate)}% | ${f2(c.benchRate)}% | +${f1(c.potential)} |`);
  }
  md.push('', '## 文件', '');
  md.push('- `plays.csv` 每次游玩一行，含模式、判定延迟、FAST/SLOW、连击和五类判定计数');
  md.push('- `charts.csv` 每张谱面一行（含入榜差距、需要达成率、每 +1% 收益、潜力）');
  md.push('- `best60.csv` 当前 60 个槽位');
  md.push('- `pivot-*.csv` 常用交叉表（月×难度、定数×成绩段、世代×难度、时段×星期、难度×成绩段）');
  fs.writeFileSync(path.join(PIVOT_DIR, 'SUMMARY.md'), md.join('\n') + '\n');

  return ['plays.csv', 'charts.csv', 'best60.csv', ...pv.map(([f]) => f), 'SUMMARY.md'];
}

// ---------- main ----------
function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.data)) {
    console.error('找不到数据快照：' + opts.data);
    console.error('先跑一次抓取：node fetch.mjs（或双击 run.command）');
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(opts.data, 'utf8'));
  const metaDir = STATE_DIR;
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(metaDir, 'fetch-meta.json'), 'utf8')); } catch {}
  const songMeta = loadMeta(HERE, { fs, path });
  const rows = normalize(raw, songMeta);
  if (!rows.length) { console.error('快照里没有可用记录'); process.exit(1); }
  const m = buildModel(rows, songMeta);
  m.player = loadPlayer(STATE_DIR);
  // 报告里要用的两张表在模型里已经有，这里补一个零分统计
  m.zeroCount = rows.filter((r) => !r.valid).length;

  const files = exportCsv(m, meta);
  console.log('CSV / MD：' + PIVOT_DIR + '（' + files.length + ' 个）');

  if (opts.csvOnly) return;

  const image = (base) => [base + '.png', base + '.svg'].find((name) => fs.existsSync(path.join(OUT_DIR, name)));
  const html = renderHtml(m, meta, { chartFile: image('jubility-curve'), posterFile: image('mobile-poster') });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTML, html);
  const fsum = fontSummary();
  if (fsum.ok) console.log('  内嵌字体：' + fsum.faces + ' 个 face / ' + (fsum.bytes / 1024).toFixed(0) + ' KB（' + (fsum.sources || []).join('、') + '）');
  else console.log('  !! 字体：' + fsum.reason + '（网页回落系统字体）');
  console.log('透视板：' + OUT_HTML + '（' + (html.length / 1024).toFixed(0) + ' KB，单文件）');

  if (opts.open && process.platform === 'darwin') {
    try { execFileSync('open', [OUT_HTML], { stdio: 'ignore' }); } catch {}
  }
}

main();
