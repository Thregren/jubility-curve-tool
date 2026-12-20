/* 透视板前端：零依赖、零网络请求。
   - 数据全部由 report.mjs 预先算好，塞在 window.DATA 里（记录级是最小列数组）
   - 本文件只做四件事：切标签页 / 透视表 / 表格排序筛选分页 / 目标规划
   - 明细页默认每局一行，也可按歌曲分组。曲名旁带内联封面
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
  var songOfId = function (sid) {
    return (D.songs && D.songs[sid]) || (D.gridSongs && D.gridSongs[sid]) || { t: sid, g: '' };
  };
  var songOf = function (r) { return songOfId(r[1]); };
  var titleOf = function (r) { return songOf(r).t; };
  var genOf = function (r) { return songOf(r).g || '未分类'; };
  var scopeOf = function (r) { return r[8] ? 'PICK UP' : 'COMMON'; };
  var chartOf = function (r) { return r[1] + '_' + r[2]; };
  var modeOf = function (r) { return r[11] ? 'HARD' : r[14] ? 'EASY' : 'NORMAL'; };
  // 老/坏数据可能没有明细对象（r 只有 17 位），给个空对象让下游格式化函数走「—」
  var detailOf = function (r) { return r[17] || {}; };

  function f1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
  function f2(v) { return (Math.round(v * 100) / 100).toFixed(2); }
  function f0(v) { return String(Math.round(v)); }
  function intc(v) { return Math.round(v).toLocaleString('en-US'); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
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

  // 封面：payload 的 songs[sid].c 是内联 base64，没有就退回纯 CSS 占位图（0 字节）
  function coverHtml(sid, size) {
    var px = size || 40;
    var song = D.songs && D.songs[sid];
    var src = song && song.c;
    if (src) {
      return '<img class="cover" src="' + esc(src) + '" width="' + px + '" height="' + px
        + '" alt="" loading="lazy" decoding="async">';
    }
    return '<span class="cover cover-empty" aria-hidden="true">♪</span>';
  }
  // 曲名一律「封面 + 曲名」两列；titleHtml 必须是已经转义过的 HTML（songText 的输出）
  function songCell(sid, titleHtml) {
    return '<span class="song-cell">' + coverHtml(sid) + '<span>' + titleHtml + '</span></span>';
  }
  // 定数可能是 9.3 也可能是 6，别把 6 写成 6.0
  function lvText(v) { return v == null ? '—' : (Number.isInteger(v) ? String(v) : f1(v)); }

  // ---------- 标签页 ----------
  var activateTab = null;
  function currentTabId() {
    var b = $('nav.tabs button[aria-selected="true"]');
    return b && b.dataset.tab ? b.dataset.tab : 'overview';
  }
  function initTabs() {
    var btns = $$('nav.tabs button');
    function activate(id) {
      btns.forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.tab === id)); });
      $$('section.panel').forEach(function (p) { p.classList.toggle('on', p.id === 'tab-' + id); });
      try { if (history.replaceState) history.replaceState(null, '', '#' + id); } catch (e) { /* file:// 下个别浏览器不让改 */ }
    }
    activateTab = activate;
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
    diff: { label: '难度', order: Object.values(DIFF), of: function (r) { return DIFF[r[2]] || r[2]; } },
    lv: { label: '定数', of: function (r) { return String(r[3]); } },
    lvBand: { label: '定数段', order: ['≤7', '8 – 8.9', '9 – 9.9', '≥10'], of: function (r) { return band(r[3]); } },
    gen: { label: '世代', of: genOf },
    scope: { label: '榜池', of: scopeOf },
    mode: { label: '模式', order: ['NORMAL', 'HARD', 'EASY'], of: modeOf },
    grade: { label: '成绩段', order: ['EXC', 'SSS', 'SS', 'S', 'A', 'B', 'C', 'D', 'E'], of: function (r) { return gradeOf(r[5]); } },
    hour: { label: '时段', of: function (r) { return pad2(hourOf(r[0])) + ' 时'; } },
    dow: { label: '星期', order: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'], of: function (r) { return '周' + DOW[dowOf(r[0])]; } },
    title: { label: '曲目', of: titleOf },
    chart: { label: '谱面', of: function (r) { return titleOf(r) + ' · ' + (DIFF[r[2]] || r[2]); } }
  };
  var MEAS = {
    plays: { label: '游玩次数', countUnit: ' 局', d: 0, agg: function (a) { return a.length; } },
    charts: { label: '谱面数', countUnit: ' 张', total: '去重总计', d: 0, agg: function (a) { return new Set(a.map(function (r) { return r[1] + '_' + r[2]; })).size; } },
    songs: { label: '曲目数', countUnit: ' 首', total: '去重总计', d: 0, agg: function (a) { return new Set(a.map(function (r) { return r[1]; })).size; } },
    avgRate: { label: '平均达成率', unit: '%', total: '整体平均', d: 2, agg: function (a) { return meanColumn(a.filter(function (r) { return r[5] > 0; }), 4); } },
    maxRate: { label: '最佳达成率', unit: '%', total: '最高值', d: 2, agg: function (a) { return maxColumn(a, 4); } },
    maxRating: { label: '最佳单曲值', total: '最高值', d: 1, agg: function (a) { return maxColumn(a, 7); } },
    avgRating: { label: '平均单曲值', total: '整体平均', d: 2, agg: function (a) { return mean(a.map(function (r) { return r[7]; })); } },
    sumRating: { label: '单曲值合计', d: 1, agg: function (a) { return a.reduce(function (s, r) { return s + r[7]; }, 0); } },
    avgScore: { label: '平均分', total: '整体平均', d: 0, agg: function (a) { return mean(a.map(function (r) { return r[5]; })); } },
    maxScore: { label: '最高分', total: '最高值', d: 0, agg: function (a) { return maxColumn(a, 5); } },
    exc: { label: 'EXC 次数', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] >= 1000000; }).length; } },
    sss: { label: 'SSS 及以上', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] >= 980000; }).length; } },
    hardPlays: { label: 'HARD 局数', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[11]; }).length; } },
    fcPlays: { label: 'FC 局数', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[9]; }).length; } },
    excPlays: { label: 'EXC 局数', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[12]; }).length; } },
    avgSlow: { label: '平均 SLOW 数', total: '整体平均', d: 1, agg: function (a) { return meanColumn(a, 15); } },
    avgDelay: { label: '平均判定延迟', unit: ' ms', total: '整体平均', d: 1, agg: function (a) { return meanColumn(a, 10); } },
    fastRate: { label: '平均 FAST 数', total: '整体平均', d: 1, agg: function (a) { return meanColumn(a, 16); } },
    valid: { label: '有效局数', countUnit: ' 局', d: 0, agg: function (a) { return a.filter(function (r) { return r[5] > 0; }).length; } },
    offRate: { label: 'GREAT～POOR 占比', unit: '%', total: '整体平均', d: 2, agg: function (a) { return meanDetail(a, 'off', 100); } },
    missRate: { label: 'MISS 率', unit: '%', total: '整体平均', d: 2, agg: function (a) { return meanDetail(a, 'miss', 100); } },
    comboRate: { label: '平均连击率', unit: '%', total: '整体平均', d: 2, agg: function (a) { return meanDetail(a, 'comboRate', 100); } },
    avgNps: { label: '平均谱面密度', unit: ' / 秒', total: '整体平均', d: 2, agg: function (a) { return meanDetail(a, 'nps', 1); } }
  };

  function emptyFilters() { return { from: '', to: '', diffs: {}, scopes: {}, gen: '', text: '' }; }
  // 透视表与普通明细共用筛选。打开歌曲历史时，单独维护这一首歌的筛选。
  var F = emptyFilters();
  // opts.keepAllDiffs：跳过难度筛选（分组视图用它把整首歌的记录都留着，难度只用来挑歌）
  function filtered(records, opts) {
    var filters = (opts && opts.filters) || F;
    var keepAllDiffs = !!(opts && opts.keepAllDiffs);
    var q = filters.text.trim().toLowerCase();
    var byDiff = Object.keys(filters.diffs).length > 0;
    var byScope = Object.keys(filters.scopes).length > 0;
    return (records || D.recs).filter(function (r) {
      if (filters.from || filters.to) {
        var date = dayOf(r[0]);
        if ((filters.from && date < filters.from) || (filters.to && date > filters.to)) return false;
      }
      if (byDiff && !keepAllDiffs && !filters.diffs[r[2]]) return false;
      if (byScope && !filters.scopes[r[8]]) return false;
      if (filters.gen && genOf(r) !== filters.gen) return false;
      if (q) {
        var hay = (titleOf(r) + ' ' + genOf(r) + ' ' + (DIFF[r[2]] || '')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function filterLabels(filters) {
    return [
      filters.from && '从 ' + filters.from, filters.to && '到 ' + filters.to,
      Object.keys(filters.diffs).map(function (d) { return DIFF[d]; }).join(' / '),
      Object.keys(filters.scopes).map(function (scope) { return Number(scope) ? 'PICK UP' : 'COMMON'; }).join(' / '),
      filters.gen, filters.text.trim() && '关键词 ' + filters.text.trim()
    ].filter(Boolean);
  }

  function pivotKeys(groups, dimension) {
    var order = dimension.order;
    var keys = Array.from(groups.keys());
    if (!order) return keys.sort(natCmp);
    var positions = new Map(order.map(function (key, i) { return [key, i]; }));
    return keys.sort(function (a, b) {
      return (positions.get(a) ?? order.length) - (positions.get(b) ?? order.length) || natCmp(a, b);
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
    var rowsArr = pivotKeys(rowGroups, R), colsArr = pivotKeys(colGroups, C);
    var grid = rowsArr.map(function (a) {
      return colsArr.map(function (b) {
        var list = cells.get(a).get(b);
        return list ? { v: M.agg(list), n: list.length } : null;
      });
    });
    var rowTot = rowsArr.map(function (a) { return M.agg(rowGroups.get(a)); });
    var colTot = colsArr.map(function (b) { return M.agg(colGroups.get(b)); });
    return {
      rowsArr: rowsArr, colsArr: colsArr, grid: grid, rowTot: rowTot, colTot: colTot, grand: M.agg(rows),
      rowCount: rowsArr.map(function (a) { return rowGroups.get(a).length; }),
      colCount: colsArr.map(function (b) { return colGroups.get(b).length; })
    };
  }

  function pivotHeading(value, key) {
    if (key === 'diff' && Object.values(DIFF).includes(value)) {
      var short = { BASIC: 'BASIC', ADVANCED: 'ADV', EXTREME: 'EXT' }[value];
      return '<span class="diff-' + value + '"><span class="pivot-diff-full">' + value
        + '</span><abbr class="pivot-diff-short" title="' + value + '">' + short + '</abbr></span>';
    }
    return '<span class="pivot-key-label" title="' + esc(value) + '">' + songText(value) + '</span>';
  }

  var pivotSelection;
  function renderPivot() {
    var rowKey = $('#pv-row').value, colKey = $('#pv-col').value, measKey = $('#pv-meas').value;
    var measure = MEAS[measKey];
    var rowLabel = DIMS[rowKey].label, colLabel = DIMS[colKey].label;
    var rows = filtered();
    var p = pivotCompute(rows, rowKey, colKey, measKey);
    pivotSelection = { data: p, rowKey: rowKey, colKey: colKey };
    var preset = [rowKey, colKey, measKey].join(',');
    $$('.pivot-presets [data-preset]').forEach(function (button) {
      button.setAttribute('aria-pressed', String(button.dataset.preset === preset));
    });
    $('#pv-swap').disabled = rowKey === colKey;
    var active = filterLabels(F);
    var filterCount = $('#pv-filter-count');
    filterCount.hidden = !active.length;
    filterCount.textContent = '已筛选 ' + active.length + ' 项';
    filterCount.title = active.join(' · ');
    $('#pv-clear').disabled = !active.length;

    var number = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: measure.d, maximumFractionDigits: measure.d });
    function textOf(value) {
      return Number.isFinite(value) ? number.format(value) + (measure.unit || '') : '—';
    }
    var totalLabel = measure.total || '合计';
    $('#pv-view').textContent = rowLabel + ' × ' + colLabel;
    $('#pv-metric').textContent = measure.label;
    $('#pv-metric-value').textContent = rows.length && p.grand != null ? textOf(p.grand) + (measure.countUnit || '') : '—';
    var host = $('#pv-out');
    var scale = $('#pv-scale');
    $('#pv-guide').hidden = !rows.length;
    if (!rows.length) {
      $('#pv-summary').textContent = '当前筛选下没有游玩记录';
      host.innerHTML = '<p class="empty-state">可调整或清除筛选后再看。</p>';
      return;
    }

    var first = rows[0][0], last = first;
    rows.forEach(function (r) { first = Math.min(first, r[0]); last = Math.max(last, r[0]); });
    var start = dayOf(first), end = dayOf(last);
    $('#pv-summary').textContent = (start === end ? start : start + ' 至 ' + end)
      + (measKey === 'plays' ? '' : ' · ' + intc(rows.length) + ' 局');

    function valueButton(value, row, col, count) {
      var label = [p.rowsArr[row], p.colsArr[col]].filter(function (item) { return item != null; }).join(' / ');
      var text = textOf(value);
      var detail = [label || '全部', measure.label + ' ' + text];
      if (measKey !== 'plays') detail.push(intc(count) + ' 局记录');
      detail.push('查看明细');
      var hint = esc(detail.join(' · '));
      return '<button class="pivot-value" data-pivot-row="' + row + '" data-pivot-col="' + col
        + '" aria-label="' + hint + '" title="' + hint + '">' + esc(text) + '</button>';
    }
    var lo = Infinity, hi = -Infinity;
    p.grid.forEach(function (line) {
      line.forEach(function (c) {
        if (c && Number.isFinite(c.v)) {
          lo = Math.min(lo, c.v);
          hi = Math.max(hi, c.v);
        }
      });
    });
    scale.hidden = !(hi > lo);
    if (!scale.hidden) {
      $('#pv-low').textContent = textOf(lo);
      $('#pv-high').textContent = textOf(hi);
    }
    var shade = function (v) {
      return hi === lo ? 12 : (4 + 34 * ((v - lo) / (hi - lo))).toFixed(1);
    };
    var rowMax = measure.total ? 0 : Math.max.apply(null, p.rowTot);
    var h = '<table class="pivot"><thead><tr><th class="pivot-key" scope="col">' + esc(rowLabel) + '</th>';
    p.colsArr.forEach(function (c) {
      h += '<th class="n" scope="col">' + pivotHeading(c, colKey) + '</th>';
    });
    h += '<th class="n pivot-total" scope="col">' + totalLabel + '</th></tr></thead><tbody>';
    p.rowsArr.forEach(function (a, i) {
      h += '<tr><th class="pivot-key" scope="row">' + pivotHeading(a, rowKey) + '</th>';
      p.grid[i].forEach(function (c, j) {
        if (!c) { h += '<td class="n pivot-empty" title="这个组合没有游玩记录">—</td>'; return; }
        h += '<td class="n heat"' + (Number.isFinite(c.v) ? ' style="--heat:' + shade(c.v) + '%"' : '') + '>'
          + valueButton(c.v, i, j, c.n) + '</td>';
      });
      var bar = rowMax > 0 ? ' style="--pv-bar:' + (100 * p.rowTot[i] / rowMax).toFixed(1) + '%"' : '';
      h += '<td class="n pivot-total"' + bar + '>' + valueButton(p.rowTot[i], i, -1, p.rowCount[i]) + '</td></tr>';
    });
    h += '</tbody><tfoot><tr><th class="pivot-key" scope="row">' + totalLabel + '</th>';
    p.colTot.forEach(function (v, j) { h += '<td class="n">' + valueButton(v, -1, j, p.colCount[j]) + '</td>'; });
    host.innerHTML = h + '<td class="n pivot-grand">' + valueButton(p.grand, -1, -1, rows.length) + '</td></tr></tfoot></table>';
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
      h += '<tr><td class="name"><a href="#detail" data-song="' + esc(x.c.sid) + '">'
        + songCell(x.c.sid, songText(x.c.t)) + '</a></td>'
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
      { k: 't', label: '曲目', cls: 'name', html: function (c) { return '<a href="#detail" data-song="' + esc(c.sid) + '">' + songCell(c.sid, songText(c.t)) + '</a>'; } },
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
  var recPages = 1;
  var REC_PER = 60;        // 平铺视图：一页 60 条记录
  var GROUP_PER = 30;      // 分组视图：一页 30 首曲目
  var recView = 'flat';
  var drill = null;
  var drillStack = [];     // 「返回」用：记下点之前所在 tab / 滚动位置 / 上一次下钻
  var visibleRecords = [];
  var visibleGroups = [];
  var chartIndex = new Map();
  var dailyIndex = new Map();
  var recentFirst;
  var groupCache = { key: '', groups: [] };   // 分组只算一次，翻页/切视图复用

  var DIFFS = [1, 2, 3];

  // 表头列数是 colspan 的唯一来源：加/删列只改这里，表头与展开行永远一致
  var REC_COLS = {
    flat: [
      { label: '日期' }, { label: '时间' }, { label: '曲目', cls: 'name' }, { label: '难度' },
      { label: '定数', cls: 'n' }, { label: '分数', cls: 'n' }, { label: '成绩' },
      { label: '达成率', cls: 'n' }, { label: '单曲值', cls: 'n' }, { label: '延迟 ms', cls: 'n' },
      { label: '备注' }
    ],
    // 分组视图：曲目一列 + 一个 flex 容器装三格（不要三列固定宽度，窄屏会被挤爆）
    group: [
      { label: '曲目', cls: 'name' },
      { label: 'BASIC / ADVANCED / EXTREME', html: '<span class="diff-BASIC">BASIC</span> / <span class="diff-ADVANCED">ADVANCED</span> / <span class="diff-EXTREME">EXTREME</span>' }
    ]
  };
  function recordCols(view) { return REC_COLS[view === 'group' ? 'group' : 'flat']; }
  function recordColSpan(view) { return recordCols(view).length; }
  function recordHeadHtml(view) {
    return '<tr>' + recordCols(view).map(function (c) {
      return '<th' + (c.cls ? ' class="' + c.cls + '"' : '') + '>' + (c.html || esc(c.label)) + '</th>';
    }).join('') + '</tr>';
  }

  function recordFilters() { return (drill && drill.filters) || F; }
  function filtersForControl(el) { return el.closest('#tab-detail') ? recordFilters() : F; }

  function syncDiffChips() {
    $$('.chip[data-diff]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(!!filtersForControl(b).diffs[b.dataset.diff]));
    });
  }
  function syncScopeChips() {
    $$('.chip[data-scope]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(!!F.scopes[b.dataset.scope]));
    });
  }
  function hasSongScope() { return !!(drill && drill.sid); }
  function recordView() { return hasSongScope() ? 'flat' : recView; }
  function syncViewChips() {
    var picker = $('#rec-view');
    if (!picker) return;
    picker.hidden = hasSongScope();
    var view = recordView();
    $$('[data-view]', picker).forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.view === view));
    });
  }

  function refreshFilters(filters = F) {
    recPage = 1;
    if (filters === F) {
      syncScopeChips();
      renderPivot();
    }
    renderRecords();
  }
  function setSearch(value, filters) {
    filters.text = value;
    $('#f-q').value = F.text;
    refreshFilters(filters);
  }
  function openDrill(label, matches, context, sid) {
    drillStack.push({
      tab: currentTabId(),
      scrollY: window.scrollY || window.pageYOffset || 0,
      scrolls: $$('.scroll').map(function (el) { return el.scrollTop; }),
      drill: drill,
      recPage: recPage,
      recView: recView,
    });
    if (drillStack.length > 20) drillStack.shift();
    drill = {
      label: label, matches: matches, context: context || '',
      sid: sid, filters: sid ? emptyFilters() : null
    };
    recPage = 1;
    $('nav.tabs button[data-tab="detail"]').click();
    renderRecords();
    updateDrillBack();
    $('#drill-label').focus();
  }

  function updateDrillBack() {
    var btn = $('#drill-back');
    if (btn) btn.hidden = !drillStack.length;
  }

  function drillBack() {
    var prev = drillStack.pop();
    if (!prev) return;
    drill = prev.drill;
    recPage = prev.recPage;
    recView = prev.recView;
    if (activateTab) activateTab(prev.tab);
    renderRecords();
    updateDrillBack();
    $$('.scroll').forEach(function (el, i) {
      if (prev.scrolls && prev.scrolls[i] != null) el.scrollTop = prev.scrolls[i];
    });
    try { window.scrollTo(0, prev.scrollY || 0); } catch (e) {}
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
    // 下钻标题也带封面（drill.sid 由曲目下钻传入；按日期下钻时没有）
    $('#drill-label').innerHTML = drill.sid ? songCell(drill.sid, esc(drill.label)) : esc(drill.label);
    var valid = MEAS.valid.agg(rows);
    var delayCount = rows.filter(function (r) { return Number.isFinite(r[10]); }).length;
    var delay = MEAS.avgDelay.agg(rows);
    var metrics = [
      ['筛选后游玩', intc(rows.length), intc(valid) + ' 有效'],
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
    }).join('') + '</dl><a href="#detail" data-song="' + esc(r[1]) + '">查看这首歌的游玩记录</a></div>';
  }

  // ---------- 明细：分组视图（需求 4） ----------
  // 一次 O(n) 把记录按 sid 聚成「一首一行」：三格用谱面表（chartIndex）+ 该曲记录自己算，
  // 不新增 payload 字段。rows 已应用日期/榜池/世代/关键词/下钻筛选，难度筛选不参与（只用来挑歌）。
  function buildGroups(rows, index) {
    var bySid = new Map();
    (rows || []).forEach(function (r) {
      var g = bySid.get(r[1]);
      if (!g) {
        g = { sid: r[1], rows: [], byDiff: { 1: [], 2: [], 3: [] } };
        bySid.set(r[1], g);
      }
      g.rows.push(r);
      if (g.byDiff[r[2]]) g.byDiff[r[2]].push(r);
    });
    var lookup = function (key) {
      return index && typeof index.get === 'function' ? (index.get(key) || null) : null;
    };
    var out = [];
    bySid.forEach(function (g) {
      var song = songOfId(g.sid);
      var group = {
        sid: g.sid, t: song.t || g.sid, gen: song.g || '',
        plays: g.rows.length, best: 0, cells: {}, first: null, last: null
      };
      DIFFS.forEach(function (d) {
        var list = g.byDiff[d];
        var cell = { d: d, n: 0, lv: null, br: null, bR: null, in: null, first: null, last: null };
        if (list.length) {
          var chart = lookup(g.sid + '_' + d);
          var bestRate = null, bestRating = null, firstT = null, lastT = null;
          list.forEach(function (r) {
            if (r[5] > 0 && (bestRate == null || r[4] > bestRate)) bestRate = r[4];
            if (bestRating == null || r[7] > bestRating) bestRating = r[7];
            if (firstT == null || r[0] < firstT) firstT = r[0];
            if (lastT == null || r[0] > lastT) lastT = r[0];
          });
          var hasChartBest = chart && chart.vp > 0 && chart.br != null;
          cell.n = list.length;
          cell.lv = chart && chart.lv != null ? chart.lv : list[0][3];
          cell.br = hasChartBest ? chart.br : bestRate;
          cell.bR = chart && chart.vp > 0 && chart.bR != null ? chart.bR : bestRating;
          cell.in = chart ? !!chart.in : null;
          cell.first = chart && chart.f ? chart.f : (firstT == null ? null : dayOf(firstT));
          cell.last = chart && chart.l ? chart.l : (lastT == null ? null : dayOf(lastT));
        }
        group.cells[d] = cell;
        if (cell.bR != null && cell.bR > group.best) group.best = cell.bR;
        if (cell.first && (!group.first || cell.first < group.first)) group.first = cell.first;
        if (cell.last && (!group.last || cell.last > group.last)) group.last = cell.last;
      });
      out.push(group);
    });
    return out;
  }

  // 难度筛选在分组视图里只决定「哪些歌入选」：至少有一个被选难度的歌留下，
  // 格子与展开面板照常显示这首歌的全部难度（否则会显示成没打过）
  function selectGroups(groups, diffs) {
    var picked = Object.keys(diffs || {}).filter(function (k) { return diffs[k]; });
    if (!picked.length) return groups.slice();
    return groups.filter(function (g) {
      return picked.some(function (d) { return g.cells[d] && g.cells[d].n > 0; });
    });
  }

  // 默认排序：三难度里最好的单曲值降序，同分看局数、再看曲名（自然序）
  function sortGroups(groups) {
    return groups.slice().sort(function (a, b) {
      if (b.best !== a.best) return b.best - a.best;
      if (b.plays !== a.plays) return b.plays - a.plays;
      return natCmp(a.t, b.t);
    });
  }

  // 缓存键：只含影响分组的筛选（难度筛选不影响分组，所以不进 key）
  function groupSignature(rows) {
    return JSON.stringify([
      F.from, F.to, F.gen, F.text.trim(),
      Object.keys(F.scopes).filter(function (k) { return F.scopes[k]; }).sort(),
      drill ? drill.label : '', rows.length
    ]);
  }
  function groupsFor(rows) {
    var key = groupSignature(rows);
    if (groupCache.key !== key) {
      groupCache.key = key;
      groupCache.groups = sortGroups(buildGroups(rows, chartIndex));
    }
    return groupCache.groups;
  }

  function cellText(cell) {
    return lvText(cell.lv) + ' · ' + (cell.br == null ? '—' : f1(cell.br) + '%') + ' · '
      + (cell.bR == null ? '—' : f1(cell.bR)) + ' · ' + cell.n + ' 局';
  }
  function cellHtml(cell) {
    if (!cell || !cell.n) return '<span class="diff-cell diff-none">—</span>';
    return '<span class="diff-cell" aria-label="' + esc(DIFF[cell.d] + ' ' + cellText(cell)) + '">'
      + '<b class="diff-' + DIFF[cell.d] + '">' + lvText(cell.lv) + '</b> · '
      + (cell.br == null ? '—' : f1(cell.br) + '%') + ' · '
      + (cell.bR == null ? '—' : f1(cell.bR)) + ' · ' + cell.n + ' 局</span>';
  }

  function groupRowHtml(g, i, colspan) {
    var panel = 'group-' + i;
    return '<tr class="record-group"><td class="name">'
      + '<span class="record-name"><a class="record-song" href="#detail" data-song="' + esc(g.sid) + '">'
      + songCell(g.sid, songText(g.t)) + '</a>'
      + '<button class="record-toggle" data-record="' + i + '" aria-controls="' + panel
      + '" aria-expanded="false" aria-label="展开 ' + esc(g.t) + ' 的谱面概况"></button></span></td>'
      + '<td class="diff-cell-wrap"><span class="diff-cells">'
      // 用空格连接：.diff-cells 是 flex 时空白被忽略，没有 CSS 时至少还有间隔
      + DIFFS.map(function (d) { return cellHtml(g.cells[d]); }).join(' ') + '</span></td></tr>'
      + '<tr class="record-expand" id="' + panel + '" hidden><td colspan="' + colspan + '"></td></tr>';
  }

  // 展开面板：列出打过的难度及全曲的游玩历史入口。
  function groupDetail(g) {
    if (!g) return '';
    var blocks = DIFFS.filter(function (d) { return g.cells[d] && g.cells[d].n; }).map(function (d) {
      var cell = g.cells[d];
      var fields = [
        ['定数', lvText(cell.lv)],
        ['最佳达成率', cell.br == null ? '—' : f2(cell.br) + '%'],
        ['最佳单曲值', cell.bR == null ? '—' : f1(cell.bR)],
        ['局数', intc(cell.n)],
        ['首次日', cell.first || '—'],
        ['最近日', cell.last || '—'],
        ['在 best60', cell.in == null ? '未知' : cell.in ? '是' : '否']
      ];
      return '<div class="group-diff"><h4><span class="diff-' + DIFF[d] + '">' + DIFF[d] + '</span> '
        + '<span class="muted">Lv.' + esc(lvText(cell.lv)) + '</span></h4><dl>'
        + fields.map(function (f) {
          return '<div><dt>' + f[0] + '</dt><dd>' + esc(f[1]) + '</dd></div>';
        }).join('') + '</dl></div>';
    });
    return '<div class="group-detail">'
      + (blocks.length ? blocks.join('') + '<div class="group-history"><a class="btn" href="#detail" data-song="'
        + esc(g.sid) + '">查看这首歌的游玩记录</a></div>' : '<p class="note">这首歌在当前筛选下没有记录。</p>')
      + '</div>';
  }

  function renderRecords() {
    var view = recordView();
    var filters = recordFilters();
    var search = $('#rec-q');
    if (search.value !== filters.text) search.value = filters.text;
    syncDiffChips();
    syncViewChips();
    // rows：用于下钻摘要与平铺视图
    var rows = filtered(recentFirst, { filters: filters });
    if (drill) rows = rows.filter(drill.matches);
    renderDrillSummary(rows);

    // base：留全全部难度，供分组视图聚合（难度筛选只挑歌）
    var base = view === 'group' ? filtered(recentFirst, { keepAllDiffs: true }) : rows;
    if (view === 'group' && drill) base = base.filter(drill.matches);
    var groups = view === 'group' ? selectGroups(groupsFor(base), filters.diffs) : null;

    var per = view === 'group' ? GROUP_PER : REC_PER;
    var total = view === 'group' ? groups.length : rows.length;
    recPages = Math.max(1, Math.ceil(total / per));
    recPage = Math.min(Math.max(1, recPage), recPages);

    var h = '<table><thead>' + recordHeadHtml(view) + '</thead><tbody>';
    var colspan = recordColSpan(view);
    if (view === 'group') {
      visibleRecords = [];
      visibleGroups = groups.slice((recPage - 1) * per, recPage * per);
      visibleGroups.forEach(function (g, i) { h += groupRowHtml(g, i, colspan); });
    } else {
      visibleGroups = [];
      visibleRecords = rows.slice((recPage - 1) * per, recPage * per);
      visibleRecords.forEach(function (r, i) {
        var panel = 'play-' + i;
        h += '<tr><td>' + dayOf(r[0]) + '</td>'
          + '<td class="muted">' + pad2(hourOf(r[0])) + ':' + pad2(new Date(r[0] * 1000 + TZ).getUTCMinutes()) + '</td>'
          + '<td class="name"><span class="record-name"><a class="record-song" href="#detail" data-song="' + esc(r[1]) + '">'
          + songCell(r[1], songText(titleOf(r))) + '</a>'
          + '<button class="record-toggle" data-record="' + i + '" aria-controls="' + panel
          + '" aria-expanded="false" aria-label="展开这一局的判定"></button></span></td>'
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
          + '<tr class="record-expand" id="' + panel + '" hidden><td colspan="' + colspan + '"></td></tr>';
      });
    }
    h += '</tbody></table>';
    var active = filterLabels(filters);
    $('#rec-filters').hidden = !active.length;
    $('#rec-filter-label').textContent = active.length
      ? (hasSongScope() ? '' : '共用筛选 · ') + active.join(' · ') : '';
    $('#rec-reset').textContent = hasSongScope() ? '清除歌曲筛选' : '清除共用筛选';
    $('#rec-out').innerHTML = total ? h
      : '<p class="empty-state">' + (view === 'group' ? '当前筛选没有符合条件的曲目。' : '当前筛选没有符合条件的记录。') + '</p>';
    var pageSummary = view === 'group'
      ? '共 ' + intc(total) + ' 首曲目　·　第 ' + recPage + ' / ' + recPages + ' 页'
      : '共 ' + intc(total) + ' 条　·　第 ' + recPage + ' / ' + recPages + ' 页';
    $$('[data-record-pagination]').forEach(function (form) {
      var input = form.elements.page;
      input.max = recPages;
      input.value = recPage;
      input.disabled = $('button[type="submit"]', form).disabled = recPages === 1;
      $('[data-page-summary]', form).textContent = pageSummary;
      $$('[data-page-action]', form).forEach(function (button) {
        var action = button.dataset.pageAction;
        button.disabled = action === 'first' || action === 'prev' ? recPage === 1 : recPage === recPages;
      });
    });
  }

  function goToRecordPage(page, fromBottom) {
    if (!Number.isInteger(page)) return;
    recPage = page;
    renderRecords();
    var results = $('#rec-out');
    results.scrollTop = 0;
    if (fromBottom) {
      results.focus({ preventScroll: true });
      results.scrollIntoView({ block: 'start', inline: 'nearest' });
    }
  }

  function initRecordPagination() {
    $$('[data-record-pagination]').forEach(function (form) {
      var fromBottom = form.dataset.recordPagination === 'bottom';
      form.addEventListener('click', function (event) {
        var button = event.target.closest('[data-page-action]');
        if (!button) return;
        var pages = { first: 1, prev: recPage - 1, next: recPage + 1, last: recPages };
        goToRecordPage(pages[button.dataset.pageAction], fromBottom);
      });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        goToRecordPage(form.elements.page.valueAsNumber, fromBottom);
      });
    });
  }

  function handleDrill(e) {
    var target = e.target.closest('[data-day], [data-song], [data-pivot-row]');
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
      var sid = selection.song;
      var song = songOfId(sid);
      openDrill(song.t, function (r) { return r[1] === sid; }, '', sid);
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

  // ---------- 定数一览（jubeat Level 10 风格网格） ----------
  // 9 色环；'—'（0 分 / 老数据）走中性色，别把没出分的谱面画成 E。
  var GRID_GRADE_COLORS = {
    EXC: '#ffd166', SSS: '#f7b731', SS: '#f2705a', S: '#f79a3e',
    A: '#7ec8e3', B: '#8ea6f4', C: '#b8c0cc', D: '#9aa3b2', E: '#7d8694'
  };
  var GRID_NEUTRAL = '#8a94a6';
  var GRID_DIFF = { 1: 'BSC', 2: 'ADV', 3: 'EXT' };

  function gradeColor(gr) {
    var key = String(gr == null ? '' : gr).toUpperCase();
    return GRID_GRADE_COLORS[key] || GRID_NEUTRAL;
  }
  function gridGradeOf(c) {
    if (c && c.gr && c.gr !== '—') return String(c.gr).toUpperCase();
    return '—';
  }
  // 达成率和单曲值均大于 0 的成绩进入一览表统计。
  function gridHasScore(c) {
    if (!c) return false;
    var rate = Number(c.br);
    var rating = Number(c.bR);
    return Number.isFinite(rate) && rate > 0 && Number.isFinite(rating) && rating > 0;
  }
  function gridBest(a, b, key, tie) {
    if (!a || !b) return a || b;
    return b[key] > a[key] || (b[key] === a[key] && b[tie] > a[tie]) ? b : a;
  }
  function gridScoresByChart(recs) {
    var index = new Map();
    recs.forEach(function (r) {
      var mode = modeOf(r);
      if (mode === 'EASY' || !Number.isFinite(r[5]) || r[5] <= 0) return;
      var key = chartOf(r);
      if (!index.has(key)) index.set(key, {});
      var modes = index.get(key);
      var best = modes[mode] || (modes[mode] = {});
      var play = { br: Number(r[4]) || 0, bR: Number(r[7]) || 0, bS: r[5], gr: gradeOf(r[5]) };
      best.score = gridBest(best.score, play, 'bS', 'br');
      if (gridHasScore(play)) best.rate = gridBest(best.rate, play, 'br', 'bS');
    });
    return index;
  }
  function gridChartWithScores(c, scores) {
    var normal = scores.NORMAL || {};
    var hard = scores.HARD || {};
    var rate = gridBest(normal.rate, hard.rate, 'br', 'bS');
    var score = gridBest(normal.score, hard.score, 'bS', 'br');
    // 汇总和排序每张谱面只取一次，使用普通与 Hard 中的较高成绩。
    return Object.assign({}, c, {
      gridScores: scores,
      br: rate ? rate.br : 0,
      bR: rate ? rate.bR : 0,
      bS: score ? score.bS : 0,
      gr: gridGradeOf(score)
    });
  }
  // 10 级按精确定数分组，10 级以下按整数等级分组。
  function bandOf(lv) {
    var n = Number(lv);
    if (!Number.isFinite(n)) return null;
    return n >= 10 ? (Math.round(n * 10) / 10).toFixed(1) : String(Math.floor(n));
  }
  // 统计没有覆盖的 10 级谱面由全曲库补入，catalog:true 表示没有可展开的成绩。
  function mergeGridCatalog(played, catalog) {
    var list = Array.isArray(played) ? played.slice() : [];
    var known = new Set(list.map(function (c) { return c.sid + '_' + c.d; }));
    (Array.isArray(catalog) ? catalog : []).forEach(function (x) {
      if (!x || x.sid == null || x.d == null) return;
      var key = x.sid + '_' + x.d;
      if (known.has(key)) return;
      known.add(key);
      list.push({
        sid: x.sid, d: Number(x.d), lv: Number(x.lv), scope: '',
        br: 0, bR: 0, bS: 0, gr: '—', p: 0, vp: 0, in: false,
        cut: 0, gap: 0, rte: 0, sens: 0, bench: null, bg: null, pot: 0,
        f: '', l: '', ids: 0, rk: 0, catalog: true
      });
    });
    return list;
  }
  // chip 是多选 OR：'ten'=10 级全部、'le99'=10 以下、'all'=全部、其余是精确定数
  function gridSelectCharts(charts, selected) {
    var list = Array.isArray(charts) ? charts : [];
    var keys = Object.keys(selected || {}).filter(function (k) { return selected[k]; });
    if (!keys.length || keys.indexOf('all') >= 0) return list.slice();
    return list.filter(function (c) {
      if (!c || c.lv == null || c.lv === '') return false;
      var lv = Number(c.lv);
      if (!Number.isFinite(lv)) return false;
      return keys.some(function (k) {
        if (k === 'ten') return lv >= 10;
        if (k === 'le99') return lv < 10;
        var exact = Number(k);
        return Number.isFinite(exact) && Math.abs(lv - exact) < 1e-9;
      });
    });
  }
  // 组内排序；'lv' 是先定数降序再达成率降序（默认），'rate'/'score' 换主键
  function gridComparator(mode) {
    return function (a, b) {
      var d = 0;
      if (mode === 'score') d = (Number(b.bS) || 0) - (Number(a.bS) || 0);
      else if (mode === 'rate') d = (Number(b.br) || 0) - (Number(a.br) || 0);
      else {
        d = (Number(b.lv) || 0) - (Number(a.lv) || 0);
        if (!d) d = (Number(b.br) || 0) - (Number(a.br) || 0);
      }
      if (!d) d = (Number(b.bS) || 0) - (Number(a.bS) || 0);
      if (!d) d = (Number(b.br) || 0) - (Number(a.br) || 0);
      if (!d) d = (Number(b.lv) || 0) - (Number(a.lv) || 0);
      if (!d) return String(a.sid).localeCompare(String(b.sid), 'zh-Hans-CN', { numeric: true });
      return d;
    };
  }
  function buildGridGroups(charts, sort) {
    var buckets = new Map();
    (charts || []).forEach(function (c) {
      if (!c || c.lv == null || c.lv === '') return;
      var band = bandOf(c.lv);
      if (band == null) return;
      if (!buckets.has(band)) buckets.set(band, []);
      buckets.get(band).push(c);
    });
    var cmp = gridComparator(sort || 'lv');
    var groups = [];
    buckets.forEach(function (items, band) {
      var sorted = items.slice().sort(cmp);
      var rates = sorted.filter(gridHasScore).map(function (c) { return Number(c.br); });
      groups.push({
        band: band, lv: Number(band),
        n: sorted.length, valid: rates.length,
        avg: rates.length ? mean(rates) : null,
        max: rates.length ? Math.max.apply(null, rates) : null,
        charts: sorted
      });
    });
    groups.sort(function (a, b) { return b.lv - a.lv; });
    return groups;
  }
  // 小结使用谱面的有效成绩，每张谱面计一次。
  function gridSummary(charts) {
    var list = (Array.isArray(charts) ? charts : []).filter(function (c) {
      return c && c.lv != null && c.lv !== '' && Number.isFinite(Number(c.lv));
    });
    var valid = list.filter(gridHasScore);
    var rates = valid.map(function (c) { return Number(c.br); });
    var best = null, worst = null;
    valid.forEach(function (c) {
      var rate = Number(c.br);
      if (!best || rate > Number(best.br) || (rate === Number(best.br) && String(c.sid) < String(best.sid))) best = c;
      if (!worst || rate < Number(worst.br) || (rate === Number(worst.br) && String(c.sid) < String(worst.sid))) worst = c;
    });
    return {
      n: list.length, valid: valid.length, unscored: list.length - valid.length,
      unplayed: list.filter(function (c) { return c && c.catalog === true; }).length,
      avg: rates.length ? mean(rates) : null,
      max: rates.length ? Math.max.apply(null, rates) : null,
      min: rates.length ? Math.min.apply(null, rates) : null,
      best: best, worst: worst,
      exc: valid.filter(function (c) { return gridGradeOf(c) === 'EXC'; }).length,
      belowS: valid.filter(function (c) { return Number(c.br) < 90; }).length
    };
  }
  function gridCoverHtml(c) {
    var song = songOfId(c.sid);
    var src = song && song.c;
    if (src) {
      return '<img src="' + esc(src) + '" alt="" loading="lazy" decoding="async" width="96" height="96">';
    }
    // 老报告没有内联封面：--tint 底块 + 曲名首字，绝不显示裂图
    var title = song && song.t ? String(song.t).trim() : '';
    var initial = title ? Array.from(title)[0] : '♪';
    return '<span class="grid-blank" aria-hidden="true">' + esc(initial) + '</span>';
  }
  // 评级图标：复用 report.mjs 内联的 9 张；老报告没有就退化成彩色文字角标
  function gridGradeIconHtml(grade, color) {
    var src = D.gradeIcons && D.gradeIcons[grade];
    if (src) {
      return '<img class="grid-grade" src="' + esc(src) + '" alt="' + esc(grade)
        + '" width="20" height="20" loading="lazy" decoding="async">';
    }
    return '<span class="grid-grade grid-grade-text" style="--grade:' + color + '">' + esc(grade) + '</span>';
  }
  function gridCellScores(c, meas) {
    if (!c.gridScores) {
      var legacy = gridHasScore(c) ? c : null;
      return { normal: legacy, hard: null, best: legacy, showHard: false };
    }
    var normal = c.gridScores.NORMAL && c.gridScores.NORMAL[meas];
    var hard = c.gridScores.HARD && c.gridScores.HARD[meas];
    var best = meas === 'score' ? gridBest(normal, hard, 'bS', 'br') : gridBest(normal, hard, 'br', 'bS');
    return { normal: normal, hard: hard, best: best, showHard: !!c.gridScores.HARD };
  }
  function gridScoreText(score, meas) {
    if (!score) return '—';
    if (meas === 'rate') return f2(Number(score.br)) + '%';
    return Number.isFinite(Number(score.bS)) ? f0(Number(score.bS)) : '—';
  }
  function gridScoreTitle(score, meas) {
    return gridGradeOf(score) + ' · ' + (meas === 'score' ? gridScoreText(score, meas) + ' 分 · ' : '')
      + f2(Number(score.br)) + '% · ' + f1(Number(score.bR));
  }
  function gridScoreHtml(score, meas, hard) {
    var grade = gridGradeOf(score);
    var color = gradeColor(grade);
    var icon = hard ? '<span class="grid-hd" aria-hidden="true">HD</span>'
      : (score ? gridGradeIconHtml(grade, color) : '');
    return '<span class="grid-score' + (hard ? ' grid-score--hard' : '') + (score ? '' : ' grid-score--empty') + '"'
      + (score ? ' style="--score-grade:' + color + '"' : '') + '>' + icon
      + '<b>' + gridScoreText(score, meas) + '</b><i aria-hidden="true"></i></span>';
  }
  function gridCellHtml(c, meas) {
    var song = songOfId(c.sid);
    var scores = gridCellScores(c, meas);
    var best = scores.best;
    var grade = gridGradeOf(best);
    var catalogOnly = c.catalog === true && !best;
    var title = (song.t || c.sid) + ' · ' + (DIFF[c.d] || '?') + ' ' + lvText(c.lv) + ' · '
      + (scores.showHard ? '普通模式 ' : '')
      + (scores.normal ? gridScoreTitle(scores.normal, meas) : catalogOnly ? '暂无统计成绩' : '无成绩');
    if (scores.showHard) title += ' · Hard 模式 ' + (scores.hard ? gridScoreTitle(scores.hard, meas) : '无达成率');
    var inner = gridCoverHtml(c) + gridScoreHtml(scores.normal, meas, false)
      + (scores.showHard ? gridScoreHtml(scores.hard, meas, true) : '')
      + '<span class="grid-diff diff-' + (DIFF[c.d] || '') + '">' + (GRID_DIFF[c.d] || '?') + '</span>';
    if (catalogOnly) {
      return '<span class="grid-cell grid-cell--none grid-cell--unplayed" data-grade="' + esc(grade)
        + '" style="--grade:' + gradeColor(grade) + '" title="' + esc(title)
        + '" aria-label="' + esc(title) + '">' + inner + '</span>';
    }
    return '<a class="grid-cell' + (best ? '' : ' grid-cell--none') + '" href="#detail" data-song="' + esc(c.sid)
      + '" data-grade="' + esc(grade) + '" style="--grade:' + gradeColor(grade) + '"'
      + ' title="' + esc(title) + '" aria-label="' + esc(title) + '，查看歌曲游玩记录">'
      + inner + '</a>';
  }
  function gridBandHtml(g, meas) {
    var title = g.lv < 10 ? g.band + ' 级' : g.band;
    var avg = g.avg == null ? '—' : f1(g.avg) + '%';
    var max = g.max == null ? '—' : f1(g.max) + '%';
    var validNote = g.valid === g.n ? '' : '（有效 ' + intc(g.valid) + '）';
    return '<div class="grid-band" data-band="' + esc(g.band) + '">'
      + '<header class="grid-band-head"><b class="grid-band-key">' + esc(title) + '</b>'
      + '<span class="grid-band-stat">' + intc(g.n) + ' 张</span>'
      + '<span class="grid-band-stat" title="只统计有效成绩">平均 <b>' + avg + '</b>' + validNote + '</span>'
      + '<span class="grid-band-stat">最高 <b>' + max + '</b></span></header>'
      + '<div class="grid-cells">'
      + g.charts.map(function (c) { return gridCellHtml(c, meas); }).join('')
      + '</div></div>';
  }
  function gridScopeLabel(selected) {
    var keys = Object.keys(selected || {}).filter(function (k) { return selected[k]; });
    if (!keys.length || keys.indexOf('all') >= 0) return '全部谱面';
    if (keys.length > 1) return '筛选后';
    if (keys[0] === 'ten') return '10 级谱面';
    if (keys[0] === 'le99') return '10 级以下谱面';
    return keys[0] + ' 谱面';
  }
  function gridExtremeHtml(c, tag) {
    if (!c) return '';
    var song = songOfId(c.sid);
    return '<a class="grid-extreme" href="#detail" data-song="' + esc(c.sid)
      + '" title="' + esc((song.t || c.sid) + ' · ' + (DIFF[c.d] || '?') + ' ' + lvText(c.lv)) + '">'
      + coverHtml(c.sid, 40)
      + '<span class="grid-extreme-meta"><small>' + esc(tag) + '</small><b>' + songText(song.t || c.sid)
      + '</b><em>' + f2(Number(c.br)) + '%</em></span></a>';
  }
  function gridSummaryHtml(stats, label) {
    var avg = stats.avg == null ? '—' : f1(stats.avg) + '%';
    var scores = stats.n
      ? '（有成绩 ' + intc(stats.valid) + (stats.unscored
        ? ' / 无成绩 ' + intc(stats.unscored) + (stats.unplayed ? '，曲库补入 ' + intc(stats.unplayed) : '')
        : '') + '）'
      : '';
    var extremes = stats.best && stats.worst
      ? '<div class="grid-extremes">' + gridExtremeHtml(stats.best, '最高') + gridExtremeHtml(stats.worst, '最低') + '</div>'
      : '';
    return '<p class="grid-headline">' + esc(label) + ' <b>' + intc(stats.n) + '</b> 张' + scores
      + ' · <span title="有效谱面最佳达成率的算术平均">平均达成率 <b>' + avg + '</b>（仅有效）</span>'
      + ' · 满 EXC <b>' + intc(stats.exc) + '</b> · 未达 S（&lt;90%）<b>' + intc(stats.belowS) + '</b> 张</p>'
      + extremes;
  }

  // 图片导出共用玩家卡和定数格，使用当前主题的 CSS 变量。
  function gridCssColor(name, fallback) {
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }
  function gridStamp() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
      + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function gridLastPlay() {
    if (D.daily && D.daily.length) return D.daily[D.daily.length - 1].date;
    return (D.meta && D.meta.last) || '—';
  }
  function gridClipText(s, n) {
    var a = Array.from(String(s == null ? '' : s));
    return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join('');
  }
  function gridExportSvg(metric, sort, layout) {
    var charts = gridSelectCharts(gridAll(), { ten: true });
    var groups = buildGridGroups(charts, sort);
    var stats = gridSummary(charts);
    var ink = gridCssColor('--ink', '#eef7ff');
    var ink3 = gridCssColor('--ink3', '#a4bad0');
    var paper = gridCssColor('--paper', '#0b1930');
    var bg = gridCssColor('--bg', '#070f20');
    var hair = gridCssColor('--hair', '#2d4a69');
    var hdBg = gridCssColor('--grid-hd-bg', '#000');
    var hdInk = gridCssColor('--grid-hd-ink', '#ff5b5b');
    var diffColor = { 1: gridCssColor('--green', '#83dab4'), 2: gridCssColor('--rust', '#ffbc78'), 3: gridCssColor('--red', '#ffa6a9') };
    var wide = layout === 'chart';
    var overview = wide || layout === 'poster';
    var PAD = 18, COLS = wide ? 9 : 7, GAP = 12, ROW_GAP = 14;
    var sectionGap = 24;
    var cellW = 196;
    var cardW = 7 * cellW + 6 * GAP;
    var gridW = COLS * cellW + (COLS - 1) * GAP;
    var gridX = PAD + (wide ? cardW + sectionGap : 0);
    var W = gridX + (wide ? gridW * 2 + sectionGap : gridW) + PAD;
    var scoreH = 57, scorePad = 10, iconSize = 38;
    var cellH = cellW + scoreH;
    var playerCardH = 246;
    var surface = gridCssColor('--surface', '#122640');
    var accent = gridCssColor('--accent', '#90ccff');
    var radarColors = {
      '--radar-mine': gridCssColor('--radar-mine', '#5b7cfa'),
      '--radar-avg': gridCssColor('--radar-avg', '#f06fb4'),
      '--radar-grid': gridCssColor('--radar-grid', hair),
      '--radar-rim': gridCssColor('--radar-rim', ink3),
      '--radar-ink': gridCssColor('--radar-ink', ink)
    };
    var parts = [];
    var defs = ['<filter id="muted-cover" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values=".2"/></filter>'];
    var id = 0;
    function txt(x, y, s, size, fill, weight, anchor, attrs) {
      return '<text x="' + x + '" y="' + y + '" font-size="' + size + '" fill="' + fill + '"'
        + (weight ? ' font-weight="' + weight + '"' : '') + (anchor ? ' text-anchor="' + anchor + '"' : '')
        + (attrs || '') + '>' + esc(s) + '</text>';
    }
    function rect(x, y, w, h, fill, extra) {
      return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="' + fill + '"' + (extra || '') + '/>';
    }
    function image(x, y, w, h, src, attrs) {
      return '<image x="' + x + '" y="' + y + '" width="' + w + '" height="' + h
        + '" href="' + esc(src) + '"' + (attrs || '') + '/>';
    }
    function fittedText(x, y, value, size, fill, weight, available) {
      var approx = Array.from(String(value)).reduce(function (width, char) {
        return width + (char.codePointAt(0) >= 0x2e80 ? size : size * .62);
      }, 0);
      var fit = approx > available ? ' textLength="' + available + '" lengthAdjust="spacingAndGlyphs"' : '';
      return txt(x, y, value, size, fill, weight, null, fit);
    }
    var panelOutline = ' rx="18" stroke="' + hair + '"';
    function placedRadar(source, x, y, width, height) {
      var style = Object.entries(radarColors).map(function (entry) { return entry.join(':'); }).join(';');
      return source.replace(/^<svg\b[^>]*>/, function (tag) {
        if (width && height) {
          tag = tag.replace(/ width="\d+"/, ' width="' + width + '"')
            .replace(/ height="\d+"/, ' height="' + height + '"');
        }
        return tag.replace('<svg ', '<svg x="' + x + '" y="' + y + '" style="' + esc(style) + '" ');
      });
    }
    function playerCardSvg(player) {
      var left = PAD + 20, top = PAD + 20, right = PAD + cardW - 20;
      var poolX = right - 280;
      var radarX = poolX - 344;
      var compactRadar = !overview && player.radar;
      var statsEnd = (compactRadar ? radarX : poolX) - 16;
      var dateX = left + 400;
      var statsY = top + 130;
      var statsGap = 8;
      var statW = Math.floor((statsEnd - left - (player.stats.length - 1) * statsGap) / player.stats.length);
      var outline = ' rx="12" stroke="' + hair + '"';
      defs.push('<linearGradient id="grid-player-bg"><stop stop-color="' + paper
        + '"/><stop offset="1" stop-color="' + surface + '"/></linearGradient>');
      var circle = '<circle cx="' + (left + 42) + '" cy="' + (top + 52) + '" r="42"';
      defs.push('<clipPath id="grid-player-avatar">' + circle + '/></clipPath>');
      var out = rect(PAD, PAD, cardW, playerCardH, 'url(#grid-player-bg)', panelOutline);
      out += circle + ' fill="' + surface + '" stroke="' + hair + '"/>';
      if (player.avatar) {
        out += '<image x="' + left + '" y="' + (top + 10) + '" width="84" height="84" preserveAspectRatio="xMidYMid slice"'
          + ' clip-path="url(#grid-player-avatar)" href="' + esc(player.avatar) + '"/>';
      } else {
        out += txt(left + 42, top + 65, player.initials || '街', 33, accent, 750, 'middle');
      }
      out += txt(left + 102, top + 31, '玩家', 16, ink3);
      out += fittedText(left + 102, top + 72, gridClipText(player.name, 22), 40, ink, 800, dateX - left - 122);
      out += fittedText(dateX, top + 45, player.period, 19, ink, 650, statsEnd - dateX);
      out += fittedText(dateX, top + 73, player.summary, 16, ink3, null, statsEnd - dateX);
      player.stats.forEach(function (stat, index) {
        var x = left + index * (statW + statsGap);
        var value = stat.value + (stat.unit === 'ms' ? ' ms' : (stat.unit || ''));
        out += rect(x, statsY, statW, 74, paper, outline);
        out += fittedText(x + 9, statsY + 28, value, 24, ink, 750, statW - 18);
        out += fittedText(x + 9, statsY + 49, stat.label, 14, ink3, null, statW - 18);
        if (stat.note) out += fittedText(x + 9, statsY + 66, stat.note, 12, ink3, null, statW - 18);
      });
      if (compactRadar) out += placedRadar(compactRadar, radarX, PAD + 8);
      out += rect(poolX, top, right - poolX, 121, paper, outline);
      out += txt(right - 13, top + 25, 'best60 合计', 17, ink3, null, 'end');
      out += txt(right - 13, top + (player.serverRating ? 90 : 99), player.total, 64, accent, 800, 'end');
      if (player.serverRating) out += txt(right - 13, top + 111, '服务器 jubility ' + player.serverRating, 13, ink3, null, 'end');
      player.pools.forEach(function (pool, index) {
        var x = poolX + index * 144;
        out += rect(x, statsY, 136, 74, paper, outline);
        out += txt(x + 9, statsY + 19, pool.k, 13, ink3);
        out += txt(x + 9, statsY + 45, pool.v, 23, ink, 750);
        out += fittedText(x + 9, statsY + 64, pool.n, 13, ink3, null, 118);
      });
      return out;
    }
    function radarCardSvg(y, player) {
      var x = PAD + 20, w = cardW - 40, chartH = 400, h = chartH + 70;
      var out = rect(PAD, y, cardW, h, paper, panelOutline)
        + txt(x, y + 49, '综合能力图谱', 36, ink, 800)
        + placedRadar(player.radar, x, y + 56, w, chartH);
      var legend = [{ label: '我的', color: radarColors['--radar-mine'], width: 85 }];
      if (player.radarHasAverage) legend.push({ label: '全服平均', color: radarColors['--radar-avg'], width: 110 });
      var legendX = x + w - legend.reduce(function (sum, item) { return sum + item.width; }, 0);
      legend.forEach(function (item) {
        out += rect(legendX, y + 32, 16, 16, item.color, ' rx="4"')
          + txt(legendX + 24, y + 47, item.label, 20, ink3);
        legendX += item.width;
      });
      return { svg: out, height: h };
    }
    function gradesSvg(y, data) {
      var x = PAD + 20, w = cardW - 40, h = data.grades[0]?.total ? 210 : 122;
      var out = rect(PAD, y, cardW, h, paper, panelOutline);
      out += txt(x, y + 49, '评级次数', 36, ink, 800);
      if (D.gradeIcons?.E) out += image(x + w - 170, y + 17, 40, 40, D.gradeIcons.E);
      out += txt(x + w, y + 45, 'E · ' + intc(data.ePlays) + ' 局' + (data.zeroPlays ? ' · 0 分 ' + intc(data.zeroPlays) + ' 局' : ''), 24, ink, 750, 'end');
      if (!data.grades[0]?.total) {
        return { svg: out + txt(x, y + 93, '快照里暂无谱面评级', 24, ink3), height: h };
      }
      var tileW = (w - 7 * 8) / 8;
      data.grades.forEach(function (grade, i) {
        var tx = x + i * (tileW + 8);
        out += rect(tx, y + 65, tileW, 122, surface, ' rx="12"');
        var icon = D.gradeIcons?.[grade.name];
        if (icon) out += image(tx + 9, y + 77, 58, 58, icon);
        out += txt(tx + tileW - 10, y + 119, intc(grade.count), 34, ink, 800, 'end');
        out += txt(tx + tileW / 2, y + 168, grade.name + ' · ' + grade.share + '%', 21, ink3, 650, 'middle');
      });
      return { svg: out, height: h };
    }
    function unlockSvg(y, unlock) {
      var x = PAD + 20, w = cardW - 40;
      var routes = unlock?.routes || [];
      var cols = Math.max(1, Math.min(5, routes.length));
      var tileW = (w - (cols - 1) * 12) / cols;
      var h = routes.length ? 84 + Math.ceil(routes.length / cols) * 156 : 122;
      var out = rect(PAD, y, cardW, h, paper, panelOutline)
        + txt(x, y + 49, '歌曲解禁进度', 36, ink, 800);
      if (!routes.length) {
        return { svg: out + txt(x, y + 93, '快照里暂无解禁进度', 24, ink3), height: h };
      }
      out += txt(x + w, y + 48, '已解锁 ' + unlock.unlocked + ' / ' + unlock.total, 25, ink, 700, 'end');
      routes.forEach(function (route, i) {
        var tx = x + (i % cols) * (tileW + 12);
        var ty = y + 68 + Math.floor(i / cols) * 156;
        var color = /^#[0-9a-f]{6}$/i.test(route.color) ? route.color : accent;
        out += rect(tx, ty, tileW, 140, surface, ' rx="12"');
        if (route.icon) out += image(tx + tileW - 78, ty + 9, 66, 66, route.icon);
        out += fittedText(tx + 14, ty + 37, route.name, 25, ink, 800, tileW - (route.icon ? 97 : 28));
        out += txt(tx + 14, ty + 74, route.cur + ' / ' + route.max, 27, ink, 750);
        out += rect(tx + 14, ty + 95, tileW - 28, 12, hair, ' rx="6"');
        out += rect(tx + 14, ty + 95, (tileW - 28) * (Math.min(100, Math.max(0, route.pct)) / 100), 12, color, ' rx="6"');
        out += txt(tx + 14, ty + 129, f1(route.pct) + '%', 18, ink3, 650);
      });
      return { svg: out, height: h };
    }
    function best60Svg(y, pools, totals) {
      var x = PAD + 20;
      var w = (cardW - 40 - (wide ? 16 : 0)) / (wide ? 2 : 1);
      var rowH = wide ? 82 : 56;
      var top = y + 69;
      function tableHeight(rows) { return 102 + rowH * Math.max(rows.length, 1); }
      var tableHeights = pools.map(tableHeight);
      var h = 89 + (wide ? Math.max.apply(null, tableHeights) : tableHeights[0] + 16 + tableHeights[1]);
      var out = rect(PAD, y, cardW, h, paper, panelOutline) + txt(x, y + 49, 'best60', 38, ink, 800);
      pools.forEach(function (rows, index) {
        var tx = x + (wide ? index * (w + 16) : 0);
        var ty = top + (!wide && index ? tableHeights[0] + 16 : 0);
        var rankX = tx + 22, coverX = tx + (wide ? 61 : 73), titleX = coverX + (wide ? 69 : 61);
        var diffX = tx + w - (wide ? 252 : 315), rateX = tx + w - (wide ? 108 : 144), ratingX = tx + w - 18;
        var font = wide ? 26 : 31;
        out += rect(tx, ty, w, tableHeights[index], surface, ' rx="14"');
        out += txt(tx + 18, ty + 38, totals[index].k, 32, ink, 800);
        out += txt(ratingX, ty + 38, totals[index].v + ' · ' + totals[index].n, 23, ink, 700, 'end');
        out += txt(rankX, ty + 76, '#', 20, ink3)
          + txt(titleX, ty + 76, '曲目', 22, ink3)
          + txt(diffX, ty + 76, '谱面', 22, ink3, null, 'middle')
          + txt(rateX, ty + 76, '达成率', 22, ink3, null, 'end')
          + txt(ratingX, ty + 76, '单曲值', 22, ink3, null, 'end');
        if (!rows.length) out += txt(tx + 18, ty + 123, '暂无上榜谱面', 24, ink3);
        rows.forEach(function (row, i) {
          var ry = ty + 88 + i * rowH;
          var song = songOfId(row.sid);
          var cover = D.gridExportCovers?.[row.sid] || song.c;
          var art = wide ? 56 : 44;
          if (i % 2 === 0) out += rect(tx + 8, ry, w - 16, rowH, paper, ' rx="6"');
          if (cover) {
            out += image(coverX, ry + (rowH - art) / 2, art, art, cover, ' preserveAspectRatio="xMidYMid slice"');
          }
          out += txt(rankX, ry + rowH / 2 + 9, i + 1, font, ink3);
          out += fittedText(titleX, ry + rowH / 2 + 9, gridClipText(song.t || row.sid, wide ? 23 : 45),
            font, ink, 700, diffX - titleX - (wide ? 61 : 79));
          out += txt(diffX, ry + rowH / 2 + 9, (GRID_DIFF[row.d] || '—') + ' ' + f1(row.lv),
            wide ? 20 : 25, diffColor[row.d] || ink3, 750, 'middle');
          out += txt(rateX, ry + rowH / 2 + 9, f2(row.rate) + '%', font, ink, null, 'end');
          out += txt(ratingX, ry + rowH / 2 + 9, f1(row.rating), font, accent, 800, 'end');
        });
      });
      return { svg: out, height: h };
    }
    function scoreSvg(score, x, y, hard) {
      var iconX = x + scorePad;
      var grade = gridGradeOf(score);
      var color = score ? gradeColor(grade) : hair;
      var icon = D.gradeIcons && D.gradeIcons[grade];
      var value = gridScoreText(score, metric);
      var out = '';
      if (hard) {
        out = rect(iconX, y + 5, iconSize, iconSize, hdBg, ' rx="6"')
          + txt(iconX + iconSize / 2, y + 31, 'HD', 19, hdInk, 800, 'middle');
      } else if (score && icon) {
        out = '<image x="' + iconX + '" y="' + (y + 5) + '" width="' + iconSize + '" height="' + iconSize + '" href="' + esc(icon) + '"/>';
      } else if (score) {
        out = rect(iconX, y + 5, iconSize, iconSize, hair, ' rx="6"')
          + txt(iconX + iconSize / 2, y + 30, grade, 14, ink, 800, 'middle');
      }
      var maxTextW = cellW - scorePad * 2 - iconSize - 6;
      var length = Math.min(maxTextW, value.length * 20);
      out += txt(x + cellW - scorePad, y + 36, value, 36, score ? ink : ink3, 800, 'end',
        ' font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" textLength="' + length + '" lengthAdjust="spacingAndGlyphs"');
      return out + rect(iconX, y + 47, cellW - scorePad * 2, 6, color,
        score ? ' rx="3" stroke="' + ink + '" stroke-width="1.5"' : ' rx="3"');
    }
    function cellSvg(c, x, y, scores) {
      var scored = !!scores.best;
      var color = scored ? gradeColor(gridGradeOf(scores.best)) : hair;
      var height = cellH + (scores.showHard ? scoreH : 0);
      var scoreY = y + cellW;
      var song = songOfId(c.sid);
      var cover = D.gridExportCovers?.[c.sid] || song.c;
      var cid = 'gc' + (++id);
      defs.push('<clipPath id="' + cid + '">' + rect(x, y, cellW, height, 'white', ' rx="14"') + '</clipPath>');
      var out = '<g><title>' + esc(song.t || c.sid) + '</title><g clip-path="url(#' + cid + ')">'
        + rect(x, y, cellW, height, paper);
      if (cover) {
        out += image(x, y, cellW, cellW, cover, ' preserveAspectRatio="xMidYMid slice"'
          + (scored ? '' : ' filter="url(#muted-cover)" opacity=".66"'));
      } else {
        out += rect(x, y, cellW, cellW, hair, ' opacity=".18"');
        out += txt(x + cellW / 2, y + cellW / 2 + 7, gridClipText(song.t || c.sid, 8), 20, ink3, 750, 'middle');
      }
      out += rect(x + 8, y + 8, 53, 29, diffColor[c.d] || hair, ' rx="6"');
      out += txt(x + 34.5, y + 29, GRID_DIFF[c.d] || '?', 17, paper, 800, 'middle');
      out += scoreSvg(scores.normal, x, scoreY, false);
      if (scores.showHard) {
        out += rect(x, scoreY + scoreH, cellW, 1, hair) + scoreSvg(scores.hard, x, scoreY + scoreH, true);
      }
      return out + '</g>' + rect(x, y, cellW, height, 'none', ' rx="14" stroke="' + color
        + (scored ? '" stroke-width="3"' : '" stroke-dasharray="5 4" stroke-width="1.5"')) + '</g>';
    }

    parts.push('<rect width="100%" height="100%" fill="' + bg + '"/>');
    var headerHeight = 0;
    if (D.gridPlayer) {
      parts.push(playerCardSvg(D.gridPlayer));
      headerHeight = PAD + playerCardH + 10;
    }
    var overviewBottom = headerHeight;
    if (overview) {
      var data = D.imageExports;
      overviewBottom += sectionGap - 10;
      if (D.gridPlayer?.radar) {
        var radarSection = radarCardSvg(overviewBottom, D.gridPlayer);
        parts.push(radarSection.svg);
        overviewBottom += radarSection.height + sectionGap;
      }
      var gradesSection = gradesSvg(overviewBottom, data);
      parts.push(gradesSection.svg);
      overviewBottom += gradesSection.height + sectionGap;
      var unlockSection = unlockSvg(overviewBottom, data.unlock);
      parts.push(unlockSection.svg);
      overviewBottom += unlockSection.height + sectionGap;
      var bestSection = best60Svg(overviewBottom, data.pools, D.gridPlayer.pools);
      parts.push(bestSection.svg);
      overviewBottom += bestSection.height + sectionGap;
      headerHeight = wide ? 0 : overviewBottom - 12;
    }
    parts.push(txt(gridX, headerHeight + 49, '10 级定数总表', 36, ink, 800));
    parts.push(txt(gridX, headerHeight + 85, '谱面 ' + intc(stats.n) + ' 张 · 有成绩 ' + intc(stats.valid) + ' 张'
      + (stats.unplayed ? ' · 曲库补入 ' + intc(stats.unplayed) + ' 张' : ''), 23, ink3));
    parts.push(txt(gridX, headerHeight + 115, '平均达成率 ' + (stats.avg == null ? '—' : f1(stats.avg) + '%')
      + ' · 满 EXC ' + intc(stats.exc) + ' · 未达 S ' + intc(stats.belowS) + ' 张', 23, ink3));
    var sections = groups.map(function (g) {
      var rows = [];
      var height = 63;
      for (var i = 0; i < g.charts.length; i += COLS) {
        var cells = g.charts.slice(i, i + COLS).map(function (c) {
          return { chart: c, scores: gridCellScores(c, metric) };
        });
        var tall = cells.some(function (cell) { return cell.scores.showHard; });
        var rowHeight = cellH + ROW_GAP + (tall ? scoreH : 0);
        rows.push({ cells: cells, height: rowHeight });
        height += rowHeight;
      }
      return { group: g, height: height, rows: rows };
    });
    var groupColumns = [sections];
    if (wide && sections.length > 1) {
      // 两栏都按定数降序，分隔点取两栏高度最接近的定数边界。
      var half = sections.reduce(function (sum, section) { return sum + section.height; }, 0) / 2;
      var firstHeight = 0;
      var cut = 1, distance = Infinity;
      sections.slice(0, -1).forEach(function (section, index) {
        firstHeight += section.height;
        if (Math.abs(firstHeight - half) < distance) {
          distance = Math.abs(firstHeight - half);
          cut = index + 1;
        }
      });
      groupColumns = [sections.slice(0, cut), sections.slice(cut)];
    }
    var y = headerHeight + 145;
    groupColumns.forEach(function (column, index) {
      var left = gridX + index * (gridW + sectionGap);
      var top = headerHeight + 145;
      column.forEach(function (section) {
        var g = section.group;
        var avg = g.avg == null ? '—' : f1(g.avg) + '%';
        var max = g.max == null ? '—' : f1(g.max) + '%';
        parts.push(txt(left, top + 31, g.band, 34, ink, 800));
        parts.push(txt(left + 104, top + 30, intc(g.n) + ' 张 · 平均 ' + avg + ' · 最高 ' + max, 23, ink3));
        top += 51;
        section.rows.forEach(function (row) {
          row.cells.forEach(function (cell, col) {
            parts.push(cellSvg(cell.chart, left + col * (cellW + GAP), top, cell.scores));
          });
          top += row.height;
        });
        top += 12;
      });
      y = Math.max(y, top);
    });
    y = Math.max(y, overviewBottom);
    parts.push(rect(PAD, y, W - PAD * 2, 1, hair));
    parts.push(txt(PAD, y + 28, (metric === 'rate' ? '达成率' : '分数') + ' · 最后游玩 ' + gridLastPlay(), 21, ink3));
    parts.push(txt(PAD, y + 56, '生成时间 ' + gridStamp(), 21, ink3));
    var H = y + 74;
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H
      + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="YYJ Sans,PingFang SC,Hiragino Sans,Microsoft YaHei,Yu Gothic,sans-serif">'
      + '<defs>' + defs.join('') + '</defs>' + parts.join('') + '</svg>';
    return { svg: svg, width: W, height: H };
  }
  function exportFilename(material, extension, now = new Date()) {
    var sanitized = String(D.gridPlayer?.name || '').replace(/[<>:"\/\\|?*\p{Cc}]+/gu, '_').trim();
    var player = Array.from(sanitized).slice(0, 48).join('').replace(/[. ]+$/, '') || '音游街玩家';
    var stamp = new Date(now.getTime() + TZ).toISOString().slice(0, 19)
      .replace('T', '_').replace(/:/g, '-');
    return player + '-' + stamp + '-' + material + '.' + extension;
  }
  function saveReportDownload(blob, filename, parent = document.body) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    parent.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  async function encodeReportJpeg(svg, width, height) {
    // 将 SVG 本身设为目标尺寸，避免把低分辨率栅格结果放大。
    var resized = svg.replace(/^<svg\b[^>]*>/, function (tag) {
      return tag.replace(/ width="\d+"/, ' width="' + width + '"').replace(/ height="\d+"/, ' height="' + height + '"');
    });
    var url = URL.createObjectURL(new Blob([resized], { type: 'image/svg+xml;charset=utf-8' }));
    var canvas = document.createElement('canvas');
    try {
      var img = new Image();
      img.src = url;
      await img.decode();
      canvas.width = width;
      canvas.height = height;
      var ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, width, height);
      var jpeg = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', .96); });
      return jpeg?.type === 'image/jpeg' ? jpeg : null;
    } catch (e) {
      return null;
    } finally {
      canvas.width = canvas.height = 0;
      URL.revokeObjectURL(url);
    }
  }
  async function downloadReportImage(out, filename, button, note) {
    button.disabled = true;
    note.textContent = '正在生成…';
    try {
      var preferred = Math.min(2, 16300 / Math.max(out.width, out.height), Math.sqrt(48000000 / (out.width * out.height)));
      var scales = [preferred, 1.5, 1, .75, .5].filter(function (factor, index) { return !index || factor < preferred; });
      for (var factor of scales) {
        var width = Math.max(1, Math.round(out.width * factor));
        var height = Math.max(1, Math.round(out.height * factor));
        var jpg = await encodeReportJpeg(out.svg, width, height);
        if (jpg) {
          saveReportDownload(jpg, filename, button.parentElement);
          note.textContent = '已导出 JPG · ' + width + '×' + height;
          return;
        }
      }
      note.textContent = 'JPG 生成失败，请重试。';
    } finally {
      button.disabled = false;
    }
  }
  function initReportExports() {
    var note = $('#image-export-note');
    $$('button[data-export]').forEach(function (button) {
      button.addEventListener('click', function () {
        var layout = button.dataset.export;
        var metric = gridState.meas;
        var filename = exportFilename(button.dataset.material, 'jpg');
        return downloadReportImage(gridExportSvg(metric, gridState.sort, layout), filename, button, note);
      });
    });
    $$('button[data-export-csv]').forEach(function (button) {
      button.addEventListener('click', function () {
        var csv = D.csvDownloads[button.dataset.exportCsv];
        saveReportDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }),
          exportFilename(button.dataset.material, 'csv'), button.parentElement);
      });
    });
  }

  var gridState = { bands: { all: true }, meas: 'score', sort: 'lv' };
  var gridAllCharts = null;
  function gridAll() {
    if (!gridAllCharts) {
      var index = gridScoresByChart(D.recs || []);
      var played = (D.charts || []).map(function (c) {
        return gridChartWithScores(c, index.get(c.sid + '_' + c.d) || {});
      });
      gridAllCharts = mergeGridCatalog(played, D.catalog);
    }
    return gridAllCharts;
  }
  function renderGrid() {
    var host = $('#grid-out');
    if (!host) return;
    var charts = gridSelectCharts(gridAll(), gridState.bands);
    var groups = buildGridGroups(charts, gridState.sort);
    var stats = gridSummary(charts);
    var summary = $('#grid-summary');
    var source = $('#grid-source');
    if (source) {
      var extra = Array.isArray(D.catalog) ? D.catalog.length : 0;
      if (extra) {
        source.innerHTML = '曲库补入无统计成绩的 10 级谱面 <b>' + intc(extra) + '</b> 张';
      } else if (D.catalogMeta) {
        source.textContent = '已加载 10 级曲库';
      } else {
        source.textContent = '10 级曲库清单不可用';
      }
    }
    if (summary) summary.innerHTML = gridSummaryHtml(stats, gridScopeLabel(gridState.bands));
    host.innerHTML = groups.length
      ? groups.map(function (g) { return gridBandHtml(g, gridState.meas); }).join('')
      : '<p class="empty-state">当前定数筛选没有谱面。</p>';
  }
  function initGrid() {
    var host = $('#grid-out');
    if (!host) return;    // 老报告没有这个标签页：安静跳过
    var bands = $$('#grid-bands .chip[data-band]');
    bands.forEach(function (b) {
      b.addEventListener('click', function () {
        var key = b.dataset.band;
        if (key === 'all') {
          gridState.bands = { all: true };
        } else {
          delete gridState.bands.all;
          if (gridState.bands[key]) delete gridState.bands[key]; else gridState.bands[key] = true;
          if (!Object.keys(gridState.bands).length) gridState.bands.all = true;
        }
        bands.forEach(function (chip) {
          chip.setAttribute('aria-pressed', String(!!gridState.bands[chip.dataset.band]));
        });
        renderGrid();
      });
    });
    $$('#grid-meas .chip[data-meas]').forEach(function (b) {
      b.addEventListener('click', function () {
        gridState.meas = b.dataset.meas === 'score' ? 'score' : 'rate';
        $$('#grid-meas .chip[data-meas]').forEach(function (x) {
          x.setAttribute('aria-pressed', String(x.dataset.meas === gridState.meas));
        });
        renderGrid();
      });
    });
    $$('#grid-sort .chip[data-sort]').forEach(function (b) {
      b.addEventListener('click', function () {
        gridState.sort = { rate: 'rate', score: 'score' }[b.dataset.sort] || 'lv';
        $$('#grid-sort .chip[data-sort]').forEach(function (x) {
          x.setAttribute('aria-pressed', String(x.dataset.sort === gridState.sort));
        });
        renderGrid();
      });
    });
    renderGrid();
  }

  // ---------- best60 历史曲线 ----------
  var TREND_DAY_MS = 86400000;

  function trendWindow(daily, days) {
    if (!daily.length) return null;
    var first = Date.parse(daily[0].date);
    var end = Date.parse(daily[daily.length - 1].date);
    var start = days ? Math.max(first, end - (days - 1) * TREND_DAY_MS) : first;
    var points = daily.map(function (day) {
      return { at: Date.parse(day.date), day: day };
    }).filter(function (point) { return point.at >= start; });
    return { start: start, end: end, points: points };
  }

  function trendSvg(period, metric, compact) {
    var isDelta = metric === 'delta';
    var width = compact ? 360 : 960;
    var height = compact ? 218 : 280;
    var left = compact ? 55 : 72, right = width - 34, top = 16, bottom = height - 30;
    var values = period.points.map(function (point) { return point.day[metric]; });
    var min = Math.min.apply(null, values), max = Math.max.apply(null, values);
    if (isDelta) {
      min = Math.min(min, 0);
      max = Math.max(max, 0);
    }
    if (min === max) {
      min = isDelta ? min - 1 : Math.max(0, min - 1);
      max += 1;
    }
    var rawStep = Math.max(.1, (max - min) / 4);
    var magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    var step = [1, 2, 5, 10].map(function (n) { return n * magnitude; })
      .find(function (n) { return n >= rawStep; });
    var lo = Math.floor(min / step);
    var hi = Math.max(lo + 1, Math.ceil(max / step));
    var span = period.end - period.start;
    var x = function (at) { return span ? left + (right - left) * (at - period.start) / span : (left + right) / 2; };
    var y = function (value) { return bottom - (bottom - top) * (value / step - lo) / (hi - lo); };
    var grid = [];
    for (var tick = lo; tick <= hi; tick++) {
      var tickY = y(tick * step);
      grid.push('<line ' + (isDelta && !tick ? 'class="trend-zero" ' : '') + 'x1="' + left + '" x2="' + right
        + '" y1="' + tickY + '" y2="' + tickY + '"/><text x="' + (left - 9) + '" y="' + (tickY + 4)
        + '" text-anchor="end">' + (step >= 1 ? intc(tick * step) : f1(tick * step)) + '</text>');
    }
    var spanDays = span / TREND_DAY_MS;
    var ticks = Math.min(compact ? 4 : 6, spanDays + 1);
    var includeYear = new Date(period.start).getUTCFullYear() !== new Date(period.end).getUTCFullYear();
    for (var i = 0; i < ticks; i++) {
      var at = period.start + (ticks > 1 ? Math.round(i * spanDays / (ticks - 1)) * TREND_DAY_MS : 0);
      var date = new Date(at).toISOString().slice(includeYear ? 2 : 5, 10);
      grid.push('<text x="' + x(at) + '" y="' + (height - 7) + '" text-anchor="middle">' + date + '</text>');
    }
    var points = period.points.map(function (point, index) {
      return x(point.at).toFixed(2) + ' ' + y(values[index]).toFixed(2);
    }).join(' L');
    var targets = period.points.map(function (point, index) {
      var center = x(point.at);
      var prev = period.points[index - 1];
      var next = period.points[index + 1];
      var start = prev ? (x(prev.at) + center) / 2 : left - 8;
      var end = next ? (center + x(next.at)) / 2 : right + 8;
      var day = point.day, value = values[index];
      var valueText = (isDelta ? '增量 ' + (value > 0 ? '+' : '') : '总量 ') + f1(value);
      var label = day.date + ' · ' + valueText;
      var visible = !next || period.points.length <= 12;
      return '<a href="#detail" data-day="' + esc(day.date) + '" data-trend-value="' + esc(valueText)
        + '" aria-label="' + esc(label + '，查看当日记录') + '">'
        + '<rect class="trend-hit" x="' + start + '" y="' + (top - 6)
        + '" width="' + (end - start) + '" height="' + (bottom - top + 12) + '"/>'
        + '<circle class="trend-dot' + (visible ? ' visible' : '') + '" cx="' + center + '" cy="' + y(value) + '" r="4"/></a>';
    }).join('');
    return '<svg class="trend" viewBox="0 0 ' + width + ' ' + height + '" aria-label="best60 '
      + (isDelta ? '增量' : '总量') + '历史曲线"><g class="trend-grid">' + grid.join('')
      + '</g><path class="trend-line" d="M' + points + '"/>' + targets + '</svg>';
  }

  function initBest60Trend() {
    var host = $('#trend-chart');
    if (!host) return;
    var drawing = $('.trend-drawing', host), tooltip = $('.trend-tooltip', host);
    var tooltipDate = $('time', tooltip), tooltipValue = $('strong', tooltip);
    var range = $('#trend-range'), metric = $('#trend-metric'), caption = $('#trend-caption');
    var daily = D.daily || [];
    if (!daily.length) {
      drawing.innerHTML = '<p class="empty-state">快照里没有可绘制的 best60 记录。</p>';
      range.disabled = metric.disabled = true;
      return;
    }
    var mobile = window.matchMedia('(max-width: 740px)');
    function renderTrend() {
      var period = trendWindow(daily, Number(range.value));
      tooltip.hidden = true;
      drawing.innerHTML = trendSvg(period, metric.value, mobile.matches);
      var from = new Date(period.start).toISOString().slice(0, 10);
      var to = new Date(period.end).toISOString().slice(0, 10);
      caption.textContent = (from === to ? from : from + ' 至 ' + to) + ' · ' + period.points.length + ' 个游玩日'
        + (metric.value === 'delta' ? ' · 增量为相较上一游玩日的变化，生涯首日记为 0。' : '');
    }
    function showValue(event) {
      var point = event.target.closest('[data-trend-value]');
      if (!point || point.contains(event.relatedTarget)) return;
      tooltipDate.dateTime = tooltipDate.textContent = point.dataset.day;
      tooltipValue.textContent = point.dataset.trendValue;
      tooltip.hidden = false;

      var bounds = host.getBoundingClientRect();
      var dot = $('.trend-dot', point).getBoundingClientRect();
      var x = dot.left + dot.width / 2 - bounds.left;
      var above = dot.top - bounds.top - tooltip.offsetHeight - 8;
      var left = Math.max(0, Math.min(x - tooltip.offsetWidth / 2, bounds.width - tooltip.offsetWidth));
      tooltip.style.left = left + 'px';
      tooltip.style.top = (above >= 0 ? above : dot.bottom - bounds.top + 8) + 'px';
    }
    function hideValue(event) {
      var point = event.target.closest('[data-trend-value]');
      if (point && !point.contains(event.relatedTarget)) tooltip.hidden = true;
    }
    drawing.addEventListener('pointerover', showValue);
    drawing.addEventListener('pointerout', hideValue);
    drawing.addEventListener('focusin', showValue);
    drawing.addEventListener('focusout', hideValue);
    range.addEventListener('change', renderTrend);
    metric.addEventListener('change', renderTrend);
    mobile.addEventListener('change', renderTrend);
    renderTrend();
  }

  // ---------- 初始化 ----------
  function init() {
    initTabs();
    initReportExports();

    // 曲名/世代按 sid 查表补到谱面行上（payload 里不重复存标题，省体积）
    (D.charts || []).forEach(function (c) {
      var s = D.songs[c.sid] || {};
      c.t = s.t || c.sid;
      c.gen = s.g || '';
      chartIndex.set(c.sid + '_' + c.d, c);
    });
    D.daily.forEach(function (day) { dailyIndex.set(day.date, day); });
    recentFirst = D.recs.slice().sort(function (a, b) { return b[0] - a[0]; });
    window.initYYJComparison(D, {
      dayOf: dayOf, modeOf: modeOf, esc: esc, songText: songText, openDrill: openDrill,
      exportFilename: exportFilename, saveReportDownload: saveReportDownload
    });
    document.addEventListener('click', handleDrill);
    initBest60Trend();

    // 透视控件
    var rowSel = $('#pv-row'), colSel = $('#pv-col'), measSel = $('#pv-meas');
    Object.keys(DIMS).forEach(function (k) { rowSel.add(new Option(DIMS[k].label, k)); });
    Object.keys(DIMS).forEach(function (k) { colSel.add(new Option(DIMS[k].label, k)); });
    Object.keys(MEAS).forEach(function (k) { measSel.add(new Option(MEAS[k].label, k)); });
    rowSel.value = 'month'; colSel.value = 'diff'; measSel.value = 'plays';
    [rowSel, colSel, measSel].forEach(function (el) { el.addEventListener('change', renderPivot); });
    $('#pv-swap').addEventListener('click', function () {
      var row = rowSel.value;
      rowSel.value = colSel.value;
      colSel.value = row;
      renderPivot();
    });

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
    $('#pv-clear').addEventListener('click', function () {
      from.value = to.value = gen.value = '';
      Object.assign(F, emptyFilters());
      setSearch('', F);
      from.focus();
    });
    $$('.chip[data-diff]').forEach(function (b) {
      b.addEventListener('click', function () {
        var d = b.dataset.diff;
        var filters = filtersForControl(b);
        if (filters.diffs[d]) delete filters.diffs[d]; else filters.diffs[d] = true;
        refreshFilters(filters);
      });
    });
    $$('.chip[data-scope]').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = b.dataset.scope;
        if (F.scopes[s]) delete F.scopes[s]; else F.scopes[s] = true;
        refreshFilters();
      });
    });
    syncScopeChips();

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
      $(selector).addEventListener('input', function () { setSearch(this.value, filtersForControl(this)); });
    });
    // 普通明细可切换分组方式，歌曲历史使用单局列表。
    $$('#rec-view [data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        var next = b.dataset.view === 'flat' ? 'flat' : 'group';
        if (next === recView) return;
        recView = next;
        recPage = 1;
        renderRecords();
      });
    });
    $('#rec-reset').addEventListener('click', function () {
      var filters = recordFilters();
      if (filters === F) from.value = to.value = gen.value = '';
      Object.assign(filters, emptyFilters());
      setSearch('', filters);
      $('#rec-q').focus();
    });
    $('#drill-clear').addEventListener('click', function () {
      drill = null;
      drillStack.length = 0;
      recPage = 1;
      renderRecords();
      updateDrillBack();
      $('#rec-q').focus();
    });
    var backBtn = $('#drill-back');
    if (backBtn) backBtn.addEventListener('click', drillBack);
    $('#rec-out').addEventListener('click', function (e) {
      var button = e.target.closest('[data-record]');
      if (!button) return;
      var panel = document.getElementById(button.getAttribute('aria-controls'));
      if (!panel || !panel.cells || !panel.cells[0]) return;
      var open = panel.hidden;
      if (open && !panel.cells[0].innerHTML) {
        var i = Number(button.dataset.record);
        panel.cells[0].innerHTML = recordView() === 'group'
          ? groupDetail(visibleGroups[i])
          : playDetail(visibleRecords[i]);
      }
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    });
    initRecordPagination();
    renderRecords();
    initGrid();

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
