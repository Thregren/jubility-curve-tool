// macOS 系统代理后端（networksetup）
//
// 和 Windows 的差别：Windows 只有一份全局 AutoConfigURL；macOS 的代理是**按网络服务**
// 分别配置的（Wi-Fi / 以太网 / 各种 VPN），而且「自动代理(PAC)」与「网页代理(HTTP)」
// 是两套字段，PAC 有配置时优先。
//
// 所以这里做两件事：
//   1. 按模式接管：pac 模式只动自动代理；http 模式把网页/安全网页代理指到本机 MITM，并关掉 PAC。
//   2. 接管前把每个被改的服务完整快照落盘，还原时逐字段写回（包括「原本是关的」这种状态）。
import { execFileSync } from 'node:child_process';
import { startPacServer, PAC_DEFAULT_PORT } from './pac.mjs';
import { writeBackup, readBackup, removeBackup } from './proxy-backup.mjs';

const NS = '/usr/sbin/networksetup';

const GET = { web: '-getwebproxy', secure: '-getsecurewebproxy', socks: '-getsocksfirewallproxy' };
const SET = { web: '-setwebproxy', secure: '-setsecurewebproxy', socks: '-setsocksfirewallproxy' };
const STATE = { web: '-setwebproxystate', secure: '-setsecurewebproxystate', socks: '-setsocksfirewallproxystate' };

function ns(args) {
  try {
    return execFileSync(NS, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    const err = e && e.stderr ? String(e.stderr).trim() : '';
    const out = e && e.stdout ? String(e.stdout).trim() : '';
    throw new Error('networksetup ' + args.join(' ') + ' 失败：' + (err || out || e.message));
  }
}

function nsSoft(args) {
  try { return ns(args); } catch { return ''; }
}

function parseKV(text) {
  const o = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    o[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return o;
}

function readProxy(kind, service) {
  const k = parseKV(ns([GET[kind], service]));
  return { enabled: k.Enabled === 'Yes', server: k.Server || '', port: Number(k.Port) || 0 };
}

function readAuto(service) {
  const k = parseKV(ns(['-getautoproxyurl', service]));
  const url = !k.URL || k.URL === '(null)' ? '' : k.URL;
  return { enabled: k.Enabled === 'Yes', url };
}

function readBypass(service) {
  const t = ns(['-getproxybypassdomains', service]);
  if (/aren't any|There aren't any/i.test(t)) return [];
  return t.split('\n').map((s) => s.trim()).filter(Boolean);
}

function snapshotService(service) {
  return {
    service,
    web: readProxy('web', service),
    secure: readProxy('secure', service),
    socks: readProxy('socks', service),
    auto: readAuto(service),
    bypass: readBypass(service),
  };
}

function restoreService(s) {
  const apply = (kind, cur) => {
    if (cur.enabled && cur.server) {
      ns([SET[kind], s.service, cur.server, String(cur.port || 0)]);
      ns([STATE[kind], s.service, 'on']);
      return;
    }
    // 原本是关的：顺手把服务器字段也清空，别在「系统设置 → 网络 → 代理」里留个 127.0.0.1:8899
    try { ns([SET[kind], s.service, cur.server || '', String(cur.port || 0)]); } catch {}
    ns([STATE[kind], s.service, 'off']);
  };
  apply('web', s.web);
  apply('secure', s.secure);
  apply('socks', s.socks);
  // networksetup 没法把自动代理 URL 清成「从未设置」，只能写一个空串：
  // 原来没设过就写空白（界面上看着是空的），原来有值就原样写回
  ns(['-setautoproxyurl', s.service, s.auto.url || ' ']);
  ns(['-setautoproxystate', s.service, s.auto.enabled && s.auto.url ? 'on' : 'off']);
  if (s.bypass && s.bypass.length) ns(['-setproxybypassdomains', s.service, ...s.bypass]);
  else ns(['-setproxybypassdomains', s.service, 'Empty']);
}

export function listServices() {
  const t = ns(['-listallnetworkservices']);
  return t.split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^An asterisk/i.test(s))
    .map((s) => (s.startsWith('*') ? { name: s.slice(1).trim(), enabled: false } : { name: s, enabled: true }))
    .filter((s) => s.name);
}

function serviceOrder() {
  const t = nsSoft(['-listnetworkserviceorder']);
  const out = [];
  let cur = null;
  for (const line of t.split('\n')) {
    const m = line.match(/^\(\d+\)\s*(.+?)\s*$/);
    if (m) {
      cur = { name: m[1].replace(/^\*/, '').trim(), device: '' };
      out.push(cur);
      continue;
    }
    const d = line.match(/Device:\s*([^)]*)\)/);
    if (d && cur) cur.device = d[1].trim();
  }
  return out;
}

function defaultInterface() {
  const r = (() => {
    try {
      return execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return ''; }
  })();
  const m = String(r).match(/interface:\s*(\S+)/);
  return m ? m[1] : '';
}

function hasIPv4(device) {
  if (!device) return false;
  try {
    const t = execFileSync('/sbin/ifconfig', [device], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /\n\t?inet\s+\d+\.\d+\.\d+\.\d+/.test(String(t));
  } catch {
    return false;
  }
}

// 当前主用服务：默认路由那块网卡对应的服务；走了 VPN 隧道（utun*）时退回带 IPv4 的物理服务
export function primaryService() {
  const order = serviceOrder();
  const enabled = new Set(listServices().filter((s) => s.enabled).map((s) => s.name));
  const usable = order.filter((s) => enabled.has(s.name));
  const iface = defaultInterface();
  const exact = usable.find((s) => s.device && s.device === iface);
  if (exact) return exact.name;
  const withIp = usable.filter((s) => hasIPv4(s.device));
  const wifi = withIp.find((s) => /wi-?fi|无线|airport/i.test(s.name));
  if (wifi) return wifi.name;
  if (withIp.length) return withIp[0].name;
  return usable.length ? usable[0].name : '';
}

export class DarwinSysProxy {
  constructor(opts = {}) {
    this.platform = 'darwin';
    this.mode = opts.mode === 'http' ? 'http' : 'pac';
    this.mitmPort = opts.mitmPort || 8899;
    this.pacPort = opts.pacPort || PAC_DEFAULT_PORT;
    this.upstream = opts.upstream || null;
    this.wanted = opts.services || [];
    this.allServices = !!opts.allServices;
    this.backupFile = opts.backupFile;
    this.pac = null;
    this.backup = null;
    this.targets = [];
    this.applied = false;
    this.log = opts.log || ((s) => console.log(s));
  }

  resolveServices() {
    const services = listServices();
    const names = services.filter((s) => s.enabled).map((s) => s.name);
    if (!names.length) throw new Error('networksetup 没列出任何启用的网络服务');
    if (this.wanted.length) {
      for (const w of this.wanted) {
        if (!names.includes(w)) throw new Error('网络服务「' + w + '」不存在或已停用（可用：' + names.join('、') + '）');
      }
      return this.wanted.slice();
    }
    if (this.allServices) return names;
    const primary = primaryService();
    if (primary && names.includes(primary)) return [primary];
    const wifi = names.find((n) => /wi-?fi/i.test(n));
    return [wifi || names[0]];
  }

  async capture() {
    if (this.applied) return this.targets;
    this.targets = this.resolveServices();
    const items = this.targets.map(snapshotService);
    this.backup = {
      platform: 'darwin',
      createdAt: new Date().toISOString(),
      pid: process.pid,
      mode: this.mode,
      mitmPort: this.mitmPort,
      items,
    };
    // 先落盘再动系统：被 SIGKILL 掉也能 `--restore` 救回来
    if (this.backupFile) writeBackup(this.backupFile, this.backup);

    if (this.mode === 'pac') {
      this.pac = await startPacServer({ port: this.pacPort, mitmPort: this.mitmPort, upstream: this.upstream });
      for (const svc of this.targets) {
        ns(['-setautoproxyurl', svc, this.pac.url]);
        ns(['-setautoproxystate', svc, 'on']);
      }
      this.log('  系统自动代理(PAC)已临时指到本机：' + this.pac.url);
    } else {
      const probe = await startPacServer({ port: this.pacPort, mitmPort: this.mitmPort, upstream: this.upstream });
      await probe.close();
      for (const svc of this.targets) {
        // 有 PAC 在时手动代理会被忽略，先关掉自动代理
        ns(['-setautoproxystate', svc, 'off']);
        ns(['-setwebproxy', svc, '127.0.0.1', String(this.mitmPort)]);
        ns(['-setsecurewebproxy', svc, '127.0.0.1', String(this.mitmPort)]);
        const extra = new Set(['127.0.0.1', 'localhost', '*.local']);
        for (const b of readBypass(svc)) extra.add(b);
        ns(['-setproxybypassdomains', svc, ...extra]);
      }
      this.log('  系统网页代理已临时指到本机 127.0.0.1:' + this.mitmPort);
    }
    this.applied = true;
    return this.targets;
  }

  release() {
    if (!this.applied && !this.backup) return;
    if (this.pac) {
      try { this.pac.close(); } catch {}
      this.pac = null;
    }
    const backup = this.backup || (this.backupFile ? readBackup(this.backupFile) : null);
    const failed = [];
    if (backup && backup.platform === 'darwin' && Array.isArray(backup.items)) {
      for (const item of backup.items) {
        try { restoreService(item); } catch (e) { failed.push(item.service + '（' + e.message + '）'); }
      }
    }
    this.applied = false;
    this.backup = null;
    if (failed.length) throw new Error('还原系统代理失败，请手动检查「系统设置 → 网络 → 代理」：' + failed.join('；'));
    if (this.backupFile) removeBackup(this.backupFile);
  }

  // 只读体检：不接管，只看现在的系统代理是什么状态
  statusText() {
    let svcs = this.wanted.slice();
    if (!svcs.length) {
      svcs = this.allServices ? listServices().filter((s) => s.enabled).map((s) => s.name) : [primaryService()].filter(Boolean);
    }
    return svcs.map((svc) => {
      try {
        const a = readAuto(svc);
        const w = readProxy('web', svc);
        const sec = readProxy('secure', svc);
        const bits = [];
        if (a.enabled) bits.push('PAC→' + (a.url || '(空)'));
        if (w.enabled) bits.push('HTTP→' + w.server + ':' + w.port);
        if (sec.enabled) bits.push('HTTPS→' + sec.server + ':' + sec.port);
        return svc + '：' + (bits.length ? bits.join('，') : '没开代理（直连）');
      } catch (e) {
        return svc + '：读不出来（' + e.message + '）';
      }
    }).join('；');
  }

  // 给等待 token 时的进度提示用：告诉用户「系统代理开关现在是什么状态」
  diagnose() {
    if (!this.targets.length) return '（未接管）';
    const parts = [];
    for (const svc of this.targets) {
      try {
        if (this.mode === 'pac') {
          const a = readAuto(svc);
          if (!a.enabled) parts.push(svc + '：PAC 被关掉了');
          else if (this.pac && a.url === this.pac.url) parts.push(svc + '：PAC 正常');
          else parts.push(svc + '：PAC 指向 ' + (a.url || '(空)'));
        } else {
          const w = readProxy('web', svc);
          if (w.enabled && w.server === '127.0.0.1' && w.port === this.mitmPort) parts.push(svc + '：网页代理正常');
          else if (!w.enabled) parts.push(svc + '：网页代理被关掉了');
          else parts.push(svc + '：网页代理指向 ' + w.server + ':' + w.port);
        }
      } catch {
        parts.push(svc + '：读不出来');
      }
    }
    return parts.join('；');
  }
}

export function createSysProxy(opts) {
  return new DarwinSysProxy(opts);
}

// `--restore`：把上次没还原完的快照写回系统
export function restoreFromBackup(backupFile) {
  const backup = readBackup(backupFile);
  if (!backup) return { restored: false, reason: '没有待还原的代理快照' };
  if (backup.platform !== 'darwin' || !Array.isArray(backup.items)) {
    removeBackup(backupFile);
    return { restored: false, reason: '快照平台不匹配（' + backup.platform + '），已丢弃' };
  }
  const failed = [];
  for (const item of backup.items) {
    try { restoreService(item); } catch (e) { failed.push(item.service + '（' + e.message + '）'); }
  }
  if (failed.length) return { restored: false, reason: failed.join('；'), items: backup.items.map((i) => i.service) };
  removeBackup(backupFile);
  return { restored: true, items: backup.items.map((i) => i.service) };
}
