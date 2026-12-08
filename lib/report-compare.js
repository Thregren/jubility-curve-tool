/* Compare chart-level samples in the offline report. The shared file contains aggregates only. */
(function () {
  'use strict';

  const FORMAT = 'yyj-chart-comparison';
  const VERSION = 1;
  const MODES = ['NORMAL', 'HARD', 'EASY'];
  const DIFFICULTIES = { 1: 'BASIC', 2: 'ADVANCED', 3: 'EXTREME' };
  const BANDS = ['≤7', '8 – 8.9', '9 – 9.9', '≥10'];

  function quantile(sorted, fraction) {
    const index = (sorted.length - 1) * fraction;
    const low = Math.floor(index), high = Math.ceil(index);
    return sorted[low] + (index - low) * (sorted[high] - sorted[low]);
  }

  function median(values) {
    return values.length ? quantile(values.slice().sort((a, b) => a - b), 0.5) : null;
  }

  function shiftDate(date, days) {
    return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  }

  function chartKey(stat) {
    return stat.sid + '_' + stat.diff;
  }

  function aggregate(plays) {
    const charts = new Map();
    for (const play of plays) {
      const key = chartKey(play) + '_' + play.mode;
      let chart = charts.get(key);
      if (!chart) {
        chart = { sid: play.sid, diff: play.diff, mode: play.mode, level: play.level, rating: play.rating, rates: [], delays: [], misses: [] };
        charts.set(key, chart);
      }
      chart.rates.push(play.rate);
      if (Number.isFinite(play.delay)) chart.delays.push(play.delay);
      if (Number.isFinite(play.miss)) chart.misses.push(play.miss);
      chart.rating = Math.max(chart.rating, play.rating);
      chart.level = play.level;
    }
    return Array.from(charts.values(), ({ rates, delays, misses, ...chart }) => {
      rates.sort((a, b) => a - b);
      return {
        ...chart, count: rates.length, best: rates.at(-1), median: quantile(rates, 0.5),
        spread: rates.length >= 5 ? quantile(rates, 0.75) - quantile(rates, 0.25) : null,
        delay: delays.length >= 3 ? median(delays) : null, miss: misses.length >= 3 ? median(misses) : null
      };
    });
  }

  function parseSummary(text) {
    const file = JSON.parse(text);
    const isDay = (date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
      && Number.isFinite(Date.parse(date)) && shiftDate(date, 0) === date;
    if (file?.format !== FORMAT || file.version !== VERSION || !Array.isArray(file.charts)
      || !isDay(file.from) || !isDay(file.to) || file.from > file.to) throw new Error('format');

    const unique = new Set();
    for (const chart of file.charts) {
      if (!chart || typeof chart.sid !== 'string' || !chart.sid.trim() || !Number.isInteger(chart.diff)
        || !DIFFICULTIES[chart.diff] || !MODES.includes(chart.mode) || !Number.isSafeInteger(chart.count) || chart.count < 1
        || ![chart.level, chart.best, chart.median, chart.rating].every((value) => Number.isFinite(value) && value >= 0)
        || chart.median > chart.best
        || (chart.delay !== null && !Number.isFinite(chart.delay))
        || (chart.miss !== null && (!Number.isFinite(chart.miss) || chart.miss < 0 || chart.miss > 1))
        || (chart.count < 5 ? chart.spread !== null : !Number.isFinite(chart.spread) || chart.spread < 0)) {
        throw new Error('chart');
      }
      const key = chartKey(chart) + '_' + chart.mode;
      if (unique.has(key)) throw new Error('duplicate');
      unique.add(key);
    }
    return file;
  }

  function pairCharts(reference, current) {
    const byChart = new Map(reference.map((chart) => [chartKey(chart), chart]));
    const paired = [];
    for (const own of current) {
      const base = byChart.get(chartKey(own));
      if (!base) continue;
      // Judge ties at the two-decimal precision used by the report.
      const gain = (Math.round(own.best * 100) - Math.round(base.best * 100)) / 100;
      paired.push({
        base, own, gain, medianGain: own.median - base.median, ratingGain: own.rating - base.rating,
        delayGain: own.delay != null && base.delay != null ? own.delay - base.delay : null,
        missGain: own.miss != null && base.miss != null ? (own.miss - base.miss) * 100 : null
      });
    }
    return paired;
  }

  function levelBand(level) {
    return level <= 7 ? BANDS[0] : level < 9 ? BANDS[1] : level < 10 ? BANDS[2] : BANDS[3];
  }

  function groupByBand(paired) {
    const groups = new Map();
    for (const pair of paired) {
      const key = pair.own.diff + ' / ' + levelBand(pair.own.level);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pair);
    }
    return Array.from(groups.values()).sort((a, b) => a[0].own.diff - b[0].own.diff
      || a[0].own.level - b[0].own.level);
  }

  function signed(value, digits = 2) {
    if (!Number.isFinite(value)) return '—';
    const rounded = Number(value.toFixed(digits));
    return (rounded > 0 ? '+' : '') + rounded.toFixed(digits);
  }

  function rangeLabel(range) {
    return range.from + ' — ' + range.to;
  }

  window.initYYJComparison = function (data, helpers) {
    const { dayOf, modeOf, esc, songText, openDrill } = helpers;
    const $ = (id) => document.getElementById(id);
    const periods = $('compare-periods');
    const status = $('compare-status');
    const output = $('compare-result');
    if (!data.daily.length) {
      $('compare-form').replaceChildren(status);
      status.textContent = '暂无 D 及以上成绩可对比。';
      return;
    }

    const allRange = { from: data.meta.first, to: data.meta.last };
    const allPlays = data.recs.filter((r) => r[5] > 0 && Number.isFinite(r[4]) && Number.isFinite(r[7])).map((r) => ({
      sid: r[1], diff: r[2], level: r[3], date: dayOf(r[0]), mode: modeOf(r), rate: r[4], rating: r[7],
      delay: r[10], miss: (r[17] || {}).miss   // 老/坏数据可能没有明细对象，别在 init 就抛
    }));
    let allCharts;
    const fullSummary = () => allCharts ??= aggregate(allPlays);
    let peer = null;
    let importError = '';
    let readingPeer = false;
    let importVersion = 0;
    let drillTargets = [];

    const rate = (value) => value.toFixed(2) + '%';
    const inRange = (day, range) => day >= range.from && day <= range.to;
    const dateValue = (period, edge) => $('compare-' + period + '-' + edge).value;
    const readRange = (period) => ({ from: dateValue(period, 'from'), to: dateValue(period, 'to') });
    const metric = (label, value, detail) => '<div><dt>' + label + '</dt><dd>' + value + '</dd><small>' + detail + '</small></div>';
    const countDirection = (pairs, sign) => pairs.filter((pair) => Math.sign(pair.gain) === sign).length;
    const title = (chart) => data.songs[chart.sid]?.t ?? chart.sid;

    const dates = data.daily.map((day) => day.date);
    const recentStart = shiftDate(allRange.to, -29);
    const earlierStart = shiftDate(recentStart, -30);
    const hasBothWindows = dates.some((day) => day >= earlierStart && day < recentStart);
    const split = hasBothWindows ? recentStart : dates[Math.floor(dates.length / 2)];
    $('compare-old-from').value = hasBothWindows && earlierStart > allRange.from ? earlierStart : allRange.from;
    $('compare-old-to').value = dates.length > 1 ? shiftDate(split, -1) : allRange.from;
    $('compare-new-from').value = split;
    $('compare-new-to').value = allRange.to;

    function render() {
      const againstPeer = $('compare-type').value === 'peer';
      const mode = $('compare-mode').value;
      const difficulty = Number($('compare-diff').value);
      periods.hidden = againstPeer;
      $('compare-peer').hidden = !againstPeer;
      status.textContent = '';
      output.hidden = true;
      drillTargets = [];

      const baseNames = againstPeer ? ['好友', '我'] : ['前期', '后期'];
      const referenceRange = againstPeer ? peer : readRange('old');
      const currentRange = againstPeer ? allRange : readRange('new');
      if (againstPeer && !peer) {
        status.textContent = readingPeer ? '正在读取好友摘要…' : (importError || '选择好友导出的 JSON 摘要开始比较。');
        return;
      }
      if (!againstPeer && (!referenceRange.from || !referenceRange.to || !currentRange.from || !currentRange.to
        || referenceRange.from > referenceRange.to || currentRange.from > currentRange.to || referenceRange.to >= currentRange.from)) {
        status.textContent = '请选择两个有效的时段，前期结束日期须早于后期开始日期。';
        return;
      }

      const matchesControls = (chart) => chart.mode === mode && (!difficulty || chart.diff === difficulty);
      const periodCharts = (range) => aggregate(allPlays.filter((play) => matchesControls(play) && inRange(play.date, range)));
      const reference = againstPeer ? peer.charts.filter(matchesControls) : periodCharts(referenceRange);
      const current = againstPeer ? fullSummary().filter(matchesControls) : periodCharts(currentRange);
      const compared = pairCharts(reference, current);
      const coverage = baseNames[0] + ' ' + rangeLabel(referenceRange) + '（' + reference.length + ' 张） · '
        + baseNames[1] + ' ' + rangeLabel(currentRange) + '（' + current.length + ' 张）';
      if (!compared.length) {
        status.textContent = coverage + ' · 当前条件下没有可配对的有效谱面。';
        return;
      }

      output.hidden = false;
      $('compare-coverage').textContent = coverage;
      const wins = countDirection(compared, 1), ties = countDirection(compared, 0);
      const stable = compared.filter((pair) => pair.own.spread != null && pair.base.spread != null);
      const spreadGain = median(stable.map((pair) => pair.own.spread - pair.base.spread));
      const delays = compared.map((pair) => pair.delayGain).filter(Number.isFinite);
      const misses = compared.map((pair) => pair.missGain).filter(Number.isFinite);
      $('compare-metrics').innerHTML = [
        metric('共同谱面', compared.length, '按同难度和模式配对'),
        metric('最佳达成率差', signed(median(compared.map((pair) => pair.gain))), '百分点 · 各谱面差值的中位数'),
        metric('日常达成率差', signed(median(compared.map((pair) => pair.medianGain))), '百分点 · 各谱面中位数差的中位数'),
        metric('领先 / 持平 / 落后', wins + ' / ' + ties + ' / ' + (compared.length - wins - ties), '按最佳达成率'),
        metric('波动差', signed(spreadGain), stable.length + ' 张可计算 · 负值表示更稳定'),
        metric('判定延迟差', delays.length ? signed(median(delays), 1) + ' ms' : '—', delays.length + ' 张有配对数据'),
        metric('MISS 率差', signed(median(misses)), misses.length + ' 张有配对数据 · 百分点')
      ].join('');

      const coverOf = (sid) => {
        const song = sid != null ? data.songs[sid] : null;
        return song && song.c
          ? '<img class="compare-cover" src="' + song.c + '" width="24" height="24" alt="" loading="lazy" decoding="async">'
          : '';
      };
      function drillButton(pairs, label, text, range, sid) {
        drillTargets.push({
          keys: new Set(pairs.map((pair) => chartKey(pair.own))),
          label, mode, range
        });
        return '<button class="record-toggle" type="button" data-compare-drill="' + (drillTargets.length - 1) + '">'
          + coverOf(sid) + songText(text) + '</button>';
      }

      const groups = groupByBand(compared).map((group) => {
        const sample = group[0].own;
        const label = DIFFICULTIES[sample.diff] + ' · ' + levelBand(sample.level);
        const better = countDirection(group, 1), same = countDirection(group, 0);
        return '<tr><td>' + drillButton(group, label, label, currentRange) + '</td><td class="n">' + group.length
          + '</td><td class="n">' + signed(median(group.map((pair) => pair.gain))) + '</td><td class="n">'
          + signed(median(group.map((pair) => pair.medianGain))) + '</td><td class="n">' + better + ' / ' + same
          + ' / ' + (group.length - better - same) + '</td></tr>';
      });
      $('compare-bands').innerHTML = '<table><thead><tr><th>难度和定数段</th><th class="n">共同谱面</th>'
        + '<th class="n">最佳差中位</th><th class="n">日常差中位</th><th class="n">领先 / 持平 / 落后</th></tr></thead><tbody>'
        + groups.join('') + '</tbody></table>';

      const variation = (pair) => pair.base.spread == null ? -1 : (pair.own.spread ?? -1);
      const order = {
        gain: (a, b) => b.gain - a.gain,
        drop: (a, b) => a.gain - b.gain,
        plays: (a, b) => b.own.count - a.own.count,
        variation: (a, b) => variation(b) - variation(a)
      }[$('compare-sort').value];
      const chartRows = compared.sort((a, b) => order(a, b) || title(a.own).localeCompare(title(b.own), 'zh-CN')).map((pair) => {
        const { base, own } = pair;
        const label = title(own) + ' · ' + DIFFICULTIES[own.diff];
        const showsSpread = base.spread != null && own.spread != null;
        const baseCount = againstPeer ? base.count : drillButton([pair], label, base.count, referenceRange);
        const cells = [
          own.level === base.level ? own.level : esc(base.level + ' → ' + own.level),
          baseCount + ' / ' + drillButton([pair], label, own.count, currentRange), rate(base.best) + ' / ' + rate(own.best),
          '<span class="' + (pair.gain > 0 ? 'positive' : pair.gain < 0 ? 'negative' : '') + '">' + signed(pair.gain) + '</span>',
          rate(base.median) + ' / ' + rate(own.median),
          showsSpread ? base.spread.toFixed(2) + ' / ' + own.spread.toFixed(2) : '—',
          signed(pair.ratingGain, 1), signed(pair.delayGain, 1), signed(pair.missGain)
        ];
        return '<tr><td class="name">' + drillButton([pair], label, label, currentRange, pair.own.sid)
          + '</td><td class="n">' + cells.join('</td><td class="n">') + '</td></tr>';
      });
      const pairLabel = baseNames.join(' / ');
      $('compare-charts').innerHTML = '<table><thead><tr><th>谱面</th><th class="n">定数</th><th class="n">有效局数 · ' + pairLabel
        + '</th><th class="n">最佳达成率 · ' + pairLabel + '</th><th class="n">最佳差</th><th class="n">中位达成率 · ' + pairLabel
        + '</th><th class="n">波动 · ' + pairLabel + '</th><th class="n">最佳单曲值差</th>'
        + '<th class="n">判定延迟差 (ms)</th><th class="n">MISS 率差</th></tr></thead><tbody>'
        + chartRows.join('') + '</tbody></table>';
    }

    $('compare-form').addEventListener('submit', (event) => event.preventDefault());
    $('compare-form').addEventListener('change', (event) => {
      if (event.target.id !== 'compare-file') render();
    });
    $('compare-sort').addEventListener('change', render);

    $('compare-file').addEventListener('change', async (event) => {
      const version = ++importVersion;
      const file = event.target.files[0];
      peer = null;
      importError = '';
      readingPeer = !!file;
      render();
      let summary = null, error = '';
      if (file) {
        try {
          summary = parseSummary(await file.text());
        } catch {
          error = '读取失败。请选择新版音游街报告导出的对比摘要 JSON。';
        }
      }
      if (version !== importVersion) return;
      peer = summary;
      importError = error;
      readingPeer = false;
      render();
    });

    $('compare-export').addEventListener('click', () => {
      const json = JSON.stringify({ format: FORMAT, version: VERSION, ...allRange, charts: fullSummary() });
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'yyj-compare-' + allRange.to + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = '对比摘要已生成。';
    });

    $('tab-compare').addEventListener('click', (event) => {
      const button = event.target.closest('[data-compare-drill]');
      if (!button) return;
      const { keys, label, mode, range } = drillTargets[Number(button.dataset.compareDrill)];
      openDrill(label + ' · ' + mode, (r) => keys.has(r[1] + '_' + r[2])
        && modeOf(r) === mode && inRange(dayOf(r[0]), range) && r[5] > 0, rangeLabel(range) + ' · 我的有效局');
    });
    render();
  };
})();
