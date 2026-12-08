(() => {
  'use strict';

  const STEPS = [
    { title: '环境检查', desc: '查看本机状态' },
    { title: '信任证书', desc: '确认系统信任' },
    { title: '准备微信', desc: '确认小程序可用' },
    { title: '重开小程序', desc: '准备开始等待' },
    { title: '获取与生成', desc: '等待、读取记录、生成报告' },
    { title: '完成', desc: '查看归档文件' },
  ];

  const STAGE_INDEX = { welcome: 0, cert: 1, wechat: 2, reopen: 3, capture: 4, done: 5, error: 0 };
  const RETRY_LABEL = { cert: '重试安装', capture: '重新开始等待', render: '用现有快照重新生成', check: '重新检查环境' };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  let state = null;
  let lastKey = '';
  let toastTimer = 0;
  let pollTimer = 0;
  let connected = false;

  const view = $('#view');
  const logPanel = $('#logPanel');
  const logBody = $('#logBody');
  const toastEl = $('#toast');

  init();

  function init() {
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
    $('#logToggle').addEventListener('click', () => toggleLogs());
    $('#closeLogs').addEventListener('click', () => toggleLogs(false));
    $('#copyLogs').addEventListener('click', copyLogs);
    setInterval(tick, 350);
    poll();
    schedulePoll();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const delay = document.hidden ? 1600 : 650;
    pollTimer = setTimeout(async () => {
      await poll();
      schedulePoll();
    }, delay);
  }

  async function poll() {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const next = await res.json();
      connected = true;
      state = next;
      render();
    } catch (err) {
      connected = false;
      updateEnvDot();
    }
  }

  async function act(name, btn) {
    if (!name) return;
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) {
        toast(body.error || '操作没有成功', true);
      } else if (body.state) {
        state = body.state;
        render(true);
      }
    } catch (err) {
      toast('本地服务没有响应，请重新打开程序', true);
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
      setTimeout(poll, 220);
    }
  }

  function onClick(event) {
    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
      event.preventDefault();
      act(actionEl.getAttribute('data-action'), actionEl);
      return;
    }
    const copyEl = event.target.closest('[data-copy]');
    if (copyEl) {
      copyText(copyEl.getAttribute('data-copy'));
      return;
    }
    if (event.target.closest('[data-open-logs]')) {
      toggleLogs(true);
    }
  }

  function onChange(event) {
    if (event.target.matches('.check input')) {
      const btn = $('#wxNext');
      const foreign = !!(state && state.env && state.env.proxy && state.env.proxy.foreign);
      if (btn) btn.disabled = !['ckLogin', 'ckVpn', 'ckMini'].every((id) => {
        const el = document.getElementById(id);
        return el && el.checked;
      }) || foreign || !!(state && state.busy);
    }
  }

  function render(force) {
    if (!state) return;
    const key = viewKey(state);
    if (force || key !== lastKey) {
      lastKey = key;
      view.innerHTML = viewFor(state);
    }
    renderSteps();
    renderTop();
    updateLive();
    renderLogs();
  }

  function viewKey(s) {
    const busyKey = (s.stage === 'welcome' || s.stage === 'cert') ? String(s.busy) : '';
    const proxyKey = s.env && s.env.proxy ? [s.env.proxy.foreign, s.env.proxy.stale].join(',') : '';
    const portKey = s.env && s.env.ports ? [s.env.ports.mitmBusy, s.env.ports.pacBusy].join(',') : '';
    return [s.stage, busyKey, proxyKey, portKey, s.error ? s.error.message : '', s.output ? s.output.dir : '', String(s.env.checked)].join('|');
  }

  function viewFor(s) {
    switch (s.stage) {
      case 'cert': return certView(s);
      case 'wechat': return wechatView(s);
      case 'reopen': return reopenView(s);
      case 'capture': return captureView(s);
      case 'done': return doneView(s);
      case 'error': return errorView(s);
      default: return welcomeView(s);
    }
  }

  // ---------- 视图 ----------

  function welcomeView(s) {
    const checking = s.busy && s.phase === 'checking';
    const failed = s.error && !checking;
    return `
    <div class="panel">
      <div class="eyebrow">音游街 · 游玩记录与成绩分析</div>
      <h1>把「音游街」的游玩记录<br>整理成离线透视报告</h1>
      <p class="lead">确认本机环境后，程序会临时使用系统代理等待小程序登录态，再联网读取游玩记录。
      透视报告、CSV 和记录快照保存在本机。</p>

      ${checking ? `
        <div class="notice info" role="status">
          <span class="ico"><span class="spinner" style="width:11px;height:11px;border-width:2px"></span></span>
          <div><strong>正在检查本机环境</strong><br>此时还未开始等待登录态或读取记录。</div>
        </div>` : ''}

      ${failed ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>${esc(s.error.message)}</strong><br>${esc(s.error.hint || '')}</div>
        </div>` : ''}

      ${!checking && !failed ? `
        <div class="grid three" style="margin-top:22px">
          ${featureCard('单文件 HTML 报告', '双击 report.html 即可在浏览器里离线查看，无需运行本程序。')}
          ${featureCard('交叉表与 best60', '可自选行、列和指标，也可查看 best60 构成、目标规划和谱面库。')}
          ${featureCard('CSV 数据表', '归档的 pivot/ 目录包含明细、谱面库、best60 和常用交叉表。')}
        </div>` : ''}

      <div class="notice">
        <span class="ico">!</span>
        <div><strong>开始前请先停止 VPN / 代理软件</strong><br>
        这类软件可能覆盖系统代理，导致程序收不到小程序请求。</div>
      </div>

      <div class="actions">
        <button class="btn primary" data-action="check" ${s.busy ? 'disabled' : ''}>
          ${s.busy ? '<span class="spinner"></span> 正在检查' : (failed ? '重新检查环境' : '开始检查环境')}
        </button>
        <span class="muted">${s.env.checked && s.env.cert && s.env.cert.installed ? '已检测到受信任的根证书' : '环境检查会确认是否需要安装根证书'}</span>
      </div>

      <details class="fold">
        <summary>程序会改动哪些设置？</summary>
        <div class="body">
          等待小程序请求时，程序会临时修改系统代理，并在该环节结束后尝试还原。
          根证书的信任不会随代理还原而撤销；完成页提供撤销入口。报告和记录快照保存在本机。
        </div>
      </details>
    </div>`;
  }

  function featureCard(title, text) {
    return `<div class="card"><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;
  }

  function certView(s) {
    const installed = !!(s.env.cert && s.env.cert.installed);
    const present = !!(s.env.cert && s.env.cert.present);
    return `
    <div class="panel">
      <div class="eyebrow">第 2 步 · 证书信任</div>
      <h1>确认系统是否信任<br>本工具的根证书</h1>
      <p class="lead">读取音游街小程序的登录态需要系统信任本工具生成的根证书。
      「证书文件已生成」不代表系统已信任，请查看下面的两项状态。</p>

      <div class="status-grid">
        <div class="status-row"><span class="label">证书文件</span><span class="value ${present ? 'ok' : 'warn'}">${present ? '已生成' : '尚未生成'}</span></div>
        <div class="status-row"><span class="label">系统信任</span><span class="value ${installed ? 'ok' : 'warn'}">${installed ? '已信任' : '未信任'}</span></div>
      </div>
      ${s.env.cert && s.env.cert.desc ? `<div class="cert-finger">${esc(s.env.cert.desc)}</div>` : ''}

      ${installed ? `
        <div class="notice ok"><span class="ico">✓</span><div><strong>已检测到系统信任</strong><br>无需重复安装。</div></div>
        <div class="actions">
          <button class="btn primary" data-action="wechat-ready" ${s.busy ? 'disabled' : ''}>继续</button>
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>重新检查环境</button>
        </div>` : `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>安装时，系统可能要求授权</strong><br>
          请核对系统提示中的证书名称和操作；只有确认愿意信任此证书时才授权，否则可以取消。</div>
        </div>
        <div class="actions">
          <button class="btn primary" data-action="install-cert" ${s.busy ? 'disabled' : ''}>
            ${s.busy ? '<span class="spinner"></span> 正在处理…' : '安装根证书'}
          </button>
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>重新检查环境</button>
          ${s.busy ? '<button class="btn ghost" data-action="cancel">取消</button>' : ''}
        </div>`}

      <details class="fold">
        <summary>证书说明与安装排查</summary>
        <div class="body">
          证书名称是 <code>YYJ Extractor Root CA</code>。程序在等待音游街小程序请求时使用它；
          安装后，系统信任会保留，除非另行撤销。完成页提供「撤销根证书信任」入口。
          <br><br>如果安装状态不确定，请先重新检查。下方如有手动安装命令，同样会更改系统信任设置，请确认后再使用。
          ${s.env.cert && s.env.cert.manual ? `
          <div class="copy-cmd"><code>${esc(s.env.cert.manual)}</code>
          <button class="icon-btn" data-copy="${esc(s.env.cert.manual)}">复制</button></div>` : `
          <p class="muted">目前没有可显示的手动安装命令。</p>`}
        </div>
      </details>
    </div>`;
  }

  function wechatView(s) {
    const wx = s.env.wechat;
    const foreign = !!(s.env.proxy && s.env.proxy.foreign);
    return `
    <div class="panel">
      <div class="eyebrow">第 3 步 · 准备微信</div>
      <h1>打开微信<br>确认能进小程序</h1>
      <p class="lead">请先确认这台电脑上的微信已登录，并且能打开音游街。这里是准备步骤，还未开始等待小程序请求。</p>

      <div class="status-grid">
        <div class="status-row"><span class="label">微信进程</span><span class="value ${wx ? 'ok' : 'warn'}">${wx ? '检测到在运行' : '没检测到，请先打开微信'}</span></div>
        <div class="status-row"><span class="label">根证书</span><span class="value ${s.env.cert && s.env.cert.installed ? 'ok' : 'warn'}">${s.env.cert && s.env.cert.installed ? '已信任' : '未信任'}</span></div>
        <div class="status-row"><span class="label">系统代理</span><span class="value">${esc((s.env.proxy && s.env.proxy.text) || '无状态信息')}</span></div>
        <div class="status-row"><span class="label">界面浏览器</span><span class="value">${esc(s.env.browser || '可尝试使用系统默认浏览器')}</span></div>
        <div class="status-row wide"><span class="label">VPN / 代理覆盖</span><span class="value ${foreign ? 'warn' : 'ok'}">${foreign ? esc(s.env.proxy.foreignText || '检测到第三方代理') : '未检测到覆盖'}</span></div>
      </div>

      ${foreign ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>检测到第三方代理设置</strong><br>
          当前生效的是 ${esc(s.env.proxy.foreignText || '第三方代理')}，可能阻止程序收到小程序请求。
          请停止相关软件后重新检查。</div>
        </div>
        <div class="actions" style="margin-top:12px">
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>我已停止，重新检查</button>
        </div>` : ''}

      ${s.env.proxy && s.env.proxy.stale ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>发现上次保存的代理设置备份</strong><br>
          点「还原系统代理」尝试恢复备份中的设置；此操作不影响报告文件和根证书信任。</div>
        </div>
        <div class="actions" style="margin-top:12px">
          <button class="btn" data-action="restore" ${s.busy ? 'disabled' : ''}>还原系统代理</button>
        </div>` : ''}

      ${s.env.ports && (s.env.ports.mitmBusy || s.env.ports.pacBusy) ? `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>本机端口被占用</strong><br>
          检测到端口 ${s.env.ports.mitmBusy ? '8899 ' : ''}${s.env.ports.pacBusy ? '45931 ' : ''}正在使用，程序可能无法开始等待。</div>
        </div>` : ''}

      ${wx ? '' : `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>未检测到本机微信正在运行</strong><br>请在这台电脑上打开并登录微信。</div>
        </div>`}

      <div class="checklist">
        ${checkItem('ckLogin', '这台电脑上的微信已经登录', '使用平时玩「音游街」的微信账号。')}
        ${checkItem('ckVpn', 'VPN / 代理功能已停止', '这类功能可能覆盖系统代理。')}
        ${checkItem('ckMini', '微信里能打开「音游街」小程序', '确认能进入「音乐魔方」。')}
      </div>

      <div class="actions">
        <button class="btn primary" id="wxNext" data-action="wechat-ready" disabled>已准备好，继续</button>
        <span class="muted">请逐项确认准备情况</span>
      </div>

      <details class="fold">
        <summary>为什么要停 VPN？</summary>
        <div class="body">
          VPN 或其他代理软件可能覆盖程序临时设置的系统代理，导致程序停在「等待小程序请求」。
        </div>
      </details>
    </div>`;
  }

  function checkItem(id, title, hint) {
    return `<label class="check">
      <input type="checkbox" id="${id}">
      <span class="box">✓</span>
      <div><strong>${esc(title)}</strong><span class="hint">${esc(hint)}</span></div>
    </label>`;
  }

  function reopenView(s) {
    return `
    <div class="panel">
      <div class="eyebrow">第 4 步 · 重开小程序</div>
      <h1>把小程序完全关掉<br>再重新打开</h1>
      <p class="lead">如果小程序复用了缓存，可能不会发出新的登录请求。请按下面的顺序先关闭小程序，再开始等待。</p>

      <div class="guide">
        ${guideItem(1, '在微信里打开「音游街」小程序', '先进入一次，确认小程序正常显示。')}
        ${guideItem(2, '完全关闭小程序', '点右上角「···」→「关闭」，或从微信的最近使用里把它划掉。')}
        ${guideItem(3, '重新进入「音游街 → 音乐魔方」', '重新打开小程序，进到音乐魔方页面。')}
        ${guideItem(4, '点开任意一首曲目的详情', '返回本窗口查看等待状态。')}
      </div>

      <div class="notice info">
        <span class="ico">i</span>
        <div><strong>点「开始等待」后，再去微信里做第 3、4 步</strong><br>
        此时程序开始等待请求，还未读取记录。等待时间以进度页显示为准。</div>
      </div>

      <div class="actions">
        <button class="btn primary" data-action="start" ${s.busy ? 'disabled' : ''}>开始等待</button>
        <span class="muted">请保持此窗口打开，方便查看进度。</span>
      </div>

      <details class="fold">
        <summary>为什么要重开小程序？</summary>
        <div class="body">
          小程序可能复用之前的登录态；重开不保证一定会发出新的登录请求。开始读取记录后，先不要继续操作小程序。
        </div>
      </details>
    </div>`;
  }

  function guideItem(n, title, text) {
    return `<div class="guide-item"><div class="guide-num">${n}</div><div class="guide-body"><strong>${esc(title)}</strong><span>${esc(text)}</span></div></div>`;
  }

  function captureView(s) {
    const token = s.run.tokenCaptured;
    const foreign = !!(s.env.proxy && s.env.proxy.foreign);
    const title = captureTitle(s);
    return `
    <div class="panel">
      <div class="capture-head">
        <div class="radar ${s.busy ? '' : 'idle'}"><span class="radar-core" data-live="radar">${token ? '✓' : '···'}</span></div>
        <div class="grow">
          <div class="eyebrow">第 5 步 · 获取记录与生成报告</div>
          <div class="capture-title" data-live="title">${esc(title)}</div>
          <div class="capture-sub" data-live="sub">${esc(captureSubstage(s))}</div>
          <div class="capture-meta">
            <span>登录态 <b data-live="token">${token ? '已获取' : '尚未获取'}</b></span>
            <span data-live="playerWrap" ${s.run.playerName ? '' : 'hidden'}>玩家 <b data-live="playerName">${esc(s.run.playerName || '')}</b></span>
            <span data-live="attemptWrap" ${s.run.attempts > 1 ? '' : 'hidden'}>第 <b data-live="attempts">${s.run.attempts || 1}</b> 轮</span>
            <span>已读取记录 <b data-live="records">${num(s.run.records)}</b> 条</span>
            <span>详情 <b data-live="details">${num(s.run.details)} / ${num(s.run.detailTotal)}</b></span>
            <span>用时 <b data-live="elapsed">0:00</b></span>
            <span data-live="etaWrap" ${s.run.eta > 0 ? '' : 'hidden'}>预计剩余 <b data-live="eta">${duration(s.run.eta)}</b></span>
            <span data-live="countdownWrap" ${s.run.deadline ? '' : 'hidden'}>本轮等待剩余 <b class="countdown" data-live="countdown">--:--</b></span>
          </div>
        </div>
      </div>

      <div class="progress-wrap">
        <div class="progress-head">
          <span class="sub" data-live="stageLabel">${esc(captureSubstage(s))}</span>
          <span class="pct" data-live="pct">${s.progress}%</span>
        </div>
        <div class="bar ${s.busy ? 'live' : ''}"><i data-live="bar" style="width:${s.progress}%"></i></div>
      </div>

      <div class="pipeline" data-live="pipeline">
        ${pipeStep('wait', '等待请求', s)}
        ${pipeStep('crawl', '读取记录', s)}
        ${pipeStep('details', '读取详情', s)}
        ${pipeStep('render', '生成 HTML', s)}
      </div>

      ${foreign ? `
        <div class="notice danger" style="margin-top:20px"><span class="ico">!</span>
        <div><strong>检测到第三方代理设置</strong><br>
        ${esc(s.env.proxy.foreignText || 'VPN / 其他代理')} 可能影响等待小程序请求，不影响从已有快照生成报告。</div></div>` : `
        <div class="notice info" style="margin-top:20px"><span class="ico">i</span>
        <div><strong>按上方状态查看进度</strong><br>
        等待小程序请求时，请完成上一步的微信操作。读取记录和生成报告时，请在此查看进度。</div></div>`}

      ${!s.busy && s.progress <= 2 ? `
        <div class="notice danger" style="margin-top:12px"><span class="ico">!</span>
        <div><strong>尚未进入等待</strong><br>若状态没有更新，可重新检查环境，或查看日志。</div></div>
        <div class="actions" style="margin-top:10px">
          <button class="btn" data-action="retry">重新检查环境</button>
        </div>` : ''}

      <div class="activity" data-live="activity">${activityHtml(s)}</div>

      <div class="actions">
        ${s.busy ? '<button class="btn danger" data-action="cancel">取消本次操作</button>' : ''}
        <button class="btn ghost" data-open-logs>查看完整日志</button>
        <span class="muted">${s.run.months ? `月份 ${s.run.months}/${s.run.monthTotal}` : ''}</span>
      </div>
    </div>`;
  }

  function captureTitle(s) {
    if (s.phase === 'rendering') return s.progress >= 92 ? '正在归档报告和数据' : '从本机快照生成离线报告';
    if ((s.substage && s.substage.indexOf('重新') >= 0) || s.run.deadline) return '正在等待小程序请求';
    if (s.run.tokenCaptured) return '正在获取游玩记录';
    if (s.progress <= 2) return s.busy ? '正在准备等待小程序请求' : '尚未开始等待';
    return '正在等待小程序请求';
  }

  function captureSubstage(s) {
    if (s.substage === '已截到登录态，微信可以退出了') return '已获取登录态，准备读取记录';
    return s.substage || '准备中';
  }

  function pipeStep(key, label, s) {
    const p = s.progress || 0;
    let active = false;
    let done = false;
    if (key === 'wait') {
      done = !!s.run.tokenCaptured || p >= 10;
      active = !done;
    } else if (key === 'crawl') {
      done = p >= 32;
      active = p >= 8 && p < 32;
    } else if (key === 'details') {
      done = p >= 66;
      active = p >= 32 && p < 66;
    } else {
      done = p >= 100;
      active = p >= 66 && p < 100;
    }
    return `<div class="pipe-step ${done ? 'done' : active ? 'active' : ''}"><span class="pdot"></span>${esc(label)}</div>`;
  }

  function activityHtml(s) {
    const lines = (s.logs || []).filter((l) => l.level !== 'err').slice(-3);
    if (!lines.length) return '<div class="line"><span class="x">等待第一条日志…</span></div>';
    return lines.map((l) => `<div class="line"><span class="t">${esc(l.at)}</span><span class="x">${esc(l.text)}</span></div>`).join('');
  }

  function doneView(s) {
    const out = s.output;
    const stats = (out && out.stats) || s.env.data || {};
    const files = (out && out.files) || [];
    return `
    <div class="panel">
      <div class="done-hero">
        <div>
          <div class="eyebrow">完成 · 离线报告</div>
          <h1>报告已生成</h1>
          <p class="lead">${out && out.dir ? '报告已归档到下方所示目录。' : '本页没有可显示的归档路径。'}
          双击保存的 <code>report.html</code>，无需启动本程序即可离线查看。</p>
          <div class="summary-line">
            ${stats.playerName ? `<span>玩家 <b>${esc(stats.playerName)}</b></span>` : ''}
            ${stats.records ? `<span>记录 <b>${num(stats.records)}</b></span>` : ''}
            ${stats.ePlays ? `<span>E 成绩另计 <b>${num(stats.ePlays)}</b> 局</span>` : ''}
            ${stats.charts ? `<span>谱面 <b>${num(stats.charts)}</b></span>` : ''}
            ${stats.days ? `<span>游玩日 <b>${num(stats.days)}</b></span>` : ''}
            ${stats.first && stats.last ? `<span>区间 <b>${esc(stats.first)} ~ ${esc(stats.last)}</b></span>` : ''}
          </div>
        </div>
        <div class="done-badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div>
      </div>

      ${out ? `
        <div class="path-box">
          <code title="${esc(out.dir)}">${esc(out.dir)}</code>
          <button class="icon-btn" data-copy="${esc(out.dir)}">复制路径</button>
          <button class="icon-btn" data-action="open-folder">打开文件夹</button>
        </div>
        <p class="muted">可在启动时用 <code>--output-dir</code> 指定归档根目录。</p>` : ''}

      <div class="files">
        ${files.map(fileCard).join('')}
      </div>

      <div class="actions">
        <button class="btn primary" data-action="open-report">打开透视报告</button>
        <button class="btn" data-action="open-folder">打开归档文件夹</button>
        <a class="btn ghost" href="/asset/report.html" target="_blank" rel="noreferrer">通过本地服务预览</a>
        <span class="spacer"></span>
        <button class="btn ghost" data-action="again">准备再次获取</button>
      </div>

      <div class="notice info" style="margin-top:22px">
        <span class="ico">i</span>
        <div><strong>系统设置与本地文件分开管理</strong><br>
        程序会尝试还原临时修改的系统代理；如需撤销根证书信任，请使用下方的操作。</div>
      </div>

      <details class="fold">
        <summary>不再使用？撤销根证书信任</summary>
        <div class="body">
          此操作尝试从系统信任区移除本工具的根证书，不会删除本地证书文件、游玩记录或报告。仅删除证书文件不会撤销系统信任。
          <div class="actions" style="margin-top:12px">
            <button class="btn sm danger" data-action="uninstall-cert">撤销根证书信任</button>
          </div>
        </div>
      </details>
    </div>`;
  }

  function fileCard(f) {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    const badge = f.kind === 'csv' ? 'CSV' : ext === 'html' ? 'HTML' : ext === 'json' ? 'JSON' : ext.toUpperCase();
    let attrs = '';
    if (f.kind === 'html') attrs = 'href="/asset/report.html" target="_blank" rel="noreferrer"';
    else attrs = 'href="#" data-action="open-folder"';
    const meta = f.count ? `${f.count} 个文件` : fmtSize(f.size);
    return `<a class="file" ${attrs}>
      <span class="ext ${esc(f.kind || ext)}">${esc(badge)}</span>
      <span class="meta"><strong>${esc(f.label || f.name)}</strong><span>${esc(meta)}</span></span>
      <span class="arrow">→</span>
    </a>`;
  }

  function errorView(s) {
    const e = s.error || { message: '出了点问题', hint: '' };
    const label = RETRY_LABEL[e.retry] || '重试';
    return `
    <div class="error-card">
      <div class="error-top">
        <div class="error-ico">!</div>
        <div style="min-width:0;flex:1">
          <div class="eyebrow">操作中断</div>
          <h2>当前步骤未完成</h2>
          <div class="error-msg">${esc(e.message)}</div>
          ${e.hint ? `<div class="error-hint">${esc(e.hint)}</div>` : ''}
        </div>
      </div>
      <div class="actions">
        <button class="btn primary" data-action="retry">${esc(label)}</button>
        <button class="btn" data-action="restore">还原系统代理</button>
        <button class="btn ghost" data-open-logs>查看日志</button>
        <button class="btn ghost" data-action="check">重新检查环境</button>
      </div>
    </div>
    <div class="panel" style="margin-top:16px">
      ${e.retry === 'render' ? `
      <h3>从现有记录快照重试</h3>
      <p>此操作只尝试用本机快照生成并归档报告，不会重新等待小程序或联网读取游玩记录。若生成后未能归档，请查看日志并确认输出目录可写。</p>` : `
      <h3>检查准备情况</h3>
      <ul class="mini-list">
        <li>确认本机微信已登录，且能进入「音游街 → 音乐魔方」。</li>
        <li>确认根证书信任状态，以及是否有 VPN 或其他代理覆盖系统设置。</li>
        <li>如果等待超时，回看「重开小程序」步骤和运行日志。</li>
      </ul>`}
      <p>「还原系统代理」只尝试恢复运行前的代理设置，不会撤销证书信任或删除文件。</p>
    </div>`;
  }

  // ---------- 实时更新 ----------

  function renderSteps() {
    const active = activeIndex(state);
    $('#steps').innerHTML = STEPS.map((step, i) => {
      const done = i < active;
      const on = i === active;
      return `<li class="step ${done ? 'done' : ''} ${on ? 'active' : ''}">
        <div class="step-dot">${done ? checkSvg() : i + 1}</div>
        <div class="step-body"><div class="step-title">${esc(step.title)}</div><div class="step-desc">${esc(step.desc)}</div></div>
      </li>`;
    }).join('');
  }

  function activeIndex(s) {
    if (!s) return 0;
    if (s.stage === 'error') {
      const retry = s.error && s.error.retry;
      if (retry === 'cert') return 1;
      if (retry === 'check') return 0;
      return 4;
    }
    return STAGE_INDEX[s.stage] ?? 0;
  }

  function checkSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  }

  function renderTop() {
    const idx = activeIndex(state);
    $('#crumb').textContent = STEPS[idx] ? STEPS[idx].title : '';
    const chip = $('#platformChip');
    if (state.env && state.env.platformText) {
      chip.hidden = false;
      chip.textContent = state.env.platformText;
    } else {
      chip.hidden = true;
    }
    $('#versionText').textContent = 'v' + (state.version || '');
    updateEnvDot();
  }

  function updateEnvDot() {
    const dot = $('#envDot');
    const text = $('#envText');
    dot.className = 'dot';
    if (!connected) {
      dot.classList.add('bad');
      text.textContent = '本地服务已断开';
      return;
    }
    if (!state) return;
    if (state.error) {
      dot.classList.add('bad');
      text.textContent = '需要处理';
      return;
    }
    if (state.busy) {
      dot.classList.add('live');
      text.textContent = state.phase === 'checking' ? '正在检查环境' : state.phase === 'installing' ? '正在处理证书' : state.phase === 'restoring' ? '正在还原代理' : '正在处理';
      return;
    }
    if (state.env && state.env.checked) {
      if (state.env.cert && state.env.cert.installed) {
        dot.classList.add('ok');
        text.textContent = '已检测到证书信任';
      } else {
        dot.classList.add('warn');
        text.textContent = '未检测到证书信任';
      }
      return;
    }
    text.textContent = '等待环境检查';
  }

  function updateLive() {
    if (!state) return;
    const s = state;

    $$('[data-live="sub"]').forEach((el) => { el.textContent = captureSubstage(s); });
    $$('[data-live="pct"]').forEach((el) => { el.textContent = Math.round(s.progress || 0) + '%'; });
    $$('[data-live="bar"]').forEach((el) => { el.style.width = Math.max(0, Math.min(100, s.progress || 0)) + '%'; });
    $$('[data-live="stageLabel"]').forEach((el) => { el.textContent = captureSubstage(s); });
    $$('[data-live="records"]').forEach((el) => { el.textContent = num(s.run.records); });
    $$('[data-live="details"]').forEach((el) => { el.textContent = `${num(s.run.details)} / ${num(s.run.detailTotal)}`; });
    $$('[data-live="token"]').forEach((el) => { el.textContent = s.run.tokenCaptured ? '已获取' : '尚未获取'; });
    $$('[data-live="elapsed"]').forEach((el) => { el.textContent = duration(s.run.elapsed); });
    $$('[data-live="countdownWrap"]').forEach((el) => { el.hidden = !s.run.deadline; });
    $$('[data-live="playerWrap"]').forEach((el) => { el.hidden = !s.run.playerName; });
    $$('[data-live="playerName"]').forEach((el) => { el.textContent = s.run.playerName || ''; });
    $$('[data-live="attemptWrap"]').forEach((el) => { el.hidden = !(s.run.attempts > 1); });
    $$('[data-live="attempts"]').forEach((el) => { el.textContent = String(s.run.attempts || 1); });
    $$('[data-live="title"]').forEach((el) => { el.textContent = captureTitle(s); });
    $$('[data-live="radar"]').forEach((el) => { el.textContent = s.run.tokenCaptured ? '✓' : '···'; });
    $$('[data-live="etaWrap"]').forEach((el) => { el.hidden = !(s.run.eta > 0); });
    $$('[data-live="eta"]').forEach((el) => { el.textContent = duration(s.run.eta); });

    const pipe = $('[data-live="pipeline"]');
    if (pipe) {
      const parts = [
        ['wait', '等待请求'], ['crawl', '读取记录'], ['details', '读取详情'], ['render', '生成 HTML'],
      ];
      const p = s.progress || 0;
      const stateOf = (key) => {
        if (key === 'wait') return s.run.tokenCaptured || p >= 10 ? 'done' : 'active';
        if (key === 'crawl') return p >= 32 ? 'done' : p >= 8 ? 'active' : '';
        if (key === 'details') return p >= 66 ? 'done' : p >= 32 ? 'active' : '';
        return p >= 100 ? 'done' : p >= 66 ? 'active' : '';
      };
      pipe.innerHTML = parts.map(([key, label]) => {
        const st = stateOf(key);
        return `<div class="pipe-step ${st}"><span class="pdot"></span>${label}</div>`;
      }).join('');
    }

    const act = $('[data-live="activity"]');
    if (act) act.innerHTML = activityHtml(s);

    const badge = $('#logCount');
    if (badge) badge.textContent = String((s.logs || []).length);
    updateEnvDot();
  }

  function tick() {
    if (!state) return;
    const deadline = state.run && state.run.deadline;
    if (!deadline) return;
    const left = Math.round((deadline - Date.now()) / 1000);
    $$('[data-live="countdown"]').forEach((el) => {
      el.textContent = left > 0 ? clock(left) : '超时';
    });
    $$('[data-live="elapsed"]').forEach((el) => {
      if (state.run.startedAt) {
        el.textContent = duration(Math.max(0, Math.round((Date.now() - state.run.startedAt) / 1000)));
      }
    });
  }

  // ---------- 日志 ----------

  function renderLogs() {
    if (!state) return;
    const logs = state.logs || [];
    const atBottom = logBody.scrollTop + logBody.clientHeight >= logBody.scrollHeight - 24;
    if (!logPanel.hidden) {
      logBody.innerHTML = logs.map((l) => `<div class="log-line ${esc(l.level)}"><span class="lt">${esc(l.at)}</span><span class="lx">${esc(l.text)}</span></div>`).join('');
    }
    logPanel.classList.toggle('empty', logs.length === 0);
    if (atBottom) logBody.scrollTop = logBody.scrollHeight;
  }

  function toggleLogs(force) {
    const show = typeof force === 'boolean' ? force : logPanel.hidden;
    logPanel.hidden = !show;
    $('#logToggle').setAttribute('aria-expanded', String(show));
    if (show) {
      renderLogs();
      logBody.scrollTop = logBody.scrollHeight;
    }
  }

  function copyLogs() {
    const text = (state && state.logs || []).map((l) => `${l.at} [${l.level}] ${l.text}`).join('\n');
    copyText(text);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('已复制'); } catch { toast('复制失败', true); }
      ta.remove();
    }
  }

  function toast(message, isError) {
    toastEl.textContent = message;
    toastEl.classList.toggle('err', !!isError);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3600);
  }

  // ---------- 格式化 ----------

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function num(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  function duration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function clock(sec) {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (!n) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  // 给后端一个“界面已打开”的信号，同时保持和状态轮询一致。
  window.addEventListener('beforeunload', () => {
    try { navigator.sendBeacon('/api/action', new Blob([JSON.stringify({ action: 'refresh' })], { type: 'application/json' })); } catch {}
  });
})();
