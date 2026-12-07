/* 透视板前端：零依赖、零网络请求。
   - 数据全部由 report.mjs 预先算好，塞在 window.DATA 里（记录级是最小列数组）
   - 本文件只做四件事：切标签页 / 透视表 / 表格排序筛选分页 / 目标规划
   - 页面底部有「自检」：用浏览器重算一遍关键数字，和 Node 那边对不上就报红 */
(function () {
  'use strict';

  var D = window.DATA || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  // ---------- 基础工具 ----------
  var DIFF = { 1: 'BASIC', 2: 'ADVANCED', 3: 'EXTREME' };
  var DOW = ['日', '一', '二', '三', '四', '五', '六'];
  var TZ = 8 * 3600 * 1000;
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };

  function dayOf(t) { return new Date(t * 1000 + TZ).toISOString().slice(0, 10); }
  function hourOf(t) { return new Date(t * 1000 + TZ).getUTCHours(); }
  function dowOf(t) { return new Date(t * 1000 + TZ).getUTCDay(); }
  function weekOf(t) {
    var d = new Date(t * 1000 + TZ);
    var day = (d.getUTCDay() + 6) % 7;
    var thu = new Date(d.getTime() - day * 86400000 + 3 * 86400000);
    var jan1 = Date.UTC(thu.getUTCFullYear(), 0, 1);
    var w = Math.floor((thu.getTime() - jan1) / (7 * 86400000)) + 1;
    return thu.getUTCFullYear() + '-W' + pad2(w);
  }
  function band(lv) { return lv <= 7 ? '≤7' : lv < 9 ? '8 – 8.9' : lv < 10 ? '9 – 9.9' : '≥10'; }
  function gradeOf(sc) {
    return sc >= 1000000 ? 'EXC' : sc >= 980000 ? 'SSS' : sc >= 950000 ? 'SS' : sc >= 900000 ? 'S'
      : sc >= 850000 ? 'A' : sc >= 800000 ? 'B' : sc >= 700000 ? 'C' : sc >= 500000 ? 'D' : 'E';
  }
  var songOf = function (r) { return D.songs[r[1]] || { t: r[1], g: '' }; };
  var titleOf = function (r) { return songOf(r).t; };
  var genOf = function (r) { return songOf(r).g || '未分类'; };
  var scopeOf = function (r) { return r[8] ? 'PICK UP' : 'COMMON'; };
  var chartOf = function (r) { return r[1] + '_' + r[2]; };
  var modeOf = function (r) { return r[11] ? 'HARD' : r[14] ? 'EASY' : 'NORMAL'; };
  var detailOf = function (r) { return r[17]; };

  function f1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
  function f2(v) { return (Math.round(v * 100) / 100).toFixed(2); }
  function f0(v) { return String(Math.round(v)); }
  function intc(v) { return Math.round(v).toLocaleString('en-US'); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
  function fmtBy(v, d) { return v == null ? '—' : d === 0 ? f0(v) : d === 1 ? f1(v) : f2(v); }
  function meanColumn(rows, column) {
    var values = rows.map(function (r) { return r[column]; }).filter(Number.isFinite);
    return values.length ? mean(values) : null;
  }
  function meanDetail(rows, key, scale) {
    var values = rows.filter(function (r) { return r[5] > 0; })
      .map(function (r) { return detailOf(r)[key]; }).filter(Number.isFinite);
    return values.length ? mean(values) * scale : null;
  }
  function maxColumn(rows, column) {
    return rows.reduce(function (max, r) { return Math.max(max, r[column]); }, 0);
  }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function songText(s) {
    return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s) ? '<span lang="ja">' + esc(s) + '</span>' : esc(s);
  }
  var natCmp = function (a, b) { return String(a).localeCompare(String(b), 'zh-Hans-CN', { numeric: true }); };

  // ---------- 标签页 ----------
  function initTabs() {
    var btns = $$('nav.tabs button');
    function activate(id) {
      btns.forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.tab === id)); });
      $$('section.panel').forEach(function (p) { p.classList.toggle('on', p.id === 'tab-' + id); });
      try { if (history.replaceState) history.replaceState(null, '', '#' + id); } catch (e) { /* file:// 下个别浏览器不让改 */ }
    }
    btns.forEach(function (b) { b.addEventListener('click', function () { activate(b.dataset.tab); }); });
    var hash = (location.hash || '').replace('#', '');
    activate(hash && $('#tab-' + hash) ? hash : 'overview');
  }

  // ---------- 通用数据表：排序 + 渲染 ----------
  // cols: [{k, label, num, fmt, cls, html(row)}]
  function DataTable(el, cols, rows, opt) {
    opt = opt || {};
    var state = { key: opt.sortKey || cols[0].k, dir: opt.dir || 'desc' };
    function val(row, c) { return c.val ? c.val(row) : row[c.k]; }
    function render() {
      var sorted = rows.slice();
      var col = cols.filter(function (c) { return c.k === state.key; })[0] || cols[0];
      sorted.sort(function (a, b) {
        var x = val(a, col), y = val(b, col);
        if (typeof x === 'string' || typeof y === 'string') return (state.dir === 'asc' ? 1 : -1) * natCmp(x, y);
        return (state.dir === 'asc' ? 1 : -1) * ((x || 0) - (y || 0));
      });
      var h = '<table><thead><tr>';
      cols.forEach(function (c) {
        h += '<th data-k="' + c.k + '" class="' + (c.num ? 'n ' : '') + (c.cls || '') + '"'
          + (c.k === state.key ? ' data-dir="' + state.dir + '"' : '') + '>' + esc(c.label) + '</th>';
      });
      h += '</tr></thead><tbody>';
      sorted.forEach(function (row) {
        h += '<tr>';
        cols.forEach(function (c) {
          var v = c.html ? c.html(row) : esc(c.fmt ? c.fmt(val(row, c)) : val(row, c));
          h += '<td class="' + (c.num ? 'n ' : '') + (c.cls || '') + '">' + v + '</td>';
        });
        h += '</tr>';
      });
      h += '</tbody></table>';
      el.innerHTML = h;
      $$('th', el).forEach(function (th) {
        th.addEventListener('click', function () {
          if (state.key === th.dataset.k) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
          else { state.key = th.dataset.k; state.dir = th.classList.contains('n') ? 'desc' : 'asc'; }
          render();
        });
      });
    }
    render();
    return { render: render };
  }

  // ---------- 透视：维度 / 度量 ----------
  var DIMS = {
    month: { label: '月份', of: function (r) { return dayOf(r[0]).slice(0, 7); } },
    week: { label: '周', of: function (r) { return weekOf(r[0]); } },
    day: { label: '日期', of: function (r) { return dayOf(r[0]); } },
    diff: { label: '难度', of: function (r) { return DIFF[r[2]] || r[2]; } },
    lv: { label: '定数', of: function (r) { return String(r[3]); } },
    lvBand: { label: '定数段', of: function (r) { return band(r[3]); } },
    gen: { label: '世代', of: genOf },
    scope: { label: '分类', of: scopeOf },
    mode: { label: '模式', of: modeOf },
    grade: { label: '成绩段', of: function (r) { return gradeOf(r[5]); } },
    hour: { label: '时段', of: function (r) { return pad2(hourOf(r[0])) + ' 时'; } },
    dow: { label: '星期', of: function (r) { return '周' + DOW[dowOf(r[0])]; } },
    title: { label: '曲目', of: titleOf },
    chart: { label: '谱面', of: function (r) { return titleOf(r) + ' · ' + (DIFF[r[2]] || r[2]); } }
  };
  var MEAS = {
    plays: { label: '游玩次数', d: 0, agg: function (a) { return a.length; } },
    charts: { label: '谱面数', d: 0, agg: function (a) { return new Set(a.map(function (r) { return r[1] + '_' + r[2]; })).size; } },
    songs: { label: '曲目数', d: 0, agg: function (a) { return new Set(a.map(function (r) { return r[1]; })).size; } },
    avgRate: { label: '平均达成率 %', d: 2, agg: function (a) { return meanColumn(a.filter(function (r) { return r[5] > 0; }), 4); } },
    maxRate: { label: '最佳达成率 %', d: 2, agg: function (a) { return maxColumn(a, 4); } },
    maxRating: { label: '最佳单曲值', d: 1, agg: function (a) { return maxColumn(a, 7); } },
    avgRating: { label: '平均单曲值', d: 2, agg: function (a) { return mean(a.map(function (r) { return r[7]; })); } },
    sumRating: { label: '单曲值合计', d: 1, agg: function (a) { return a.reduce(function (s, r) { return s + r[7]; }, 0); } },
    avgScore: { label: '平均分', d: 0, agg: function (a) { return mean(a.map(function (r) { return r[5]; })); } },
    maxScore: { label: '最高分', d: 0, agg: function (a) { return maxColumn(a, 5); } },
    exc: { label: 'EXC 次数', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] >= 1000000; }).length; } },
    sss: { label: 'SSS 及以上', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] >= 980000; }).length; } },
    hardPlays: { label: 'HARD 局数', d: 0, agg: function (a) { return a.filter(function (r) { return r[11]; }).length; } },
    fcPlays: { label: 'FC 局数', d: 0, agg: function (a) { return a.filter(function (r) { return r[9]; }).length; } },
    excPlays: { label: 'EXC 局数', d: 0, agg: function (a) { return a.filter(function (r) { return r[12]; }).length; } },
    avgSlow: { label: '平均 SLOW 数', d: 1, agg: function (a) { return meanColumn(a, 15); } },
    avgDelay: { label: '平均判定延迟 ms', d: 1, agg: function (a) { return meanColumn(a, 10); } },
    fastRate: { label: '平均 FAST 数', d: 1, agg: function (a) { return meanColumn(a, 16); } },
    valid: { label: '有效局数', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] > 0; }).length; } },
    offRate: { label: 'GREAT～POOR 占比 %', d: 2, agg: function (a) { return meanDetail(a, 'off', 100); } },
    missRate: { label: 'MISS 率 %', d: 2, agg: function (a) { return meanDetail(a, 'miss', 100); } },
    comboRate: { label: '平均连击率 %', d: 2, agg: function (a) { return meanDetail(a, 'comboRate', 100); } },
    avgNps: { label: '平均谱面密度', d: 2, agg: function (a) { return meanDetail(a, 'nps', 1); } }
  };

  // 筛选条件集中在一处，透视表和明细表共用
  var F = { from: '', to: '', diffs: {}, scopes: {}, gen: '', text: '' };
  function filtered(records) {
    var q = F.text.trim().toLowerCase();
    var byDiff = Object.keys(F.diffs).length > 0;
    var byScope = Object.keys(F.scopes).length > 0;
    return (records || D.recs).filter(function (r) {
      if (F.from || F.to) {
        var date = dayOf(r[0]);
        if ((F.from && date < F.from) || (F.to && date > F.to)) return false;
      }
      if (byDiff && !F.diffs[r[2]]) return false;
      if (byScope && !F.scopes[r[8]]) return false;
      if (F.gen && genOf(r) !== F.gen) return false;
      if (q) {
        var hay = (titleOf(r) + ' ' + genOf(r) + ' ' + (DIFF[r[2]] || '')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function pivotCompute(rows, rowKey, colKey, measKey) {
    var R = DIMS[rowKey], C = DIMS[colKey], M = MEAS[measKey];
    var cells = new Map(), rowGroups = new Map(), colGroups = new Map();
    function add(groups, key, row) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    rows.forEach(function (r) {
      var a = R.of(r), b = C.of(r);
      add(rowGroups, a, r);
      add(colGroups, b, r);
      if (!cells.has(a)) cells.set(a, new Map());
      add(cells.get(a), b, r);
    });
    var rowsArr = Array.from(rowGroups.keys()).sort(natCmp), colsArr = Array.from(colGroups.keys()).sort(natCmp);
    var grid = rowsArr.map(function (a) {
      return colsArr.map(function (b) {
        var list = cells.get(a).get(b);
        return list ? { v: M.agg(list), n: list.length } : null;
      });
    });
    var rowTot = rowsArr.map(function (a) { return M.agg(rowGroups.get(a)); });
    var colTot = colsArr.map(function (b) { return M.agg(colGroups.get(b)); });
    return { rowsArr: rowsArr, colsArr: colsArr, grid: grid, rowTot: rowTot, colTot: colTot, grand: M.agg(rows), d: M.d, label: M.label };
  }

  var pivotSelection;
  function renderPivot() {
    var rowKey = $('#pv-row').value, colKey = $('#pv-col').value, measKey = $('#pv-meas').value;
    var rows = filtered();
    var p = pivotCompute(rows, rowKey, colKey, measKey);
    pivotSelection = { data: p, rowKey: rowKey, colKey: colKey };
    function valueButton(value, row, col) {
      var label = [p.rowsArr[row], p.colsArr[col]].filter(function (item) { return item != null; }).join(' / ');
      var text = fmtBy(value, p.d);
      return '<button class="pivot-value" data-pivot-row="' + row + '" data-pivot-col="' + col
        + '" aria-label="' + esc((label || '全部') + ' · ' + p.label + ' ' + text + '，查看明细') + '">' + text + '</button>';
    }
    var lo = Infinity, hi = -Infinity;
    p.grid.forEach(function (line) {
      line.forEach(function (c) {
        if (c && c.v != null) {
          lo = Math.min(lo, c.v);
          hi = Math.max(hi, c.v);
        }
      });
    });
    var shade = function (v) {
      return hi === lo ? 10 : (6 + 24 * ((v - lo) / (hi - lo))).toFixed(1);
    };
    var h = '<table class="pivot"><thead><tr><th class="name">' + esc(DIMS[rowKey].label) + ' \\ ' + esc(DIMS[colKey].label) + '</th>';
    p.colsArr.forEach(function (c) { h += '<th class="n">' + esc(c) + '</th>'; });
    h += '<th class="n pivot-total">合计</th></tr></thead><tbody>';
    p.rowsArr.forEach(function (a, i) {
      h += '<tr><td class="name"><b>' + esc(a) + '</b></td>';
      p.grid[i].forEach(function (c, j) {
        if (!c) { h += '<td class="heat muted">·</td>'; return; }
        h += '<td class="heat"' + (c.v == null ? '' : ' style="--heat:' + shade(c.v) + '%"') + '>'
          + valueButton(c.v, i, j) + '</td>';
      });
      h += '<td class="n pivot-total">' + valueButton(p.rowTot[i], i, -1) + '</td></tr>';
    });
    h += '</tbody><tfoot><tr><td>合计</td>';
    p.colTot.forEach(function (v, j) { h += '<td class="n">' + valueButton(v, -1, j) + '</td>'; });
    h += '<td class="n">' + (rows.length ? valueButton(p.grand, -1, -1) : fmtBy(p.grand, p.d)) + '</td></tr></tfoot></table>';
    $('#pv-out').innerHTML = h;
    $('#pv-summary').textContent = '筛选后 ' + intc(rows.length) + ' 条记录　·　度量：' + p.label
      + '　·　行 ' + p.rowsArr.length + ' × 列 ' + p.colsArr.length;
  }

  // ---------- 目标规划 ----------
  function computePlan(target, mode, stepPct) {
    var need = target - D.meta.total;
    var size = D.meta.poolSize;
    var pools = { common: [], pick: [] };
    var picks = [], cands = [], sum = 0, work = 0;
    D.charts.forEach(function (c) {
      if (!c.vp) return;
      if (c.in) pools[c.scope].push({ c: c, rating: c.bR });
      var cap = 112;
      var dRate = mode === 'bench'
        ? Math.max(0, Math.min(c.bench == null ? c.br : c.bench, cap) - c.br)
        : Math.max(0, Math.min(stepPct, cap - c.br));
      if (dRate < 0.5) return;
      var gain = dRate * c.sens;
      if (gain < 0.5) return;
      cands.push({ c: c, dRate: dRate, rating: c.bR + gain });
    });
    function sortPool(a, b) { return b.rating - a.rating; }
    pools.common.sort(sortPool);
    pools.pick.sort(sortPool);

    while (picks.length < 40 && sum < need - 0.05) {
      var best = null, bestEff = 0, bestIndex = -1;
      cands.forEach(function (x, i) {
        var pool = pools[x.c.scope];
        var existing = pool.find(function (entry) { return entry.c === x.c; });
        var floor = existing ? existing.rating : pool.length >= size ? pool[size - 1].rating : 0;
        var gain = x.rating - floor;
        var eff = gain / x.dRate;
        if (gain > 0 && (eff > bestEff || (eff === bestEff && gain > best.gain))) {
          best = { c: x.c, dRate: x.dRate, rating: x.rating, gain: gain, existing: existing };
          bestEff = eff;
          bestIndex = i;
        }
      });
      if (!best) break;
      var pool = pools[best.c.scope];
      if (best.existing) best.existing.rating = best.rating;
      else pool.push({ c: best.c, rating: best.rating });
      pool.sort(sortPool);
      if (pool.length > size) pool.pop();
      cands.splice(bestIndex, 1);
      picks.push(best);
      sum += best.gain;
      work += best.dRate;
    }
    return { need: need, picks: picks, sum: sum, work: work, ok: sum >= need - 0.05, rest: Math.max(0, need - sum) };
  }

  function renderPlan() {
    var target = Number($('#plan-target').value) || 0;
    var mode = $('#plan-mode').value;
    var step = Number($('#plan-step').value) || 3;
    var p = computePlan(target, mode, step);
    var pct = target > 0 ? Math.min(100, (D.meta.total / target) * 100) : 100;
    var sum = '<div class="plan-sum">'
      + '<span class="big">' + f1(D.meta.total) + ' → ' + f1(target) + '</span>'
      + '<span class="muted">还差 <b style="color:var(--ink)">' + f1(Math.max(0, p.need)) + '</b></span>'
      + '<span class="muted">推荐 ' + p.picks.length + ' 张，合计 +' + f1(p.sum) + '</span>'
      + '<span class="muted">工作量 ' + f1(p.work) + ' 个百分点达成率</span>'
      + (p.need > 0
        ? (p.ok ? '<span class="tag g">按模型可达</span>' : '<span class="tag r">推荐后仍差 ' + f1(p.rest) + '</span>')
        : '<span class="tag b">已达成</span>')
      + '</div><div class="progress"><i style="width:' + pct.toFixed(1) + '%"></i></div>';
    var h = sum + '<div class="scroll" style="max-height:360px"><table><thead><tr>'
      + '<th class="name">曲目</th><th>难度</th><th class="n">定数</th><th class="n">现在达成率</th><th class="n">目标达成率</th>'
      + '<th class="n">Δ达成率</th><th class="n">Δ best60</th><th class="n">当前在榜</th></tr></thead><tbody>';
    p.picks.forEach(function (x) {
      h += '<tr><td class="name">' + songText(x.c.t) + '</td>'
        + '<td class="diff-' + DIFF[x.c.d] + '">' + DIFF[x.c.d] + '</td>'
        + '<td class="n">' + x.c.lv + '</td>'
        + '<td class="n">' + f2(x.c.br) + '</td>'
        + '<td class="n">' + f2(x.c.br + x.dRate) + '</td>'
        + '<td class="n">+' + f1(x.dRate) + '</td>'
        + '<td class="n">+' + f1(x.gain) + '</td>'
        + '<td class="n">' + (x.c.in ? '<span class="tag b">榜内</span>' : '<span class="tag">榜外</span>') + '</td></tr>';
    });
    h += '</tbody></table></div>';
    if (!p.picks.length) h += '<p class="note">' + (p.need <= 0 ? '当前 best60 已达目标。' : '按当前模型，没有能提高 best60 的推荐谱面。') + '</p>';
    $('#plan-out').innerHTML = h;
  }

  // ---------- 谱面库 ----------
  var libRows = [];
  function renderLibrary() {
    var show = $('#lib-filter').value;
    var q = ($('#lib-q').value || '').toLowerCase();
    var rows = libRows.filter(function (c) {
      if (show === 'in' && !c.in) return false;
      if (show === 'out' && c.in) return false;
      if (show === 'pot' && !(c.pot > 1)) return false;
      if (show === 'nopb' && c.vp) return false;
      if (q && (c.t + ' ' + DIFF[c.d] + ' ' + (c.gen || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var cols = [
      { k: 'rk', label: '#', num: true },
      { k: 't', label: '曲目', cls: 'name', html: function (c) { return '<a href="#detail" data-chart="' + esc(c.sid + '_' + c.d) + '">' + songText(c.t) + '</a>'; } },
      { k: 'd', label: '难度', html: function (c) { return '<span class="diff-' + DIFF[c.d] + '">' + DIFF[c.d] + '</span>'; } },
      { k: 'lv', label: '定数', num: true },
      { k: 'br', label: '最佳达成率', num: true, fmt: f2 },
      { k: 'bR', label: '单曲值', num: true, fmt: f1 },
      { k: 'bS', label: '最高分', num: true, fmt: intc },
      { k: 'gr', label: '成绩', html: function (c) { return c.gr ? '<span class="tag">' + c.gr + '</span>' : '—'; } },
      { k: 'p', label: '次数', num: true },
      { k: 'f', label: '首打' },
      { k: 'l', label: '最近' },
      { k: 'in', label: '在榜', html: function (c) { return c.in ? '<span class="tag b">榜内</span>' : ''; } },
      { k: 'gap', label: '差入榜', num: true, html: function (c) { return c.in || !c.vp ? '' : (c.gap > 0 ? '<span class="tag w">' + f1(c.gap) + '</span>' : ''); } },
      { k: 'bg', label: '基准差', num: true, html: function (c) { return c.bg == null ? '' : (c.bg >= 0 ? '<span style="color:var(--green)">+' + f1(c.bg) + '</span>' : '<span style="color:var(--red)">' + f1(c.bg) + '</span>'); } },
      { k: 'pot', label: '潜力', num: true, html: function (c) { return c.pot > 0.5 ? '<span class="tag g">+' + f1(c.pot) + '</span>' : ''; } }
    ];
    DataTable($('#lib-out'), cols, rows, { sortKey: 'rk', dir: 'asc' });
    $('#lib-summary').textContent = rows.length + ' / ' + libRows.length + ' 张谱面';
  }

  // ---------- 明细记录 ----------
  var recPage = 1;
  var REC_PER = 60;
  var drill = null;
  var visibleRecords = [];
  var chartIndex = new Map();
  var dailyIndex = new Map();
  var recentFirst;

  function refreshFilters() {
    recPage = 1;
    renderPivot();
    renderRecords();
  }
  function setSearch(value) {
    F.text = value;
    $('#f-q').value = value;
    $('#rec-q').value = value;
    refreshFilters();
  }
  function openDrill(label, matches, context) {
    drill = { label: label, matches: matches, context: context || '' };
    recPage = 1;
    $('nav.tabs button[data-tab="detail"]').click();
    renderRecords();
    $('#drill-label').focus();
  }

  function fmtValue(value, format, suffix) {
    return Number.isFinite(value) ? format(value) + (suffix || '') : '—';
  }

  function renderDrillSummary(rows) {
    $('#drill-context').hidden = !drill;
    var summary = $('#drill-summary');
    summary.hidden = !drill;
    if (!drill) {
      summary.innerHTML = '';
      return;
    }
    $('#drill-label').textContent = drill.label;
    var valid = MEAS.valid.agg(rows);
    var delayCount = rows.filter(function (r) { return Number.isFinite(r[10]); }).length;
    var delay = MEAS.avgDelay.agg(rows);
    var metrics = [
      ['筛选后游玩', intc(rows.length), intc(valid) + ' 有效 · ' + intc(rows.length - valid) + ' 零分'],
      ['谱面', intc(MEAS.charts.agg(rows)), intc(MEAS.songs.agg(rows)) + ' 首曲目'],
      ['平均达成率', fmtValue(MEAS.avgRate.agg(rows), f2, '%'), '按有效局计算'],
      ['SSS 及以上', intc(MEAS.sss.agg(rows)), intc(MEAS.fcPlays.agg(rows)) + ' 局 FC'],
      ['平均判定延迟', fmtValue(delay, f1, ' ms'), intc(delayCount) + ' 局有值']
    ];
    summary.innerHTML = (drill.context ? '<p class="drill-extra">' + esc(drill.context) + '</p>' : '')
      + '<dl class="drill-metrics">' + metrics.map(function (item) {
        return '<div><dt>' + item[0] + '</dt><dd>' + item[1] + '</dd><small>' + item[2] + '</small></div>';
      }).join('') + '</dl>';
  }

  function playDetail(r) {
    var d = detailOf(r);
    var chart = chartIndex.get(chartOf(r));
    var fields = [
      ['模式 / 榜池', modeOf(r) + ' / ' + scopeOf(r)],
      ['世代', genOf(r)],
      ['最大连击', fmtValue(r[13], intc)],
      ['物量', fmtValue(d.notes, intc)],
      ['连击率', fmtValue(Number.isFinite(d.comboRate) ? d.comboRate * 100 : null, f2, '%')],
      ['密度', fmtValue(d.nps, f2, ' / 秒')],
      ['曲长', fmtValue(d.duration, f1, ' 秒')],
      ['FAST / SLOW', fmtValue(r[16], intc) + ' / ' + fmtValue(r[15], intc)],
      ['GREAT～POOR 占比', fmtValue(Number.isFinite(d.off) ? d.off * 100 : null, f2, '%')],
      ['MISS 率', fmtValue(Number.isFinite(d.miss) ? d.miss * 100 : null, f2, '%')]
    ];
    if (Number.isFinite(d.ex)) fields.push(['EX 分', intc(d.ex)]);
    if (chart && chart.vp) fields.push(['谱面个人最佳', f2(chart.br) + '% · ' + f1(chart.bR) + ' 单曲值']);

    var judgments = [
      ['PERFECT', 'p'], ['GREAT', 'g'], ['GOOD', 'gd'], ['POOR', 'po'], ['MISS', 'ms']
    ].map(function (item) {
      var raw = d.jud ? d.jud[item[1]] : null;
      return { label: item[0], n: raw == null || raw === '' ? null : Number(raw) };
    });
    var hasJudgments = judgments.some(function (item) { return Number.isFinite(item.n); });
    var judgmentHtml = hasJudgments ? '<ul class="judgments" aria-label="各判定数量">' + judgments.map(function (item) {
      return '<li><span>' + item.label + '</span><b>' + fmtValue(item.n, intc) + '</b></li>';
    }).join('') + '</ul>' : '<p class="note">这局没有逐项判定数据。</p>';
    return '<div class="play-detail">' + judgmentHtml + '<dl>' + fields.map(function (field) {
      return '<div><dt>' + field[0] + '</dt><dd>' + esc(field[1]) + '</dd></div>';
    }).join('') + '</dl><a href="#detail" data-chart="' + esc(chartOf(r)) + '">查看此谱面的历史记录</a></div>';
  }

  function renderRecords() {
    var rows = filtered(recentFirst);
    if (drill) rows = rows.filter(drill.matches);
    renderDrillSummary(rows);
    var pages = Math.max(1, Math.ceil(rows.length / REC_PER));
    recPage = Math.min(recPage, pages);
    visibleRecords = rows.slice((recPage - 1) * REC_PER, recPage * REC_PER);
    var h = '<table><thead><tr><th>日期</th><th>时间</th><th class="name">曲目</th><th>难度</th><th class="n">定数</th>'
      + '<th class="n">分数</th><th>成绩</th><th class="n">达成率</th><th class="n">单曲值</th><th class="n">延迟 ms</th><th>备注</th></tr></thead><tbody>';
    visibleRecords.forEach(function (r, i) {
      var panel = 'play-' + i;
      h += '<tr><td>' + dayOf(r[0]) + '</td>'
        + '<td class="muted">' + pad2(hourOf(r[0])) + ':' + pad2(new Date(r[0] * 1000 + TZ).getUTCMinutes()) + '</td>'
        + '<td class="name"><button class="record-toggle" data-record="' + i + '" aria-controls="' + panel + '" aria-expanded="false">' + songText(titleOf(r)) + '</button></td>'
        + '<td><span class="diff-' + DIFF[r[2]] + '">' + DIFF[r[2]] + '</span></td>'
        + '<td class="n">' + r[3] + '</td>'
        + '<td class="n">' + intc(r[5]) + '</td>'
        + '<td><span class="tag">' + gradeOf(r[5]) + '</span></td>'
        + '<td class="n">' + (r[5] > 0 ? f2(r[4]) + '%' : '—') + '</td>'
        + '<td class="n">' + (r[5] > 0 ? f1(r[7]) : '—') + '</td>'
        + '<td class="n">' + fmtValue(r[10], f1) + '</td>'
        + '<td class="record-tags">' + (modeOf(r) !== 'NORMAL' ? '<span class="tag w">' + modeOf(r) + '</span>' : '')
        + (r[9] ? '<span class="tag g">FC</span>' : '') + (r[12] ? '<span class="tag b">EXC</span>' : '')
        + (detailOf(r).pb ? '<span class="tag b">个人最佳</span>' : '') + (r[5] === 0 ? '<span class="tag r">0 分</span>' : '') + '</td></tr>'
        + '<tr class="record-expand" id="' + panel + '" hidden><td colspan="11"></td></tr>';
    });
    h += '</tbody></table>';
    var active = [
      F.from && '从 ' + F.from, F.to && '到 ' + F.to,
      Object.keys(F.diffs).map(function (d) { return DIFF[d]; }).join(' / '),
      Object.keys(F.scopes).map(function (scope) { return Number(scope) ? 'PICK UP' : 'COMMON'; }).join(' / '),
      F.gen, F.text.trim() && '关键词 ' + F.text.trim()
    ].filter(Boolean);
    var filters = $('#rec-filters');
    filters.hidden = !active.length;
    $('#rec-filter-label').textContent = active.length ? '共用筛选 · ' + active.join(' · ') : '';
    $('#rec-out').innerHTML = rows.length ? h : '<p class="empty-state">当前筛选没有符合条件的记录。</p>';
    $('#rec-summary').textContent = '共 ' + intc(rows.length) + ' 条　·　第 ' + recPage + ' / ' + pages + ' 页';
    $('#rec-prev').disabled = recPage <= 1;
    $('#rec-next').disabled = recPage >= pages;
  }

  function handleDrill(e) {
    var target = e.target.closest('[data-day], [data-chart], [data-pivot-row]');
    if (!target) return;
    e.preventDefault();
    var selection = target.dataset;
    if (selection.pivotRow != null) {
      var current = pivotSelection;
      var row = current.data.rowsArr[Number(selection.pivotRow)];
      var col = current.data.colsArr[Number(selection.pivotCol)];
      var rowDim = DIMS[current.rowKey], colDim = DIMS[current.colKey];
      var tags = [];
      if (row != null) tags.push(rowDim.label + ' ' + row);
      if (col != null) tags.push(colDim.label + ' ' + col);
      openDrill(tags.join(' / ') || '透视表合计', function (r) {
        return (row == null || rowDim.of(r) === row) && (col == null || colDim.of(r) === col);
      });
    } else if (selection.day) {
      drillDay(selection.day);
    } else {
      var chart = chartIndex.get(selection.chart);
      if (!chart) return;
      var personalBest = chart.vp ? '个人最佳 ' + f2(chart.br) + '% · ' + f1(chart.bR) + ' 单曲值'
        + ' · ' + intc(chart.bS) + ' 分' : '暂无有效成绩';
      var ranking = chart.in ? ' · 榜内' : chart.gap > 0 ? ' · 距入榜 ' + f1(chart.gap) : '';
      openDrill(chart.t + ' · ' + DIFF[chart.d] + ' · Lv.' + chart.lv, function (r) {
        return chartOf(r) === selection.chart;
      }, chart.f + ' — ' + chart.l + ' · ' + personalBest + ranking);
    }
  }

  function drillDay(date) {
    var day = dailyIndex.get(date);
    var summary = '全日 best60 ' + f1(day.total) + '（' + (day.delta >= 0 ? '+' : '') + f1(day.delta) + '）'
      + ' · COMMON ' + f1(day.commonTotal) + ' / PICK UP ' + f1(day.pickTotal)
      + ' · 新谱面 ' + day.newCharts + ' · 刷新 PB ' + day.refreshed
      + ' · 进榜 ' + day.entered + ' / 出榜 ' + day.exited;
    openDrill(day.date + ' · 当日记录', function (r) { return dayOf(r[0]) === day.date; }, summary);
  }

  // ---------- 初始化 ----------
  function init() {
    initTabs();

    // 曲名/世代按 sid 查表补到谱面行上（payload 里不重复存标题，省体积）
    (D.charts || []).forEach(function (c) {
      var s = D.songs[c.sid] || {};
      c.t = s.t || c.sid;
      c.gen = s.g || '';
      chartIndex.set(c.sid + '_' + c.d, c);
    });
    D.daily.forEach(function (day) { dailyIndex.set(day.date, day); });
    recentFirst = D.recs.slice().sort(function (a, b) { return b[0] - a[0]; });
    window.initYYJComparison(D, { dayOf: dayOf, modeOf: modeOf, esc: esc, songText: songText, openDrill: openDrill });
    document.addEventListener('click', handleDrill);
    $('#trend-date').addEventListener('submit', function (e) {
      e.preventDefault();
      drillDay($('select', this).value);
    });

    // 透视控件
    var rowSel = $('#pv-row'), colSel = $('#pv-col'), measSel = $('#pv-meas');
    Object.keys(DIMS).forEach(function (k) { rowSel.add(new Option(DIMS[k].label, k)); });
    Object.keys(DIMS).forEach(function (k) { colSel.add(new Option(DIMS[k].label, k)); });
    Object.keys(MEAS).forEach(function (k) { measSel.add(new Option(MEAS[k].label, k)); });
    rowSel.value = 'month'; colSel.value = 'diff'; measSel.value = 'plays';
    [rowSel, colSel, measSel].forEach(function (el) { el.addEventListener('change', renderPivot); });

    // 预设
    $$('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = b.dataset.preset.split(',');
        rowSel.value = p[0]; colSel.value = p[1]; measSel.value = p[2];
        renderPivot();
      });
    });

    // 筛选
    var from = $('#f-from'), to = $('#f-to'), gen = $('#f-gen');
    from.value = F.from; to.value = F.to;
    gen.add(new Option('全部世代', ''));
    D.meta.gens.forEach(function (g) { gen.add(new Option(g, g)); });
    [from, to].forEach(function (el) { el.addEventListener('change', function () { F.from = from.value; F.to = to.value; refreshFilters(); }); });
    gen.addEventListener('change', function () { F.gen = gen.value; refreshFilters(); });
    $$('.chip[data-diff]').forEach(function (b) {
      b.addEventListener('click', function () {
        var d = b.dataset.diff;
        if (F.diffs[d]) delete F.diffs[d]; else F.diffs[d] = true;
        b.setAttribute('aria-pressed', String(!!F.diffs[d]));
        refreshFilters();
      });
    });
    $$('.chip[data-scope]').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = b.dataset.scope;
        if (F.scopes[s]) delete F.scopes[s]; else F.scopes[s] = true;
        b.setAttribute('aria-pressed', String(!!F.scopes[s]));
        refreshFilters();
      });
    });

    renderPivot();

    // 目标规划
    $('#plan-target').value = Math.ceil(D.meta.total / 50) * 50;
    ['plan-target', 'plan-mode', 'plan-step'].forEach(function (id) {
      $('#' + id).addEventListener('input', renderPlan);
      $('#' + id).addEventListener('change', renderPlan);
    });
    renderPlan();

    // 谱面库
    libRows = D.charts.slice();
    $('#lib-filter').addEventListener('change', renderLibrary);
    $('#lib-q').addEventListener('input', renderLibrary);
    renderLibrary();

    // 明细
    ['#f-q', '#rec-q'].forEach(function (selector) {
      $(selector).addEventListener('input', function () { setSearch(this.value); });
    });
    $('#rec-reset').addEventListener('click', function () {
      from.value = to.value = gen.value = '';
      F.from = F.to = F.gen = '';
      F.diffs = {};
      F.scopes = {};
      $$('.chip[data-diff], .chip[data-scope]').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
      setSearch('');
      $('#rec-q').focus();
    });
    $('#drill-clear').addEventListener('click', function () {
      drill = null;
      recPage = 1;
      renderRecords();
      $('#rec-q').focus();
    });
    $('#rec-out').addEventListener('click', function (e) {
      var button = e.target.closest('[data-record]');
      if (!button) return;
      var panel = document.getElementById(button.getAttribute('aria-controls'));
      var open = panel.hidden;
      if (open && !panel.cells[0].innerHTML) panel.cells[0].innerHTML = playDetail(visibleRecords[Number(button.dataset.record)]);
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    });
    $('#rec-prev').addEventListener('click', function () { recPage--; renderRecords(); });
    $('#rec-next').addEventListener('click', function () { recPage++; renderRecords(); });
    renderRecords();

    // 自检：浏览器这边重算一遍关键数字，和 Node 的结果对不上就红字
    var el = document.getElementById('selfcheck');
    if (el && D.check) {
      var pv = pivotCompute(D.recs, 'month', 'diff', 'plays');
      var inBest = D.charts.filter(function (c) { return c.in; }).length;
      var ok = pv.grand === D.check.plays && inBest === D.check.best60 && D.charts.length === D.check.charts;
      el.className = ok ? 'tag g' : 'tag r';
      el.textContent = ok
        ? '自检通过 · 记录 ' + pv.grand + ' / 谱面 ' + D.charts.length + ' / 榜内 ' + inBest
        : '自检失败 · 透视 ' + pv.grand + '（应 ' + D.check.plays + '）／榜内 ' + inBest + '（应 ' + D.check.best60 + '）／谱面 ' + D.charts.length + '（应 ' + D.check.charts + '）';
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
