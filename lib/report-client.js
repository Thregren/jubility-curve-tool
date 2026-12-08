/* 透视板前端：零依赖、零网络请求。
   - 数据全部由 report.mjs 预先算好，塞在 window.DATA 里（记录级是最小列数组）
   - 本文件只做四件事：切标签页 / 透视表 / 表格排序筛选分页 / 目标规划
   - 明细页有两种视图：按歌曲分组（默认，需求 4）与一局一行的平铺；曲名旁带内联封面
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
  // opts.keepAllDiffs：跳过难度筛选（分组视图用它把整首歌的记录都留着，难度只用来挑歌）
  function filtered(records, opts) {
    var keepAllDiffs = !!(opts && opts.keepAllDiffs);
    var q = F.text.trim().toLowerCase();
    var byDiff = Object.keys(F.diffs).length > 0;
    var byScope = Object.keys(F.scopes).length > 0;
    return (records || D.recs).filter(function (r) {
      if (F.from || F.to) {
        var date = dayOf(r[0]);
        if ((F.from && date < F.from) || (F.to && date > F.to)) return false;
      }
      if (byDiff && !keepAllDiffs && !F.diffs[r[2]]) return false;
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
      { k: 't', label: '曲目', cls: 'name', html: function (c) { return '<a href="#detail" data-chart="' + esc(c.sid + '_' + c.d) + '">' + songCell(c.sid, songText(c.t)) + '</a>'; } },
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
  var REC_PER = 60;        // 平铺视图：一页 60 条记录
  var GROUP_PER = 30;      // 分组视图：一页 30 首曲目
  var recView = 'group';   // 'group' 按歌曲分组（默认，三难度并排） / 'flat' 一局一行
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

  // 难度 / 榜池 chip 可能有多组（游玩统计页 + 明细页），一律按 F 批量回写，别只改被点的那颗
  function syncDiffChips() {
    $$('.chip[data-diff]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(!!F.diffs[b.dataset.diff]));
    });
  }
  function syncScopeChips() {
    $$('.chip[data-scope]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(!!F.scopes[b.dataset.scope]));
    });
  }
  function syncViewChips() {
    $$('#rec-view [data-view]').forEach(function (b) {
      b.setAttribute('aria-pressed', String((b.dataset.view === 'flat' ? 'flat' : 'group') === recView));
    });
  }

  function refreshFilters() {
    recPage = 1;
    syncDiffChips();
    syncScopeChips();
    renderPivot();
    renderRecords();
  }
  function setSearch(value) {
    F.text = value;
    $('#f-q').value = value;
    $('#rec-q').value = value;
    refreshFilters();
  }
  function openDrill(label, matches, context, opts) {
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
      sid: opts && opts.sid, chart: opts && opts.chart, song: opts && opts.song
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
    syncViewChips();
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
      + '" aria-expanded="false" aria-label="展开 ' + esc(g.t) + ' 的单局判定"></button></span></td>'
      + '<td class="diff-cell-wrap"><span class="diff-cells">'
      // 用空格连接：.diff-cells 是 flex 时空白被忽略，没有 CSS 时至少还有间隔
      + DIFFS.map(function (d) { return cellHtml(g.cells[d]); }).join(' ') + '</span></td></tr>'
      + '<tr class="record-expand" id="' + panel + '" hidden><td colspan="' + colspan + '"></td></tr>';
  }

  // 展开面板：只列这首歌实际打过的难度，每块给下钻入口（复用 handleDrill 的 data-chart 分支）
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
        }).join('')
        + '</dl><a class="btn" href="#detail" data-chart="' + esc(g.sid + '_' + d) + '">查看此谱面历史</a></div>';
    });
    return '<div class="group-detail">'
      + (blocks.length ? blocks.join('') : '<p class="note">这首歌在当前筛选下没有记录。</p>') + '</div>';
  }

  function renderRecords() {
    var view = recView === 'group' ? 'group' : 'flat';
    // 谱面/歌曲下钻自带范围：不再受难度 chip 限制，否则点 BASIC 歌名会被旧 chip 过滤成空表。
    var allDiffsDrill = !!(drill && (drill.chart || drill.song));
    // rows：用于下钻摘要与平铺视图
    var rows = filtered(recentFirst, allDiffsDrill ? { keepAllDiffs: true } : null);
    if (drill) rows = rows.filter(drill.matches);
    renderDrillSummary(rows);

    // base：留全全部难度，供分组视图聚合（难度筛选只挑歌）
    var base = view === 'group' ? filtered(recentFirst, { keepAllDiffs: true }) : rows;
    if (view === 'group' && drill) base = base.filter(drill.matches);
    var groups = view === 'group'
      ? (allDiffsDrill ? groupsFor(base) : selectGroups(groupsFor(base), F.diffs))
      : null;

    var per = view === 'group' ? GROUP_PER : REC_PER;
    var total = view === 'group' ? groups.length : rows.length;
    var pages = Math.max(1, Math.ceil(total / per));
    recPage = Math.min(Math.max(1, recPage), pages);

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
    var active = [
      F.from && '从 ' + F.from, F.to && '到 ' + F.to,
      Object.keys(F.diffs).map(function (d) { return DIFF[d]; }).join(' / '),
      Object.keys(F.scopes).map(function (scope) { return Number(scope) ? 'PICK UP' : 'COMMON'; }).join(' / '),
      F.gen, F.text.trim() && '关键词 ' + F.text.trim()
    ].filter(Boolean);
    var filters = $('#rec-filters');
    filters.hidden = !active.length;
    $('#rec-filter-label').textContent = active.length ? '共用筛选 · ' + active.join(' · ') : '';
    $('#rec-out').innerHTML = total ? h
      : '<p class="empty-state">' + (view === 'group' ? '当前筛选没有符合条件的曲目。' : '当前筛选没有符合条件的记录。') + '</p>';
    $('#rec-summary').textContent = view === 'group'
      ? '共 ' + intc(total) + ' 首曲目　·　第 ' + recPage + ' / ' + pages + ' 页'
      : '共 ' + intc(total) + ' 条　·　第 ' + recPage + ' / ' + pages + ' 页';
    $('#rec-prev').disabled = recPage <= 1;
    $('#rec-next').disabled = recPage >= pages;
  }

  function handleDrill(e) {
    var target = e.target.closest('[data-day], [data-chart], [data-song], [data-pivot-row]');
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
    } else if (selection.song) {
      // 歌曲级下钻：不带难度过滤，BASIC / ADVANCED / EXTREME 一起看
      var sid = selection.song;
      var song = songOfId(sid);
      var plays = recentFirst.filter(function (r) { return r[1] === sid; }).length;
      openDrill(song.t, function (r) { return r[1] === sid; },
        '全部难度 · ' + intc(plays) + ' 局', { sid: sid, song: sid });
    } else {
      var chart = chartIndex.get(selection.chart);
      if (!chart) return;
      var personalBest = chart.vp ? '个人最佳 ' + f2(chart.br) + '% · ' + f1(chart.bR) + ' 单曲值'
        + ' · ' + intc(chart.bS) + ' 分' : '暂无有效成绩';
      var ranking = chart.in ? ' · 榜内' : chart.gap > 0 ? ' · 距入榜 ' + f1(chart.gap) : '';
      openDrill(chart.t + ' · ' + DIFF[chart.d] + ' · Lv.' + chart.lv, function (r) {
        return chartOf(r) === selection.chart;
      }, chart.f + ' — ' + chart.l + ' · ' + personalBest + ranking,
      { sid: chart.sid, chart: selection.chart });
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
  // 0 分记录在 model 里计入局数、不进最佳：一览表也按「没有成绩」处理
  function gridHasScore(c) {
    if (!c) return false;
    var rate = Number(c.br);
    var rating = Number(c.bR);
    return Number.isFinite(rate) && rate > 0 && Number.isFinite(rating) && rating > 0;
  }
  // 10.x 各成一档；10 以下全部并入「≤9.9」，和顶部 chip 的粒度保持一致
  function bandOf(lv) {
    var n = Number(lv);
    return Number.isFinite(n) && n >= 10 ? (Math.round(n * 10) / 10).toFixed(1) : '≤9.9';
  }
  // records 里没有的 10 级谱面（未游玩/未解禁）由 payload.catalog 补进来。
  // 这类谱面没有成绩，catalog:true 让格子不放下钻链接、title 写「尚未游玩」。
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
      if (!buckets.has(band)) buckets.set(band, []);
      buckets.get(band).push(c);
    });
    var cmp = gridComparator(sort || 'lv');
    var groups = [];
    buckets.forEach(function (items, band) {
      var sorted = items.slice().sort(cmp);
      var rates = sorted.filter(gridHasScore).map(function (c) { return Number(c.br); });
      groups.push({
        band: band, lv: band === '≤9.9' ? null : Number(band),
        n: sorted.length, valid: rates.length,
        avg: rates.length ? mean(rates) : null,
        max: rates.length ? Math.max.apply(null, rates) : null,
        charts: sorted
      });
    });
    groups.sort(function (a, b) {
      if (a.band === '≤9.9') return 1;
      if (b.band === '≤9.9') return -1;
      return Number(b.band) - Number(a.band);
    });
    return groups;
  }
  // 小结只统计有效成绩（br > 0），和现有 MEAS.avgRate 口径一致；0 分另行计数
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
  function gridCellHtml(c, meas) {
    var song = songOfId(c.sid);
    var grade = gridGradeOf(c);
    var rate = Number(c.br);
    var score = Number(c.bS);
    var scored = gridHasScore(c);
    var catalogOnly = c.catalog === true && !scored;
    var big = !scored ? '—' : meas === 'score'
      ? (Number.isFinite(score) ? String(Math.round(score)) : '—')
      : (Number.isFinite(rate) ? f2(rate) + '%' : '—');
    var title = (song.t || c.sid) + ' · ' + (DIFF[c.d] || '?') + ' ' + lvText(c.lv) + ' · '
      + (scored ? grade + ' · ' + f2(rate) + '% · ' + f1(Number(c.bR)) : catalogOnly ? '尚未游玩' : '无成绩');
    var inner = gridCoverHtml(c)
      + '<span class="grid-score">' + (scored ? gridGradeIconHtml(grade, gradeColor(grade)) : '')
      + '<b>' + big + '</b></span>'
      + '<span class="grid-diff diff-' + (DIFF[c.d] || '') + '">' + (GRID_DIFF[c.d] || '?') + '</span>'
      + '<i aria-hidden="true"></i>';
    if (catalogOnly) {
      return '<span class="grid-cell grid-cell--none grid-cell--unplayed" data-grade="' + esc(grade)
        + '" style="--grade:' + gradeColor(grade) + '" title="' + esc(title)
        + '" aria-label="' + esc(title) + '">' + inner + '</span>';
    }
    return '<a class="grid-cell' + (scored ? '' : ' grid-cell--none') + '" href="#detail" data-chart="' + esc(c.sid + '_' + c.d)
      + '" data-grade="' + esc(grade) + '" style="--grade:' + gradeColor(grade) + '"'
      + ' title="' + esc(title) + '" aria-label="' + esc(title) + '，查看历史">'
      + inner + '</a>';
  }
  function gridBandHtml(g, meas) {
    var avg = g.avg == null ? '—' : f1(g.avg) + '%';
    var max = g.max == null ? '—' : f1(g.max) + '%';
    var validNote = g.valid === g.n ? '' : '（有效 ' + intc(g.valid) + '）';
    return '<div class="grid-band" data-band="' + esc(g.band) + '">'
      + '<header class="grid-band-head"><b class="grid-band-key">' + esc(g.band) + '</b>'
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
    if (keys[0] === 'le99') return '≤9.9 谱面';
    return keys[0] + ' 谱面';
  }
  function gridExtremeHtml(c, tag) {
    if (!c) return '';
    var song = songOfId(c.sid);
    return '<a class="grid-extreme" href="#detail" data-chart="' + esc(c.sid + '_' + c.d)
      + '" title="' + esc((song.t || c.sid) + ' · ' + (DIFF[c.d] || '?') + ' ' + lvText(c.lv)) + '">'
      + coverHtml(c.sid, 40)
      + '<span class="grid-extreme-meta"><small>' + esc(tag) + '</small><b>' + songText(song.t || c.sid)
      + '</b><em>' + f2(Number(c.br)) + '%</em></span></a>';
  }
  function gridSummaryHtml(stats, label) {
    var avg = stats.avg == null ? '—' : f1(stats.avg) + '%';
    var scores = stats.n
      ? '（有成绩 ' + intc(stats.valid) + (stats.unscored
        ? ' / 无成绩 ' + intc(stats.unscored) + (stats.unplayed ? '，未游玩 ' + intc(stats.unplayed) : '')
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

  // 单独导出「10 级定数总表」PNG：纯 SVG 拼版 → canvas，不依赖外部库。
  // 颜色取当前主题的 CSS 变量；页脚带生成时间和最后一次游玩日期。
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
  function gridExportSvg(metric) {
    var charts = gridSelectCharts(gridAll(), { ten: true });
    var groups = buildGridGroups(charts, 'lv');
    var stats = gridSummary(charts);
    var ink = gridCssColor('--ink', '#eef7ff');
    var ink3 = gridCssColor('--ink3', '#a4bad0');
    var paper = gridCssColor('--paper', '#0b1930');
    var bg = gridCssColor('--bg', '#070f20');
    var hair = gridCssColor('--hair', '#2d4a69');
    var diffColor = { 1: gridCssColor('--green', '#83dab4'), 2: gridCssColor('--rust', '#ffbc78'), 3: gridCssColor('--red', '#ffa6a9') };
    var W = 2000, PAD = 60, COLS = 8, GAP = 14, ROW_GAP = 12;
    var cellW = (W - PAD * 2 - GAP * (COLS - 1)) / COLS;
    var cellH = cellW + 64;
    var parts = [];
    var defs = [];
    var id = 0;
    function node(s) { parts.push(s); }
    function txt(x, y, s, size, fill, weight, anchor) {
      return '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" font-size="' + size
        + '" fill="' + fill + '"' + (weight ? ' font-weight="' + weight + '"' : '')
        + (anchor ? ' text-anchor="' + anchor + '"' : '') + '>'
        + esc(s) + '</text>';
    }
    function cellSvg(c, x, y) {
      var scored = gridHasScore(c);
      var grade = gridGradeOf(c);
      var color = gradeColor(grade);
      var song = songOfId(c.sid);
      var cover = song && song.c;
      var cid = 'gc' + (++id);
      defs.push('<clipPath id="' + cid + '"><rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1)
        + '" width="' + cellW.toFixed(1) + '" height="' + cellW.toFixed(1) + '" rx="10"/></clipPath>');
      var out = '<g>';
      out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cellW.toFixed(1)
        + '" height="' + cellH.toFixed(1) + '" rx="10" fill="' + paper + '" stroke="'
        + (scored ? color : hair) + '" stroke-width="3"'
        + (scored ? '' : ' stroke-dasharray="7 5"') + '/>';
      if (cover) {
        out += '<image x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cellW.toFixed(1)
          + '" height="' + cellW.toFixed(1) + '" preserveAspectRatio="xMidYMid slice" clip-path="url(#' + cid + ')" href="'
          + esc(cover) + '"/>';
      } else {
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cellW.toFixed(1)
          + '" height="' + cellW.toFixed(1) + '" rx="10" fill="' + hair + '" opacity=".18"/>';
        out += txt(x + cellW / 2, y + cellW / 2 + 18, Array.from(String(song && song.t || '♪'))[0] || '♪',
          54, ink3, 800, 'middle');
      }
      // 难度角标
      out += '<rect x="' + (x + 8).toFixed(1) + '" y="' + (y + 8).toFixed(1)
        + '" width="52" height="22" rx="4" fill="' + diffColor[c.d] + '"/>';
      out += txt(x + 34, y + 24, GRID_DIFF[c.d] || '?', 12, paper, 800, 'middle');
      // 分数条
      out += '<rect x="' + x.toFixed(1) + '" y="' + (y + cellW).toFixed(1) + '" width="' + cellW.toFixed(1)
        + '" height="34" fill="' + paper + '"/>';
      var big = !scored ? '—' : metric === 'rate'
        ? f2(Number(c.br)) + '%'
        : (Number.isFinite(Number(c.bS)) ? String(Math.round(Number(c.bS))) : '—');
      var icon = scored && D.gradeIcons && D.gradeIcons[grade];
      var tx = x + 10;
      if (icon) {
        out += '<image x="' + (x + 10).toFixed(1) + '" y="' + (y + cellW + 6).toFixed(1)
          + '" width="22" height="22" href="' + esc(icon) + '"/>';
        tx = x + 38;
      }
      out += txt(tx, y + cellW + 27, big, 22, scored ? ink : ink3, 800);
      out += txt(x + 10, y + cellW + 56, gridClipText(song && song.t || c.sid, 14), 13, ink3);
      out += '</g>';
      return out;
    }

    node('<rect width="' + W + '" height="100%" fill="' + bg + '"/>');
    node(txt(PAD, 64, 'Jubeat 游戏报告 · 10 级定数总表', 42, ink, 800));
    node(txt(PAD, 98, '日期 ' + ((D.meta && D.meta.first) || '—') + ' — ' + ((D.meta && D.meta.last) || '—')
      + ' · 谱面 ' + intc(stats.n) + ' 张 · 有成绩 ' + intc(stats.valid) + ' / 无成绩 ' + intc(stats.unscored)
      + (stats.unplayed ? '（未游玩 ' + intc(stats.unplayed) + '）' : ''), 17, ink3));
    node(txt(PAD, 126, '平均达成率 ' + (stats.avg == null ? '—' : f1(stats.avg) + '%')
      + '（仅有效） · 满 EXC ' + intc(stats.exc) + ' · 未达 S（<90%）' + intc(stats.belowS) + ' 张', 17, ink3));
    var y = 172;
    groups.forEach(function (g) {
      var rows = Math.ceil(g.charts.length / COLS);
      var avg = g.avg == null ? '—' : f1(g.avg) + '%';
      var max = g.max == null ? '—' : f1(g.max) + '%';
      node(txt(PAD, y + 30, g.band, 30, ink, 800));
      node(txt(PAD + 120, y + 30, g.n + ' 张 · 平均 ' + avg + (g.valid === g.n ? '' : '（有效 ' + g.valid + '）')
        + ' · 最高 ' + max, 16, ink3));
      var top = y + 48;
      g.charts.forEach(function (c, i) {
        var col = i % COLS, row = Math.floor(i / COLS);
        node(cellSvg(c, PAD + col * (cellW + GAP), top + row * (cellH + ROW_GAP)));
      });
      y = top + rows * cellH + (rows - 1) * ROW_GAP + 26;
    });
    y += 6;
    node('<line x1="' + PAD + '" y1="' + y + '" x2="' + (W - PAD) + '" y2="' + y + '" stroke="' + hair + '"/>');
    y += 30;
    node(txt(PAD, y, '生成时间 ' + gridStamp() + ' · 最后游玩 ' + gridLastPlay(), 16, ink3));
    node(txt(W - PAD, y, metric === 'rate' ? '大字：达成率' : '大字：分数', 16, ink3, '', 'end'));
    var H = Math.round(y + 40);
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H
      + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="YYJ Sans,PingFang SC,Hiragino Sans,Microsoft YaHei,Yu Gothic,sans-serif">'
      + '<defs>' + defs.join('') + '</defs>' + parts.join('') + '</svg>';
    return { svg: svg, width: W, height: H };
  }
  function downloadGridSvg(svg) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    a.download = 'jubeat-lv10-' + gridState.meas + '-' + gridLastPlay() + '.svg';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function downloadGridPng() {
    var note = $('#grid-export-note');
    if (note) note.textContent = '正在生成…';
    var out = gridExportSvg(gridState.meas);
    var url = URL.createObjectURL(new Blob([out.svg], { type: 'image/svg+xml;charset=utf-8' }));
    var img = new Image();
    img.onload = function () {
      try {
        var canvas = document.createElement('canvas');
        canvas.width = out.width;
        canvas.height = out.height;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        canvas.toBlob(function (blob) {
          if (!blob) { downloadGridSvg(out.svg); if (note) note.textContent = '已导出 SVG'; return; }
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'jubeat-lv10-' + gridState.meas + '-' + gridLastPlay() + '.png';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
          if (note) note.textContent = '已导出 PNG · ' + out.width + '×' + out.height;
        }, 'image/png');
      } catch (e) {
        URL.revokeObjectURL(url);
        downloadGridSvg(out.svg);
        if (note) note.textContent = 'PNG 失败，已导出 SVG';
      }
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      downloadGridSvg(out.svg);
      if (note) note.textContent = 'PNG 失败，已导出 SVG';
    };
    img.src = url;
  }

  var gridState = { bands: { ten: true }, meas: 'score', sort: 'lv' };
  var gridAllCharts = null;
  function gridAll() {
    if (!gridAllCharts) {
      gridAllCharts = mergeGridCatalog(Array.isArray(D.charts) ? D.charts : [], D.catalog);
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
        source.innerHTML = '全曲库补入未游玩 10 级谱面 <b>' + intc(extra) + '</b> 张（'
          + esc((D.catalogMeta && D.catalogMeta.at || '').slice(0, 10) || '—') + '）';
      } else if (D.catalogMeta) {
        source.innerHTML = '全曲库已加载 · 10 级谱面已齐全（'
          + esc((D.catalogMeta.at || '').slice(0, 10) || '—') + '）';
      } else {
        source.innerHTML = '全曲库未抓取：当前只列已游玩谱面。跑 <code>node fetch.mjs --library</code> 后再生成报告，才会补上未游玩/未解锁的 10 级谱面。';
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
    $$('#grid-bands .chip[data-band]').forEach(function (b) {
      b.addEventListener('click', function () {
        var key = b.dataset.band;
        if (gridState.bands[key]) delete gridState.bands[key]; else gridState.bands[key] = true;
        b.setAttribute('aria-pressed', String(!!gridState.bands[key]));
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
    var exportBtn = $('#grid-export');
    if (exportBtn) exportBtn.addEventListener('click', downloadGridPng);
    renderGrid();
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
    var trendDate = $('#trend-date');
    if (trendDate) trendDate.addEventListener('submit', function (e) {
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
        refreshFilters();   // 里面统一 syncDiffChips()：两组同款 chip 一起更新，不会漂移
      });
    });
    $$('.chip[data-scope]').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = b.dataset.scope;
        if (F.scopes[s]) delete F.scopes[s]; else F.scopes[s] = true;
        refreshFilters();
      });
    });
    syncDiffChips();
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
      $(selector).addEventListener('input', function () { setSearch(this.value); });
    });
    // 视图切换：分组（默认）/ 平铺。老报告没有 #rec-view 就保持默认分组，不报错
    $$('#rec-view [data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        var next = b.dataset.view === 'flat' ? 'flat' : 'group';
        if (next === recView) return;
        recView = next;
        recPage = 1;
        syncViewChips();
        renderRecords();
      });
    });
    syncViewChips();
    $('#rec-reset').addEventListener('click', function () {
      from.value = to.value = gen.value = '';
      F.from = F.to = F.gen = '';
      F.diffs = {};
      F.scopes = {};
      setSearch('');        // → refreshFilters() → syncDiffChips/syncScopeChips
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
        panel.cells[0].innerHTML = recView === 'group'
          ? groupDetail(visibleGroups[i])
          : playDetail(visibleRecords[i]);
      }
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    });
    $('#rec-prev').addEventListener('click', function () { recPage--; renderRecords(); });
    $('#rec-next').addEventListener('click', function () { recPage++; renderRecords(); });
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
