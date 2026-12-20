// Windows 系统代理后端（注册表 AutoConfigURL + 本机 PAC）
//
// 逻辑沿用原版 fetch.mjs：接管时把
//   HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\AutoConfigURL
// 指到本机 PAC，还原时写回原值（原来没有就删掉）。macOS 版没改这段行为，
// 只是把它从 fetch.mjs 挪出来，跟 darwin 后端共用同一套接口。
//
// 注册表读写都要校验：reg.exe 失败时以前被静默吞掉，接管没生效也会报「正常」，
// 还原没写回去也会把快照删掉。现在写入后读回核对，失败就保留快照并报错。
import { execFileSync } from 'node:child_process';
import { startPacServer, PAC_DEFAULT_PORT } from './pac.mjs';
import { writeBackup, readBackup, removeBackup } from './proxy-backup.mjs';

// 注意：交给 reg.exe 的键名不能带 PowerShell 那种冒号（HKCU:\Software 会被判 Invalid key name）
// 必须用 String.raw：普通字符串里的 \S \M 会被当成未知转义吃掉反斜杠，键名就废了
export const REG = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;

function runReg(args) {
  try {
    return {
      ok: true,
      out: execFileSync('reg', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim(),
      err: '',
    };
  } catch (e) {
    const stdout = e && e.stdout ? String(e.stdout).trim() : '';
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    return { ok: false, out: stdout, err: stderr || stdout || (e && e.message) || 'reg.exe 执行失败' };
  }
}

function firstLine(s) {
  return String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '未知错误';
}

// 宽松读：只给 statusText/diagnose 展示用，读不到就当空
function readPac() {
  const r = runReg(['query', REG, '/v', 'AutoConfigURL']);
  if (!r.ok) return '';
  const m = r.out.match(/AutoConfigURL\s+REG_\w+\s+(.*)/);
  return m ? m[1].trim() : '';
}

// 严格读：值不存在 → ''；其它失败（注册表不可访问等）→ 抛错
function readPacChecked() {
  const r = runReg(['query', REG, '/v', 'AutoConfigURL']);
  if (r.ok) {
    const m = r.out.match(/AutoConfigURL\s+REG_\w+\s+(.*)/);
    return m ? m[1].trim() : '';
  }
  if (/unable to find|not find|找不到|不存在/i.test(r.out + '\n' + r.err)) return '';
  throw new Error('读取系统代理设置失败：' + firstLine(r.err));
}

function writePac(url) {
  const want = url || '';
  if (want) {
    const r = runReg(['add', REG, '/v', 'AutoConfigURL', '/t', 'REG_SZ', '/d', want, '/f']);
    if (!r.ok) throw new Error('写入系统代理设置失败：' + firstLine(r.err));
  } else if (readPacChecked()) {
    const r = runReg(['delete', REG, '/v', 'AutoConfigURL', '/f']);
    if (!r.ok) throw new Error('清除系统代理设置失败：' + firstLine(r.err));
  }
  const got = readPacChecked();
  if (got !== want) {
    throw new Error('系统代理设置没有生效（期望 ' + (want || '清空') + '，实际 ' + (got || '空') + '）');
  }
}

export class Win32SysProxy {
  constructor(opts = {}) {
    this.platform = 'win32';
    this.mode = 'pac'; // Windows 后端只用 PAC；--proxy http 会被降级成 pac
    this.mitmPort = opts.mitmPort || 8899;
    this.pacPort = opts.pacPort || PAC_DEFAULT_PORT;
    this.upstream = opts.upstream || null;
    this.backupFile = opts.backupFile;
    this.pac = null;
    this.pacUrl = '';
    this.backup = null;
    this.targets = ['系统代理(注册表 AutoConfigURL)'];
    this.applied = false;
    this.log = opts.log || ((s) => console.log(s));
  }

  async capture() {
    if (this.applied) return this.targets;
    const original = readPacChecked();
    this.backup = {
      platform: 'win32',
      createdAt: new Date().toISOString(),
      pid: process.pid,
      mode: this.mode,
      mitmPort: this.mitmPort,
      items: [{ service: 'AutoConfigURL', original }],
    };
    if (this.backupFile) writeBackup(this.backupFile, this.backup);

    try {
      this.pac = await startPacServer({ port: this.pacPort, mitmPort: this.mitmPort, upstream: this.upstream });
      this.pacUrl = this.pac.url;
      writePac(this.pac.url);
    } catch (e) {
      // 接管失败：把 PAC 服务关掉，尽量把注册表恢复原值；没恢复成功就保留快照给 --restore
      try { this.pac && this.pac.close(); } catch {}
      this.pac = null;
      let cleaned = true;
      try { writePac(original); } catch { cleaned = false; }
      if (cleaned) {
        this.backup = null;
        this.applied = false;
        if (this.backupFile) removeBackup(this.backupFile);
      }
      throw e;
    }
    this.applied = true;
    this.log('  系统代理已临时指到本机 PAC（' + this.pac.url + '）');
    return this.targets;
  }

  release() {
    if (!this.applied && !this.backup) return;
    // 失败重试时 this.pac 已经是 null，用上次记下的 pacUrl 判断「原始值是不是本工具写的」
    const pacUrl = this.pac ? this.pac.url : (this.pacUrl || '');
    const backup = this.backup || (this.backupFile ? readBackup(this.backupFile) : null);
    const original = backup && backup.items && backup.items[0] ? backup.items[0].original || '' : '';
    // 原来就有 PAC 就写回原值；原来没有（或原值就是我们自己上一轮写的）就删掉
    let err = null;
    try { writePac(original && original !== pacUrl ? original : ''); } catch (e) { err = e; }
    if (this.pac) { try { this.pac.close(); } catch {} this.pac = null; }
    if (err) {
      // 保留 backup / backupFile，允许退出钩子、下一次启动或 --restore 再试
      throw new Error('还原系统代理失败：' + err.message + '（快照已保留，可点「还原系统代理」或运行 --restore）');
    }
    this.applied = false;
    this.backup = null;
    this.pacUrl = '';
    if (this.backupFile) removeBackup(this.backupFile);
  }

  statusText() {
    const v = readPac();
    return 'AutoConfigURL：' + (v || '未设置（直连）');
  }

  diagnose() {
    const v = readPac();
    if (!this.pac) return '（未接管）';
    if (!v) return '被清空了（系统设置里的「使用脚本」没开着）';
    if (v !== this.pac.url) return '被改成了 ' + v;
    if (this.pac.port) return '正常';
    return '仍指向本机 PAC，但 PAC 服务没在听';
  }
}

export function createSysProxy(opts) {
  return new Win32SysProxy(opts);
}

export function restoreFromBackup(backupFile) {
  const backup = readBackup(backupFile);
  if (!backup) return { restored: false, reason: '没有待还原的代理快照' };
  if (backup.platform !== 'win32' || !Array.isArray(backup.items)) {
    removeBackup(backupFile);
    return { restored: false, reason: '快照平台不匹配（' + backup.platform + '），已丢弃' };
  }
  try {
    writePac(backup.items[0] ? backup.items[0].original || '' : '');
  } catch (e) {
    return { restored: false, reason: e.message };
  }
  removeBackup(backupFile);
  return { restored: true, items: ['AutoConfigURL'] };
}
