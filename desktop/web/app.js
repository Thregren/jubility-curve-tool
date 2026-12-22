(() => {
  'use strict';

  const qrMode = document.body.classList.contains('qr-mode');
  const STEPS = ['环境检查', '证书信任', '打开小程序', '获取记录', '数据归档'];
  const STAGE_INDEX = { welcome: 0, cert: 1, wechat: 2, reopen: 2, capture: 3, done: 4 };
  const RETRY = {
    check: [0, '重新检查环境'],
    cert: [1, '重试证书操作'],
    capture: [3, '重新开始抓取'],
  };
  const PIPELINE = ['等待登录', '读取记录', '补全详情', '保存数据包'];
  const ICONS = {
    scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M4 12h16"/>',
    arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    shield: '<path d="M12 22s7-3.5 7-10V5l-7-3-7 3v7c0 6.5 7 10 7 10Z"/><path d="m9 12 2 2 4-4"/>',
    pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    chat: '<path d="M20 11a7 7 0 0 1-7 7H9l-5 3 1.5-5.5A7 7 0 0 1 9 4h4a7 7 0 0 1 7 7Z"/><path d="M8 11h.01m4 0h.01m4 0h.01"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
    package: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7M8 17v-3m4 3v-5m4 5v-2"/>',
    table: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M9 10v9m6-9v9"/>',
    code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const view = $('#view');
  const steps = $('#steps');
  const logPanel = $('#logPanel');
  const logBody = $('#logBody');
  const logToggle = $('#logToggle');
  const toastEl = $('#toast');
  const demo = new URLSearchParams(location.search).has('demo');
  let state;
  let connected = false;
  let lastViewKey;
  let lastStepKey;
  let lastLog;
  let logOpener;
  let toastTimer;
  let actionPending = false;

  // 窗口关闭/刷新时通知本地宿主：宿主延迟 3 秒退出；若是刷新，新页面的轮询会立刻取消退出计时。
  const notifyClosing = () => {
    try {
      if (navigator.sendBeacon) navigator.sendBeacon('/api/bye', 'bye');
    } catch { /* 忽略：宿主还有心跳超时兜底 */ }
  };
  window.addEventListener('pagehide', notifyClosing);
  window.addEventListener('beforeunload', notifyClosing);

  document.addEventListener('click', onClick);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !logPanel.hidden) toggleLogs(false);
  });
  logToggle.addEventListener('click', () => toggleLogs(logPanel.hidden, logToggle));
  $('#closeLogs').addEventListener('click', () => toggleLogs(false));
  $('#copyLogs').addEventListener('click', () => {
    const lines = (state?.logs || []).map((line) => `${line.at} [${line.level}] ${line.text}`);
    copyText(lines.join('\n'));
  });

  renderSteps();
  if (demo) {
    receiveState({
      stage: 'capture', phase: 'capturing', busy: true, progress: 46,
      substage: '正在补全每局详情', version: '1.5.0',
      env: { checked: true, platformText: 'macOS', cert: { installed: true }, proxy: {} },
      run: { tokenCaptured: true, playerName: 'Jubeat 玩家', records: 1145, details: 538, detailTotal: 1145, elapsed: 83, eta: 95, attempts: 1 },
      logs: [
        { at: '15:04:00', level: 'info', text: '已读取 1,145 条游玩记录' },
        { at: '15:04:02', level: 'info', text: '开始补全记录详情' },
      ],
    });
  } else {
    poll();
    setInterval(updateCountdown, 300);
  }

  async function poll() {
    try {
      const response = await fetch('/api/state', { cache: 'no-store' });
      if (!response.ok) throw new Error('状态读取失败');
      receiveState(await response.json());
    } catch {
      connected = false;
      renderConnection();
      if (!state) {
        view.innerHTML = `<section class="surface loading">
          ${icon('alert')}<h1>暂时无法连接本地服务</h1><p>正在重试。若一直无法连接，请重新打开程序。</p>
        </section>`;
      }
    } finally {
      // 后台任务跑着的时候勤一点刷进度；空闲时放慢，少占 CPU / 少写本地服务日志
      const delay = document.hidden ? 2500 : (state?.busy || state?.stage === 'qr' ? 550 : 1400);
      setTimeout(poll, delay);
    }
  }

  function receiveState(next) {
    connected = true;
    renderConnection();
    if (state?.rev > next.rev) return;
    const previousStage = state?.stage;
    state = next;
    render(previousStage);
  }

  async function act(action, button) {
    if (demo) {
      toast('当前是界面预览');
      return;
    }
    if (actionPending) return;
    const payload = { action };
    if (action === 'save-upload-token') {
      const field = $('#uploadToken', view);
      const token = field ? field.value.trim() : '';
      if (!token) {
        toast('请先粘贴从谱面查看器生成的上传令牌', true);
        return;
      }
      payload.token = token;
    }
    if (action === 'select-profile') {
      const sel = $('#profileSelect', view);
      if (!sel || !sel.value) { toast('没有可切换的玩家数据包', true); return; }
      payload.roleid = sel.value;
    }
    actionPending = true;
    button.setAttribute('aria-disabled', 'true');
    try {
      const response = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.ok === false) {
        toast(body.error || '操作没有成功', true);
      } else {
        if (action === 'save-upload-token') {
          const field = $('#uploadToken', view);
          if (field) field.value = '';
        }
        if (body.state) receiveState(body.state);
        if (action === 'qr-restart') toast('正在刷新二维码');
      }
    } catch {
      toast('本地服务没有响应，请重新打开程序', true);
    } finally {
      button.removeAttribute('aria-disabled');
      actionPending = false;
    }
  }

  function onClick(event) {
    const action = event.target.closest('[data-action]');
    if (action) {
      event.preventDefault();
      if (!action.disabled && action.getAttribute('aria-disabled') !== 'true') act(action.dataset.action, action);
    }
    const copy = event.target.closest('[data-copy]');
    if (copy) copyText(copy.dataset.copy);
    const openLogs = event.target.closest('[data-open-logs]');
    if (openLogs) toggleLogs(true, openLogs);
  }

  function render(previousStage) {
    const key = viewKey(state);
    if (key !== lastViewKey) {
      const sameStage = previousStage === state.stage;
      const active = view.contains(document.activeElement) ? document.activeElement : null;
      const openFolds = sameStage ? [...view.querySelectorAll('details[open]')].map((fold) => fold.id) : [];
      lastViewKey = key;
      const uploadOpen = sameStage && !!view.querySelector('dialog[open]');
      view.innerHTML = viewFor(state);
      if (uploadOpen) view.querySelector('dialog')?.showModal();
      openFolds.forEach((id) => { const fold = document.getElementById(id); if (fold) fold.open = true; });
      if (active) {
        const replacement = sameStage && [...view.querySelectorAll('button, summary')].find((element) =>
          (active.dataset.action && active.dataset.action === element.dataset.action) ||
          (active.id && active.id === element.id));
        (replacement && !replacement.disabled ? replacement : $('h1', view))?.focus({ preventScroll: sameStage });
      }
    }
    renderSteps();
    setOptionalText('platformText', state.env.platformText);
    setOptionalText('versionText', state.version && ('v' + state.version.replace(/^v/, '')));
    $('[data-action="quit"]').disabled = false;
    if (qrMode) updateLive();
    else if (state.stage === 'capture') updateCapture(state);
    renderLogs();
  }

  function viewKey(s) {
    const { env, stage, busy, phase, error, output } = s;
    if (qrMode && stage === 'qr') return JSON.stringify([stage, busy, s.qr?.status, s.qr?.sessionId, s.qr?.message, s.qr?.yybError, s.upload]);
    if (qrMode && stage === 'capturing') return stage;
    switch (stage) {
      case 'capture': return JSON.stringify([stage, env.proxy.foreign, env.proxy.foreignText]);
      case 'cert': return JSON.stringify([stage, busy, phase, busy && s.substage, env.cert, s.upload]);
      case 'wechat':
      case 'reopen': return JSON.stringify([stage, busy, env.wechat, env.proxy.foreign, env.proxy.foreignText, s.upload]);
      case 'done': return JSON.stringify([stage, busy, output, env.data, s.upload]);
      case 'error': return JSON.stringify([stage, busy, phase, error]);
      default: return JSON.stringify([stage, busy, phase, env.checked, env.node, env.proxy.foreign, s.upload]);
    }
  }

  function viewFor(s) {
    if (qrMode) {
      if (s.stage === 'error') return qrErrorView(s);
      if (s.stage === 'capture' || s.stage === 'capturing') return capturingView(s);
      if (!s.output) return qrView(s);
    }
    switch (s.stage) {
      case 'cert': return certView(s);
      case 'wechat':
      case 'reopen': return wechatView(s);
      case 'capture': return captureView(s);
      case 'done': return doneView(s);
      case 'error': return errorView(s);
      default: return welcomeView(s);
    }
  }

  function renderConnection() {
    $('#connectionDot').classList.toggle('online', connected);
    const label = $('#connectionText');
    const text = connected ? '本地服务已连接' : '本地服务未连接';
    if (label.textContent !== text) label.textContent = text;
  }

  function setOptionalText(id, value) {
    const element = document.getElementById(id);
    element.textContent = value || '';
    element.hidden = !value;
  }

  function renderSteps() {
    if (!steps) return;
    const failed = state?.stage === 'error';
    const active = failed ? (RETRY[state.error?.retry]?.[0] ?? 0) : (STAGE_INDEX[state?.stage] ?? 0);
    const finished = state?.stage === 'done';
    const key = `${active}:${failed}:${finished}`;
    if (key === lastStepKey) return;
    lastStepKey = key;
    steps.innerHTML = STEPS.map((label, index) => {
      const current = index === active;
      const done = index < active || finished;
      const status = current ? (failed ? 'failed' : 'current') : done ? 'complete' : '';
      return `<li class="step ${status}" ${current ? 'aria-current="step"' : ''}>
        <span class="step-marker" aria-hidden="true">${done ? icon('check') : String(index + 1).padStart(2, '0')}</span>
        <span>${label}${done ? '<span class="sr-only">（已完成）</span>' : ''}</span>
      </li>`;
    }).join('');
  }

  function icon(name) {
    return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  }

  function button(action, label, style = '', { symbol, disabled = false } = {}) {
    return `<button class="button ${style}" type="button" data-action="${action}" ${disabled ? 'disabled' : ''}>
      <span>${esc(label)}</span>${symbol === 'spinner' ? '<span class="spinner" aria-hidden="true"></span>' : symbol ? icon(symbol) : ''}
    </button>`;
  }

  function heading(symbol, title, description, style = '') {
    return `<div class="section-heading">
      <span class="section-icon ${style}">${icon(symbol)}</span>
      <h1 tabindex="-1">${title}</h1>
      ${description ? `<p class="intro">${description}</p>` : ''}
    </div>`;
  }

  function fold(id, label, contents) {
    return `<details class="disclosure" id="${id}">
      <summary id="${id}-summary">${label}</summary>
      <div class="disclosure-body">${contents}</div>
    </details>`;
  }

  function notice(message, kind = 'info') {
    return `<div class="notice ${kind}">${icon(kind === 'info' ? 'info' : 'alert')}<div>${message}</div></div>`;
  }

  function meterArt() {
    const heights = [18, 30, 23, 46, 62, 38, 74, 88, 61, 97, 81, 54, 69, 44, 60, 32, 41, 22];
    return `<div class="meter-art" aria-hidden="true"><div class="meter-bars">${heights.map((height) =>
      `<span class="meter-column" style="--level:${height}%"></span>`).join('')}</div></div>`;
  }

  function profileSelector(s) {
    const up = s.upload || {}; const profiles = Array.isArray(up.profiles) ? up.profiles : [];
    if (!profiles.length) return '';
    const active = up.activeRoleid || '';
    const options = profiles.map((p) => `<option value="${esc(p.roleid)}"${p.roleid === active ? ' selected' : ''}>${esc(p.name || '未命名玩家')} · ${esc(p.roleid)} · ${num(p.records)} 局</option>`).join('');
    return `<div class="profile-row"><label for="profileSelect">本机已抓取玩家</label><select id="profileSelect" ${s.busy ? 'disabled' : ''}>${options}</select>${profiles.length > 1 ? `<button class="button compact" type="button" data-action="select-profile" ${s.busy ? 'disabled' : ''}>切换</button>` : ''}</div>
      <p class="upload-hint">当前玩家：${esc(up.activeName || '未命名')}（${esc(active || '?')}） · 各角色数据独立保存。</p>`;
  }

  function qrStatusText(qr) {
    switch (qr.status) {
      case 'starting': return '正在生成二维码';
      case 'pending': return '等待扫码';
      case 'scanned': return '已扫码 · 请在手机上确认';
      case 'confirmed': return '已确认 · 正在抓取';
      case 'capturing': return '已确认 · 正在抓取';
      default: return qr.status || '等待扫码';
    }
  }

  function qrView(s) {
    const qr = s.qr || {};
    const waiting = qr.status === 'pending' || qr.status === 'scanned' || qr.status === 'confirmed' || qr.status === 'capturing';
    return `
    <div class="qr-layout">
      <section class="surface qr-card" aria-label="登录二维码">
        <div class="qr-frame">${qr.image ? `<img src="${esc(qr.image)}" alt="YYB 微信登录二维码" width="320" height="320">` : `<div class="qr-placeholder"><span class="spinner" aria-hidden="true"></span><span>正在生成二维码…</span></div>`}</div>
        <div class="qr-controls">
          <span class="qr-status ${esc(qr.status || '')}" role="status">${esc(qrStatusText(qr))}</span>
          ${waiting ? button('qr-restart', '刷新二维码', 'compact') : ''}
        </div>
      </section>
      <div class="qr-side">
        <section class="surface qr-guide">
          ${heading('scan', '微信扫码抓取', '')}
          <p class="qr-hint">${esc(qr.message || '用手机微信扫码，在手机上确认授权。')}</p>
          ${qr.yybError ? `<p class="qr-error">${esc(qr.yybError)}</p>` : ''}
          <p class="qr-note">授权后自动识别绑定角色，抓取游玩记录并保存数据包。</p>
          ${profileSelector(s) || `<p class="qr-empty">首次抓取后，这里会显示本机玩家。不同角色的数据分开保存。</p>`}
        </section>
        <section class="surface qr-logbox">
          <h3>运行日志</h3>
          <pre class="live-logs" id="liveLogs" aria-label="运行日志"></pre>
        </section>
      </div>
    </div>`;
  }

  function capturingView(s) {
    return `<div class="surface qr-progress-card">
      ${heading('scan', '正在自动抓取游戏记录', '已确认授权，请保持程序打开。')}
      <div class="progress-line"><strong id="liveSubstage">${esc(s.substage || '准备中…')}</strong><span id="livePercent">${Math.round(s.progress || 0)}%</span></div>
      <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(s.progress || 0)}"><div class="progress-fill" id="progressFill" style="width:${Math.max(0, Math.min(100, s.progress || 0))}%"></div></div>
      <dl class="live-stats">
        <div><dt>当前玩家</dt><dd id="statPlayer">${esc(s.run?.playerName || s.qr?.playerName || '—')}</dd></div>
        <div><dt>游玩记录（累计）</dt><dd id="statRecords">${num(s.run?.records)}</dd></div>
        <div><dt>详情进度</dt><dd id="statDetails">${num(s.run?.details)} / ${num(s.run?.detailTotal)}</dd></div>
        <div><dt>已用时间</dt><dd id="statElapsed">${duration(s.run?.elapsed)}</dd></div>
      </dl>
      <div class="qr-logbox">
        <h3>实时日志</h3>
        <pre class="live-logs" id="liveLogs" aria-label="实时日志"></pre>
      </div>
      <div class="actions">
        <button class="button compact" type="button" data-action="cancel">取消抓取</button>
      </div>
    </div>`;
  }

  function qrErrorView(s) {
    const e = s.error || {};
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('alert', '当前步骤中断', '')}
        <div class="error-message"><strong>${esc(e.message || '操作未完成')}</strong>${e.hint ? `<p>${esc(e.hint)}</p>` : ''}</div>
        <div class="actions">${button('qr-restart', '重新扫码', 'primary', { symbol: 'arrow', disabled: s.busy })}<button class="button" type="button" data-open-logs>查看运行日志</button></div>
      </section>
      <aside class="context-pane" aria-labelledby="recovery-title">
        <h2 id="recovery-title">排查与恢复</h2>
        <p class="context-note">本次扫码流程已停止，已有玩家数据不受影响。如果授权持续被拒绝，请暂停重试，或改用标准版抓取。</p>
        <div class="context-actions">${button('quit', '退出程序', 'on-dark')}</div>
      </aside>
    </div>`;
  }

  function updateLive() {
    if (!state) return;
    const live = document.getElementById('liveLogs');
    if (live) {
      const logs = (state.logs || []).slice(-12);
      const key = JSON.stringify([logs.length, logs.at(-1)]);
      if (live.dataset.key !== key) {
        const follow = live.scrollHeight - live.scrollTop - live.clientHeight < 36;
        live.dataset.key = key;
        live.innerHTML = logs.map((l) => `<span class="${l.level === 'err' ? 'err' : l.level === 'warn' ? 'warn' : ''}">${esc(l.at)} ${esc(l.text)}</span>`).join('\n') || '等待日志…';
        if (follow) live.scrollTop = live.scrollHeight;
      }
    }
    if (state.stage === 'capturing' || state.stage === 'capture') {
      const p = Math.max(0, Math.min(100, Math.round(state.progress || 0)));
      const fill = document.getElementById('progressFill'); if (fill) fill.style.width = p + '%';
      fill?.parentElement.setAttribute('aria-valuenow', String(p));
      const pct = document.getElementById('livePercent'); if (pct) pct.textContent = p + '%';
      const sub = document.getElementById('liveSubstage'); if (sub) sub.textContent = state.substage || '准备中…';
      const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      set('statPlayer', state.run?.playerName || state.qr?.playerName || '—');
      set('statRecords', num(state.run?.records));
      set('statDetails', `${num(state.run?.details)} / ${num(state.run?.detailTotal)}`);
      set('statElapsed', duration(state.run?.elapsed));
    }
  }

  function welcomeView(s) {
    const checking = s.phase === 'checking';
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('pulse', '抓取游玩记录', '获取玩家资料和游玩记录，保存为本地数据包。完成后可上传到谱面查看器。')}
        ${notice('请先暂停 VPN 或其他代理软件，再开始抓取。', 'warning')}
        <div class="actions">
          ${button('check', checking ? '正在检查环境' : '检查本机环境', 'primary', { symbol: checking ? 'spinner' : 'arrow', disabled: checking || s.busy })}
          ${uploadBox(s)}
        </div>
        ${fold('system-settings', '程序会改动哪些系统设置？', '等待小程序请求时，程序会临时使用系统代理，并在操作结束后尝试还原。根证书的信任会保留，可在完成页撤销。')}
      </section>
      <aside class="context-pane" aria-labelledby="contents-title">
        <h2 id="contents-title">归档内容</h2>
        ${meterArt()}
        <ul class="output-list">
          <li>${icon('package')}<span>玩家数据包</span><span>JSON</span></li>
          <li>${icon('table')}<span>运行日志</span><span>TXT</span></li>
          <li>${icon('code')}<span>归档说明</span><span>TXT</span></li>
        </ul>
      </aside>
    </div>`;
  }

  function certView(s) {
    const { cert } = s.env;
    const installed = cert.installed;
    const installing = s.busy && s.phase === 'installing';
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('shield', '信任本工具的根证书', '程序需要这张证书才能读取小程序登录态。安装时请核对系统提示中的证书名称，再决定是否授权。')}
        ${notice(installing ? esc(s.substage || '正在处理根证书') : installed ? '系统已信任此证书，可继续。' : '<strong>证书名称</strong> <code>YYJ Extractor Root CA</code>')}
        <div class="actions">
          ${installed && !installing
            ? button('wechat-ready', '继续并开始抓取', 'primary', { symbol: 'arrow', disabled: s.busy })
            : button('install-cert', installing ? '正在处理证书' : '安装根证书', 'primary', { symbol: installing ? 'spinner' : 'arrow', disabled: s.busy })}
          ${s.busy && installing ? button('cancel', '取消') : button('check', '重新检查', '', { disabled: s.busy })}
          ${uploadBox(s)}
        </div>
        ${fold('certificate-help', '证书说明与手动安装', `完成后可从「数据归档」撤销根证书信任。
          ${cert.manual ? `<div class="copy-box"><code>${esc(cert.manual)}</code><button class="button compact" type="button" data-copy="${esc(cert.manual)}">复制命令</button></div>` : '<p>当前没有可用的手动安装命令。</p>'}`)}
      </section>
      <aside class="context-pane" aria-labelledby="cert-status-title">
        <h2 id="cert-status-title">证书状态</h2>
        <dl class="context-list">
          <div><dt>证书文件</dt><dd>${cert.present ? '已生成' : '尚未生成'}</dd></div>
          <div><dt>系统信任</dt><dd class="${installed ? 'positive' : 'attention'}">${installed ? '已信任' : '未信任'}</dd></div>
        </dl>
        ${cert.desc ? `<p class="context-note">${esc(cert.desc)}</p>` : ''}
        ${cert.error ? `<p class="context-note attention">${esc(cert.error)}</p>` : ''}
      </aside>
    </div>`;
  }

  function wechatView(s) {
    const proxy = s.env.proxy;
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('chat', '打开音游街小程序', '如果已经打开请关闭后再打开')}
        <p class="guide">先在这台电脑上登录微信，点击「开始抓取」，等待界面提示打开小程序。</p>
        ${proxy.foreign ? notice(`检测到其他代理正在运行${proxy.foreignText ? '（' + esc(proxy.foreignText) + '）' : ''}。请暂停后重新检查。`, 'warning') : ''}
        <div class="actions">
          ${button('start', '开始抓取', 'primary', { symbol: 'arrow', disabled: s.busy })}
          ${button('check', '重新检查', '', { disabled: s.busy })}
          ${uploadBox(s)}
        </div>
      </section>
      <aside class="context-pane" aria-labelledby="login-title">
        <h2 id="login-title">微信登录准备</h2>
        <div class="context-status ${s.env.wechat ? 'positive' : 'attention'}"><span></span>${s.env.wechat ? '已检测到微信运行' : '未检测到微信运行'}</div>
        ${meterArt()}
        <div class="context-note">
          <strong>近期登录可复用</strong>
          <p>如果刚抓取过，程序会先尝试复用有效登录态，成功后会直接读取记录。</p>
        </div>
      </aside>
    </div>`;
  }

  function captureView(s) {
    return `<div class="stage-grid">
      <section class="surface primary-pane capture-pane">
        ${heading('pulse', '<span data-live="title"></span>', '<span data-live="substage"></span>')}
        <div class="progress">
          <div class="progress-heading"><span id="progress-label">整体进度</span><strong data-live="percent"></strong></div>
          <div class="progress-track" role="progressbar" aria-labelledby="progress-label" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <span data-live="bar"></span>
          </div>
          <ol class="pipeline">${PIPELINE.map((label) => `<li><span class="pipe-marker" aria-hidden="true"></span>${label}</li>`).join('')}</ol>
        </div>
        ${s.env.proxy.foreign ? notice(`检测到其他代理正在运行${s.env.proxy.foreignText ? '（' + esc(s.env.proxy.foreignText) + '）' : ''}，可能影响记录读取。`, 'warning') : ''}
        <div class="actions">
          <button class="button danger" type="button" data-action="cancel" hidden>取消本次操作</button>
        </div>
      </section>
      <aside class="context-pane" aria-labelledby="session-title">
        <h2 id="session-title">本次运行</h2>
        <div class="context-status" data-live="playerWrap" hidden><span></span><b data-live="player"></b></div>
        <dl class="capture-stats">
          <div><dt data-live="metricLabel">已读取记录</dt><dd data-live="metric"></dd></div>
          <div><dt>运行用时</dt><dd data-live="elapsed"></dd></div>
        </dl>
        <dl class="context-list">
          <div data-live="detailsWrap" hidden><dt>详情进度</dt><dd data-live="details"></dd></div>
          <div data-live="etaWrap" hidden><dt>预计剩余</dt><dd data-live="eta"></dd></div>
          <div data-live="roundWrap" hidden><dt>等待轮次</dt><dd data-live="round"></dd></div>
        </dl>
        <div class="context-note latest" data-live="activityWrap" hidden>
          <strong>最新日志</strong>
          <p data-live="activity"></p>
          <button class="inline-button" type="button" data-open-logs>查看全部日志 ${icon('arrow')}</button>
        </div>
      </aside>
    </div>`;
  }

  function updateCapture(s) {
    const { run } = s;
    const progress = Math.max(0, Math.min(100, s.progress || 0));
    const archiving = s.phase === 'archiving' || progress >= 93;
    const waiting = Boolean(run.deadline) || (!run.tokenCaptured && progress < 8 && !archiving);
    const title = archiving ? '正在保存数据包'
      : waiting ? (run.deadline ? '在微信里重开小程序' : '正在准备抓取')
      : '正在读取游玩记录';
    const substage = waiting ? (run.deadline ? '完全关闭「音游街」后重新进入首页，程序会自动继续。' : '请等待界面提示。')
      : s.substage === '已截到登录态，微信可以退出了' ? '已获取登录态，正在准备读取记录。'
      : s.substage || '正在处理本次请求。';
    const live = (key) => $(`[data-live="${key}"]`, view);
    const write = (key, value) => {
      const element = live(key);
      if (element.textContent !== value) element.textContent = value;
    };

    write('title', title);
    write('substage', substage);
    write('percent', `${progress}%`);
    $('.progress-track', view).setAttribute('aria-valuenow', progress);
    live('bar').style.width = `${progress}%`;
    const current = waiting ? 0 : archiving ? 3 : progress >= 32 ? 2 : 1;
    view.querySelectorAll('.pipeline li').forEach((step, index) => {
      step.classList.toggle('current', index === current);
      step.classList.toggle('complete', index < current);
      if (index === current) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
    $('[data-action="cancel"]', view).hidden = !s.busy;
    live('playerWrap').hidden = !run.playerName;
    write('player', run.playerName || '');
    write('metricLabel', run.deadline ? '登录等待倒计时' : '已读取记录');
    updateCountdown();
    write('elapsed', duration(run.elapsed || 0));
    live('detailsWrap').hidden = !(run.detailTotal > 0) || waiting;
    write('details', `${num(run.details)} / ${num(run.detailTotal)}`);
    live('etaWrap').hidden = !(run.eta > 0) || waiting || archiving;
    write('eta', duration(run.eta));
    live('roundWrap').hidden = !(run.attempts > 1) || !waiting;
    write('round', num(run.attempts));
    const latest = s.logs?.at(-1);
    live('activityWrap').hidden = !latest;
    write('activity', latest ? `${latest.at}  ${latest.text}` : '');
  }

  function updateCountdown() {
    if (state?.stage !== 'capture') return;
    const run = state.run;
    const seconds = Math.ceil((run.deadline - Date.now()) / 1000);
    const text = run.deadline ? (seconds > 0 ? duration(seconds) : '超时') : num(run.records);
    const metric = $('[data-live="metric"]', view);
    if (metric && metric.textContent !== text) metric.textContent = text;
  }

  function doneView(s) {
    const out = s.output;
    const stats = out?.stats || s.env.data || {};
    const files = out?.files || [];
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('check', '抓取完成', '玩家数据包已保存到本机。')}
        ${out?.dir ? `<div class="archive-path">
          ${icon('folder')}<div><span>归档位置</span><code title="${esc(out.dir)}">${esc(out.dir)}</code></div>
          <button class="button compact" type="button" data-copy="${esc(out.dir)}">复制路径</button>
        </div>` : ''}
        ${files.length ? `<ul class="archive-files" aria-label="归档文件">${files.map(fileRow).join('')}</ul>` : ''}
        <div class="actions">
          ${button('open-folder', '打开归档文件夹', 'primary', { symbol: 'folder' })}
          ${uploadBox(s)}
        </div>

        ${qrMode ? '' : fold('certificate-remove', '撤销根证书信任', `撤销后，已保存的数据包仍会保存在本机。
          <div class="disclosure-actions">${button('uninstall-cert', '撤销根证书信任', 'danger compact', { disabled: s.busy })}</div>`)}
      </section>
      <aside class="context-pane" aria-labelledby="summary-title">
        <h2 id="summary-title">归档摘要</h2>
        ${stats.playerName ? `<p class="summary-player">${esc(stats.playerName)}</p>` : ''}
        <dl class="summary-stats">
          ${[['游玩记录', stats.records], ['谱面数', stats.charts], ['游玩天数', stats.days]]
            .map(([label, value]) => `<div><dt>${label}</dt><dd>${value == null ? '—' : num(value)}</dd></div>`).join('')}
        </dl>
        ${stats.ePlays ? `<p class="summary-note">E 级成绩（1–499,999 分） ${num(stats.ePlays)} 局另计</p>` : ''}
        ${stats.zeroPlays ? `<p class="summary-note">0 分 / 未完成 ${num(stats.zeroPlays)} 局另计（不算 E 级）</p>` : ''}
        ${stats.first && stats.last ? `<p class="summary-note">${esc(stats.first)} 至 ${esc(stats.last)}</p>` : ''}
        <div class="context-actions">${button(qrMode ? 'qr-restart' : 'again', qrMode ? '重新扫码' : '再次获取', 'on-dark', { symbol: 'arrow', disabled: s.busy })}</div>
      </aside>
    </div>`;
  }

  function uploadTokenForm(s) {
    return `<div class="token-row">
      <input type="password" id="uploadToken" name="uploadToken" placeholder="粘贴上传令牌" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="上传令牌" ${s.busy ? 'disabled' : ''}>
      <button class="button" type="button" data-action="save-upload-token" ${s.busy ? 'disabled' : ''}>保存令牌</button>
    </div>`;
  }

  function uploadBox(s) {
    const up = s.upload || {};
    const phase = up.phase || '';
    const hasData = !!up.hasData;
    const profileBar = profileSelector(s);
    const statusClass = phase === 'error' ? ' error' : (phase === 'done' ? ' ok' : '');
    const uploading = phase === 'uploading' || phase === 'saving';
    let controls = '';
    if (up.tokenInvalid) {
      controls += `<div class="notice warning"><div>上传令牌已失效。请打开 <a href="https://ub.thregren.world" target="_blank" rel="noreferrer">ub.thregren.world</a> 并登录，在「我的账号 → 外部工具上传」重新生成令牌，再把新令牌粘贴到下面保存。</div></div>
        ${uploadTokenForm(s)}
        <div class="actions">${button('clear-upload-token', '清除旧令牌', '', { disabled: s.busy })}</div>`;
    } else if (up.configured) {
      if (hasData) {
        controls += `<div class="actions">
          ${button('upload', uploading ? (phase === 'saving' ? '正在处理令牌…' : '正在上传…') : '上传本地数据到谱面查看器', 'primary', { symbol: uploading ? 'spinner' : 'arrow', disabled: s.busy })}
          ${button('clear-upload-token', '清除上传令牌', '', { disabled: s.busy })}
        </div>`;
      } else {
        controls += `<div class="actions">
          ${button(qrMode ? 'qr-restart' : 'check', qrMode ? '重新扫码' : '重新检查本地数据', '', { symbol: s.busy ? 'spinner' : undefined, disabled: s.busy })}
          ${button('clear-upload-token', '清除上传令牌', '', { disabled: s.busy })}
        </div>
        <p class="upload-hint">本机还没有可上传的数据包，请先抓取记录。</p>`;
      }
      controls += fold('replace-upload-token', '更换上传令牌', uploadTokenForm(s) + '<p class="upload-hint">在谱面查看器重新生成或撤销令牌后，旧令牌会失效，需要在这里更新。</p>');
    } else {
      controls += uploadTokenForm(s);
      if (!hasData) {
        controls += `<p class="upload-hint">保存令牌后，可以点「重新检查本地数据」确认已有快照；还没有数据时先完成一次抓取即可。</p>`;
      }
    }
    const message = up.message ? `<p class="upload-status${statusClass}" role="status">${esc(up.message)}</p>` : '';
    const files = hasData
      ? `<p class="upload-hint">将使用当前角色的单文件数据包（玩家资料 + 游玩记录 + 内嵌头像），上传时由工具拆成网站要求的 records.json、player.json、avatar.png 三个请求；缺失的可选内容自动跳过。</p>`
      : '';
    return `<button class="button" type="button" data-show-upload aria-haspopup="dialog">上传到谱面查看器</button>
    <dialog class="upload-box" aria-labelledby="upload-title">
      <form method="dialog"><button class="button compact">关闭</button></form>
      <h2 id="upload-title">上传到谱面查看器</h2>
      <p>将所选玩家的资料、游玩记录和头像上传到 <a href="https://ub.thregren.world" target="_blank" rel="noreferrer">ub.thregren.world</a>。各角色数据独立保存。</p>
      ${profileBar}
      <p class="upload-hint">还没有上传令牌？在浏览器登录 <a href="https://ub.thregren.world" target="_blank" rel="noreferrer">ub.thregren.world</a>，打开「我的账号 → 外部工具上传 → 生成令牌」，复制后粘贴到下面保存。令牌存入系统凭据库，90 天有效。</p>
      ${files}
      ${controls}
      ${message}
    </dialog>`;
  }

  function fileRow(file) {
    const type = file.kind.toUpperCase();
    const meta = fmtSize(file.size);
    return `<li><a class="archive-file" href="#" data-action="open-folder">
      <span class="file-type">${esc(type)}</span><strong>${esc(file.label || file.name)}</strong>
      <span class="file-meta">${meta}</span>${icon('arrow')}
    </a></li>`;
  }

  function errorView(s) {
    const error = s.error || {};
    const retry = RETRY[error.retry] || RETRY.check;
    const restoring = s.busy && s.phase === 'restoring';
    return `<div class="stage-grid">
      <section class="surface primary-pane">
        ${heading('alert', '当前步骤中断', '', 'section-icon-error')}
        <div class="error-message"><strong>${esc(error.message || '操作未完成')}</strong>
          ${error.hint ? `<p>${esc(error.hint)}</p>` : ''}
        </div>
        <div class="actions">
          ${button('retry', retry[1], 'primary', { symbol: 'arrow', disabled: s.busy })}
          ${button('restore', restoring ? '正在还原代理' : '还原系统代理', '', { symbol: restoring ? 'spinner' : undefined, disabled: s.busy })}
        </div>
      </section>
      <aside class="context-pane" aria-labelledby="recovery-title">
        <h2 id="recovery-title">排查与恢复</h2>
        <p class="context-note">检查微信登录、证书信任和代理状态。若等待超时，请完全关闭小程序后重开。</p>
        <p class="context-note">还原系统代理会尝试恢复运行前的代理设置。证书信任需要单独撤销。</p>
        <div class="context-actions">
          <button class="button on-dark" type="button" data-open-logs>查看运行日志 ${icon('arrow')}</button>
          ${error.retry !== 'check' ? button('check', '重新检查环境', 'on-dark', { disabled: s.busy }) : ''}
        </div>
      </aside>
    </div>`;
  }

  function renderLogs() {
    const logs = state?.logs || [];
    setOptionalText('logCount', logs.length ? num(logs.length) : '');
    $('#copyLogs').disabled = !logs.length;
    if (logPanel.hidden) return;
    const newest = logs.at(-1);
    const key = JSON.stringify([logs.length, newest, logs[0]]);
    if (key === lastLog) return;
    const follow = logBody.scrollHeight - logBody.scrollTop - logBody.clientHeight < 32;
    lastLog = key;
    logBody.innerHTML = logs.length
      ? logs.map((line) => `<div class="log-line ${line.level === 'err' ? 'log-error' : line.level === 'warn' ? 'log-warning' : ''}"><time>${esc(line.at)}</time><span>${esc(line.text)}</span></div>`).join('')
      : '<p class="log-empty">还没有运行日志。</p>';
    if (follow) logBody.scrollTop = logBody.scrollHeight;
  }

  function toggleLogs(open, opener) {
    if (open === !logPanel.hidden) return;
    logPanel.hidden = !open;
    logToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      logOpener = opener;
      renderLogs();
      logBody.scrollTop = logBody.scrollHeight;
      $('#logTitle').focus();
    } else {
      (logOpener?.isConnected ? logOpener : logToggle).focus();
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
    } catch {
      const active = document.activeElement;
      const field = document.createElement('textarea');
      field.className = 'sr-only';
      field.value = text;
      document.body.appendChild(field);
      field.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch {}
      field.remove();
      active?.focus();
      toast(copied ? '已复制' : '复制失败', !copied);
    }
  }

  view.addEventListener('click', (event) => {
    if (event.target.closest('[data-show-upload]')) view.querySelector('dialog').showModal();
  });

  function toast(message, isError = false) {
    (view.querySelector('dialog[open]') || document.body).append(toastEl);
    toastEl.textContent = message;
    toastEl.classList.toggle('toast-error', isError);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3600);
  }

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function num(value) {
    return Number(value || 0).toLocaleString('zh-CN');
  }

  function duration(seconds) {
    const sec = Math.max(0, Math.round(seconds || 0));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  function fmtSize(bytes) {
    const size = Number(bytes || 0);
    if (!size) return '—';
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
  }
})();
