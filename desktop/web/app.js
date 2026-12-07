(() => {
  'use strict';

  const STEPS = [
    { title: '准备', desc: '检查本机环境' },
    { title: '信任证书', desc: '一次性设置' },
    { title: '登录微信', desc: '打开小程序' },
    { title: '重开小程序', desc: '让登录请求发出来' },
    { title: '抓取与生成', desc: '约 1–3 分钟' },
    { title: '完成', desc: '查看产物' },
  ];

  const STAGE_INDEX = { welcome: 0, cert: 1, wechat: 2, reopen: 3, capture: 4, done: 5, error: 0 };
  const RETRY_LABEL = { cert: '重试安装', capture: '重新抓取', render: '重新生成', check: '重新检查' };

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
      <div class="eyebrow">JUBILITY DATA · 只在本机处理</div>
      <h1>把「音游街」的游玩记录<br>变成一张能看的成绩单</h1>
      <p class="lead">程序会临时接管系统代理，截取一次小程序登录态，然后直接向服务器要你自己的记录：
      横版看板、手机长图、可交互透视网页和 CSV，全部落在本机。</p>

      ${checking ? `
        <div class="notice info" role="status">
          <span class="ico"><span class="spinner" style="width:11px;height:11px;border-width:2px"></span></span>
          <div><strong>正在检查本机环境</strong><br>查看证书、系统代理、微信和出图浏览器…</div>
        </div>` : ''}

      ${failed ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>${esc(s.error.message)}</strong><br>${esc(s.error.hint || '')}</div>
        </div>` : ''}

      ${!checking && !failed ? `
        <div class="grid three" style="margin-top:22px">
          ${featureCard('看板 + 长图', '一张横版全景、一张手机竖版长图，自动带 best60 曲线与逐日明细。')}
          ${featureCard('可交互透视板', '单个离线 HTML：交叉表、best60 逐槽、目标规划、谱面库。')}
          ${featureCard('Excel 能开的表', 'pivot/ 下有明细、谱面库、best60 和常用交叉表。')}
        </div>` : ''}

      <div class="notice">
        <span class="ico">!</span>
        <div><strong>抓取前请先停掉 VPN / 代理软件</strong><br>
        Shadowrocket、Clash、Tailscale 这类工具会盖掉系统代理，表现为「一条连接都收不到」。</div>
      </div>

      <div class="actions">
        <button class="btn primary" data-action="check" ${s.busy ? 'disabled' : ''}>
          ${s.busy ? '<span class="spinner"></span> 正在检查' : (failed ? '重新检查环境' : '开始检查环境')}
        </button>
        <span class="muted">${s.env.checked && s.env.cert && s.env.cert.installed ? '证书已就绪' : '第一次用需要装一次根证书'}</span>
      </div>

      <details class="fold">
        <summary>这个程序对你的电脑做了什么？</summary>
        <div class="body">
          只在抓取的那两三分钟里，把系统代理临时指向本机的一个小程序；抓到登录态后立刻还原。
          根证书只用于伪造 <code>wamusic.wahlap.net</code> 这一条链，装在你自己的用户信任区，随时可以在完成页撤销。
          抓到的记录只写在本机的产物目录，不会上传到任何地方。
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
      <div class="eyebrow">STEP 02 · 一次性设置</div>
      <h1>先让这台电脑<br>信任抓取证书</h1>
      <p class="lead">微信只会把请求交给它信任的服务器。程序在本机生成一张只用于 <code>wahlap.net</code> 的根证书，
      装上之后才能读到小程序的登录态。私钥留在这台电脑上，不会外传。</p>

      <div class="status-grid">
        <div class="status-row"><span class="label">证书文件</span><span class="value ${present ? 'ok' : 'warn'}">${present ? '已生成' : '尚未生成'}</span></div>
        <div class="status-row"><span class="label">系统信任</span><span class="value ${installed ? 'ok' : 'warn'}">${installed ? '已信任' : '未信任'}</span></div>
      </div>
      ${s.env.cert && s.env.cert.desc ? `<div class="cert-finger">${esc(s.env.cert.desc)}</div>` : ''}

      ${installed ? `
        <div class="notice ok"><span class="ico">✓</span><div><strong>证书已经装好</strong><br>不需要重复安装，可以直接继续。</div></div>
        <div class="actions">
          <button class="btn primary" data-action="wechat-ready" ${s.busy ? 'disabled' : ''}>继续</button>
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>重新检查</button>
        </div>` : `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>点击安装后，系统可能弹一个授权窗口</strong><br>
          macOS 选「始终信任」并输入登录密码；Windows 在弹出的安全警告里点「是」。
          程序本身不会要求管理员权限，装的是当前用户的信任区。</div>
        </div>
        <div class="actions">
          <button class="btn primary" data-action="install-cert" ${s.busy ? 'disabled' : ''}>
            ${s.busy ? '<span class="spinner"></span> 正在安装…' : '安装根证书'}
          </button>
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>我已装过，重新检查</button>
          ${s.busy ? '<button class="btn ghost" data-action="cancel">取消</button>' : ''}
        </div>`}

      <details class="fold">
        <summary>为什么需要证书？装不上怎么办</summary>
        <div class="body">
          这是本工具自己生成的 MITM CA（名字是 <code>YYJ Extractor Root CA</code>），只用于接管
          <code>wamusic.wahlap.net</code> 的 TLS 握手。抓取结束后它不会自己删掉，方便下次使用；
          不想留可以在完成页点「撤销根证书」。
          <br><br>如果系统没有弹窗、或点了也没反应，可以先点「重新检查」；仍然不行时，把下面的命令复制到终端手动执行：
          ${s.env.cert && s.env.cert.manual ? `
          <div class="copy-cmd"><code>${esc(s.env.cert.manual)}</code>
          <button class="icon-btn" data-copy="${esc(s.env.cert.manual)}">复制</button></div>` : `
          <p class="muted">先把证书生成出来（点一次「安装根证书」），这里会给出对应的手动命令。</p>`}
        </div>
      </details>
    </div>`;
  }

  function wechatView(s) {
    const wx = s.env.wechat;
    const foreign = !!(s.env.proxy && s.env.proxy.foreign);
    return `
    <div class="panel">
      <div class="eyebrow">STEP 03 · 登录微信</div>
      <h1>打开微信<br>确认能进小程序</h1>
      <p class="lead">接下来需要你在微信里操作一下。程序不会读取你的聊天记录，也不会登录你的账号——
      它只等小程序自己发出的那一次登录请求。</p>

      <div class="status-grid">
        <div class="status-row"><span class="label">微信进程</span><span class="value ${wx ? 'ok' : 'warn'}">${wx ? '检测到在运行' : '没检测到，请先打开微信'}</span></div>
        <div class="status-row"><span class="label">根证书</span><span class="value ${s.env.cert && s.env.cert.installed ? 'ok' : 'warn'}">${s.env.cert && s.env.cert.installed ? '已信任' : '未信任'}</span></div>
        <div class="status-row"><span class="label">系统代理</span><span class="value">${esc((s.env.proxy && s.env.proxy.text) || '未接管')}</span></div>
        <div class="status-row"><span class="label">出图引擎</span><span class="value">${esc(s.env.browser || (s.env.quickLook ? '系统 Quick Look' : '未找到浏览器'))}</span></div>
        <div class="status-row wide"><span class="label">VPN / 代理覆盖</span><span class="value ${foreign ? 'warn' : 'ok'}">${foreign ? esc(s.env.proxy.foreignText || '检测到第三方代理') : '没有'}</span></div>
      </div>

      ${foreign ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>检测到 VPN / 代理软件正在接管系统代理</strong><br>
          当前生效的是 ${esc(s.env.proxy.foreignText || '第三方代理')}。程序设置的代理会被它覆盖，抓不到任何请求。
          请先点一下 Shadowrocket / Tailscale / Clash 的「停止」，然后重新检查。</div>
        </div>
        <div class="actions" style="margin-top:12px">
          <button class="btn" data-action="check" ${s.busy ? 'disabled' : ''}>我已停止，重新检查</button>
        </div>` : ''}

      ${s.env.proxy && s.env.proxy.stale ? `
        <div class="notice danger">
          <span class="ico">!</span>
          <div><strong>上次的代理没有还原干净</strong><br>
          系统里还留着上一轮的代理快照，先点「还原系统代理」再继续。</div>
        </div>
        <div class="actions" style="margin-top:12px">
          <button class="btn" data-action="restore" ${s.busy ? 'disabled' : ''}>还原系统代理</button>
        </div>` : ''}

      ${s.env.ports && (s.env.ports.mitmBusy || s.env.ports.pacBusy) ? `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>本机端口被占用</strong><br>
          ${s.env.ports.mitmBusy ? '8899 ' : ''}${s.env.ports.pacBusy ? '45931 ' : ''}已经被别的进程占用，可能上一轮抓取还没退出。先还原代理，必要时退出程序重开。</div>
        </div>` : ''}

      ${wx ? '' : `
        <div class="notice">
          <span class="ico">!</span>
          <div><strong>先打开并登录微信</strong><br>手机或电脑登录都行，只要是平时玩「音游街」的那个微信号。</div>
        </div>`}

      <div class="checklist">
        ${checkItem('ckLogin', '微信已经登录', '手机上登录也可以，程序只关心这台电脑上的小程序流量')}
        ${checkItem('ckVpn', 'VPN / 代理软件已经停止', 'Shadowrocket、Clash、Tailscale、Surge 等都会盖掉系统代理')}
        ${checkItem('ckMini', '微信里能打开「音游街」小程序', '先试一下能不能进「音乐魔方」，确认小程序本身正常')}
      </div>

      <div class="actions">
        <button class="btn primary" id="wxNext" data-action="wechat-ready" disabled>已准备好，继续</button>
        <span class="muted">三样都勾上才能继续</span>
      </div>

      <details class="fold">
        <summary>为什么要停 VPN？</summary>
        <div class="body">
          VPN 类工具（Network Extension）会在系统层下发自己的代理设置，程序用 <code>networksetup</code> 改的代理会被它覆盖。
          症状是界面一直停在「等待登录」，但一条连接都收不到。点一下「停止」就够了，不一定要退出 App。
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
      <div class="eyebrow">STEP 04 · 关键一步</div>
      <h1>把小程序完全关掉<br>再重新打开</h1>
      <p class="lead">小程序会把登录态缓存在本地。如果它已经有 token，就不会再发登录请求，程序也就截不到。
      <strong>先关掉再重开</strong>，强制它重新走一遍登录。</p>

      <div class="guide">
        ${guideItem(1, '在微信里打开「音游街」小程序', '先进入一次，确认小程序正常显示。')}
        ${guideItem(2, '完全关闭小程序', '点右上角「···」→「关闭」，或从微信的最近使用里把它划掉。')}
        ${guideItem(3, '重新进入「音游街 → 音乐魔方」', '重新打开小程序，进到音乐魔方页面。')}
        ${guideItem(4, '点开任意一首曲目的详情', '这一下会触发登录请求——程序就在等它。')}
      </div>

      <div class="notice info">
        <span class="ico">i</span>
        <div><strong>点下面的按钮后，再去微信里做第 3、4 步</strong><br>
        程序会接管系统代理，每轮等 4 分钟；没等到会自动再试，最多 5 轮。看到「已截到登录态」就可以退出小程序了。</div>
      </div>

      <div class="actions">
        <button class="btn primary" data-action="start" ${s.busy ? 'disabled' : ''}>开始等待抓取</button>
        <span class="muted">抓取期间别关这个窗口</span>
      </div>

      <details class="fold">
        <summary>为什么一定要重开？</summary>
        <div class="body">
          小程序的 token 会自己刷新，旧 token 会被新 token 踢掉。如果它复用了缓存，抓包只能看到普通请求、
          看不到登录应答。重开一次是最稳的办法；抓取开始后也不要去动小程序，避免 token 被刷新。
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
          <div class="eyebrow">STEP 05 · 正在工作</div>
          <div class="capture-title" data-live="title">${esc(title)}</div>
          <div class="capture-sub" data-live="sub">${esc(s.substage || '正在启动本地代理')}</div>
          <div class="capture-meta">
            <span>登录态 <b data-live="token">${token ? '已截到' : '等待中'}</b></span>
            <span data-live="playerWrap" ${s.run.playerName ? '' : 'hidden'}>玩家 <b data-live="playerName">${esc(s.run.playerName || '')}</b></span>
            <span data-live="attemptWrap" ${s.run.attempts > 1 ? '' : 'hidden'}>第 <b data-live="attempts">${s.run.attempts || 1}</b> 轮</span>
            <span>记录 <b data-live="records">${num(s.run.records)}</b> 条</span>
            <span>详情 <b data-live="details">${num(s.run.details)} / ${num(s.run.detailTotal)}</b></span>
            <span>用时 <b data-live="elapsed">0:00</b></span>
            <span data-live="etaWrap" ${s.run.eta > 0 ? '' : 'hidden'}>预计剩余 <b data-live="eta">${duration(s.run.eta)}</b></span>
            <span data-live="countdownWrap" ${s.run.deadline ? '' : 'hidden'}>剩余 <b class="countdown" data-live="countdown">--:--</b></span>
          </div>
        </div>
      </div>

      <div class="progress-wrap">
        <div class="progress-head">
          <span class="sub" data-live="stageLabel">${esc(s.substage || '准备中')}</span>
          <span class="pct" data-live="pct">${s.progress}%</span>
        </div>
        <div class="bar ${s.busy ? 'live' : ''}"><i data-live="bar" style="width:${s.progress}%"></i></div>
      </div>

      <div class="pipeline" data-live="pipeline">
        ${pipeStep('wait', '等待登录', s)}
        ${pipeStep('crawl', '抓取记录', s)}
        ${pipeStep('details', '补全详情', s)}
        ${pipeStep('render', '生成产物', s)}
      </div>

      ${foreign ? `
        <div class="notice danger" style="margin-top:20px"><span class="ico">!</span>
        <div><strong>系统代理没有真正生效</strong><br>
        现在被 ${esc(s.env.proxy.foreignText || 'VPN / 其他代理')} 接管，程序收不到小程序的请求。
        先停止 Shadowrocket / Tailscale / Clash，再点「取消抓取」重来。</div></div>` : token ? `
        <div class="notice ok" style="margin-top:20px"><span class="ico">✓</span>
        <div><strong>已截到登录态，微信那边可以退出去了</strong><br>
        剩下的抓取和出图全自动，不要关闭这个窗口。token 十几分钟就会换，抓取期间别去动小程序。</div></div>` : `
        <div class="notice info" style="margin-top:20px"><span class="ico">i</span>
        <div><strong>现在去微信里操作</strong><br>
        打开「音游街 → 音乐魔方」，点开任意一首曲目的详情页。程序会在下方实时显示进度。</div></div>`}

      ${!s.busy && s.progress <= 2 ? `
        <div class="notice danger" style="margin-top:12px"><span class="ico">!</span>
        <div><strong>抓取没有真正启动</strong><br>可能是上一个操作还没结束。点右侧重试，或者退出程序重新打开。</div></div>
        <div class="actions" style="margin-top:10px">
          <button class="btn" data-action="retry">重试启动</button>
        </div>` : ''}

      <div class="activity" data-live="activity">${activityHtml(s)}</div>

      <div class="actions">
        ${s.busy ? '<button class="btn danger" data-action="cancel">取消抓取</button>' : ''}
        <button class="btn ghost" data-open-logs>查看完整日志</button>
        <span class="muted">${s.run.months ? `月份 ${s.run.months}/${s.run.monthTotal}` : ''}</span>
      </div>
    </div>`;
  }

  function captureTitle(s) {
    if (s.phase === 'rendering') return '正在生成产物';
    if (s.run.tokenCaptured) return '正在抓取游玩记录';
    if (s.substage && s.substage.indexOf('重新') >= 0) return '还在等登录请求';
    return '正在等待微信的登录请求';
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
    const png = files.some((f) => f.name === 'jubility-curve.png');
    const poster = files.some((f) => f.name === 'mobile-poster.png');
    const stamp = Date.now();
    return `
    <div class="panel">
      <div class="done-hero">
        <div>
          <div class="eyebrow">DONE · 产物已归档</div>
          <h1>都好了</h1>
          <p class="lead">${stats.records ? `这次抓到 ${num(stats.records)} 条记录、${num(stats.charts)} 张谱面` : '产物已经保存'}，
          按时间放进了程序旁边的文件夹。双击 <code>report.html</code> 随时能看。</p>
          <div class="summary-line">
            ${stats.playerName ? `<span>玩家 <b>${esc(stats.playerName)}</b></span>` : ''}
            ${stats.records ? `<span>记录 <b>${num(stats.records)}</b></span>` : ''}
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
          <button class="icon-btn" data-copy="${esc(out.dir)}">复制</button>
          <button class="icon-btn" data-action="open-folder">打开</button>
        </div>` : ''}

      ${(png || poster) ? `
        <div class="previews">
          ${png ? `<a class="preview" href="/asset/jubility-curve.png?v=${stamp}" target="_blank" rel="noreferrer">
            <div class="shot"><img src="/asset/jubility-curve.png?v=${stamp}" alt="横版看板图"></div>
            <div class="cap"><span>横版看板</span><span>点击看大图</span></div></a>` : ''}
          ${poster ? `<a class="preview" href="/asset/mobile-poster.png?v=${stamp}" target="_blank" rel="noreferrer">
            <div class="shot"><img src="/asset/mobile-poster.png?v=${stamp}" alt="手机长图"></div>
            <div class="cap"><span>手机长图</span><span>点击看大图</span></div></a>` : ''}
        </div>` : ''}

      <div class="files">
        ${files.map(fileCard).join('')}
      </div>

      <div class="actions">
        <button class="btn primary" data-action="open-report">打开透视报告</button>
        <button class="btn" data-action="open-folder">打开产物文件夹</button>
        <a class="btn ghost" href="/asset/report.html" target="_blank" rel="noreferrer">在窗口里预览</a>
        <span class="spacer"></span>
        <button class="btn ghost" data-action="again">再抓一次</button>
      </div>

      <div class="notice ok" style="margin-top:22px">
        <span class="ico">✓</span>
        <div><strong>系统代理已经还原</strong><br>
        根证书还留在信任区，方便下次抓取。如果以后不再用，可以在这里撤销。</div>
      </div>

      <details class="fold">
        <summary>不再使用？撤销根证书</summary>
        <div class="body">
          撤销后，这台电脑不再信任本工具的抓取证书；下次使用需要重新安装。抓取记录不受影响。
          <div class="actions" style="margin-top:12px">
            <button class="btn sm danger" data-action="uninstall-cert">撤销根证书</button>
          </div>
        </div>
      </details>
    </div>`;
  }

  function fileCard(f) {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    const badge = f.kind === 'csv' ? 'CSV' : ext === 'html' ? 'HTML' : f.kind === 'image' ? 'PNG' : ext === 'json' ? 'JSON' : ext.toUpperCase();
    let attrs = '';
    if (f.kind === 'html') attrs = 'href="/asset/report.html" target="_blank" rel="noreferrer"';
    else if (f.kind === 'image') attrs = `href="/asset/${encodeURIComponent(f.name)}" target="_blank" rel="noreferrer"`;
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
          <div class="eyebrow">INTERRUPTED</div>
          <h2>这一步没走通</h2>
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
      <h3>按顺序排查</h3>
      <ul class="mini-list">
        <li>微信是登录状态，且能打开「音游街 → 音乐魔方」小程序。</li>
        <li>Shadowrocket / Clash / Tailscale 这类 VPN 已经停止。</li>
        <li>点「开始抓取」后，小程序是<strong>重新打开</strong>的，并且点开了任意曲目详情。</li>
        <li>根证书显示「已信任」；没有的话回到第 2 步重新安装。</li>
        <li>还不行就展开「运行日志」，把最后几行发出来。</li>
      </ul>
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
      text.textContent = '正在工作 · ' + (state.phase === 'checking' ? '检查环境' : state.phase === 'installing' ? '安装证书' : '处理中');
      return;
    }
    if (state.env && state.env.checked) {
      if (state.env.cert && state.env.cert.installed) {
        dot.classList.add('ok');
        text.textContent = '环境就绪';
      } else {
        dot.classList.add('warn');
        text.textContent = '证书未安装';
      }
      return;
    }
    text.textContent = '正在检查环境';
  }

  function updateLive() {
    if (!state) return;
    const s = state;

    $$('[data-live="sub"]').forEach((el) => { el.textContent = s.substage || '准备中'; });
    $$('[data-live="pct"]').forEach((el) => { el.textContent = Math.round(s.progress || 0) + '%'; });
    $$('[data-live="bar"]').forEach((el) => { el.style.width = Math.max(0, Math.min(100, s.progress || 0)) + '%'; });
    $$('[data-live="stageLabel"]').forEach((el) => { el.textContent = s.substage || '准备中'; });
    $$('[data-live="records"]').forEach((el) => { el.textContent = num(s.run.records); });
    $$('[data-live="details"]').forEach((el) => { el.textContent = `${num(s.run.details)} / ${num(s.run.detailTotal)}`; });
    $$('[data-live="token"]').forEach((el) => { el.textContent = s.run.tokenCaptured ? '已截到' : '等待中'; });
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
        ['wait', '等待登录'], ['crawl', '抓取记录'], ['details', '补全详情'], ['render', '生成产物'],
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
