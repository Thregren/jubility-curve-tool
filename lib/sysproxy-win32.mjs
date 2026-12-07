// Windows 系统代理后端（注册表 AutoConfigURL + 本机 PAC）
//
// 逻辑沿用原版 fetch.mjs：接管时把
//   HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\AutoConfigURL
// 指到本机 PAC，还原时写回原值（原来没有就删掉）。macOS 版没改这段行为，
// 只是把它从 fetch.mjs 挪出来，跟 darwin 后端共用同一套接口。
import { execFileSync } from 'node:child_process';
import { startPacServer, PAC_DEFAULT_PORT } from './pac.mjs';
import { writeBackup, readBackup, removeBackup } from './proxy-backup.mjs';

// 注意：交给 reg.exe 的键名不能带 PowerShell 那种冒号（HKCU:\Software 会被判 Invalid key name）
// 必须用 String.raw：普通字符串里的 \S \M 会被当成未知转义吃掉反斜杠，键名就废了
export const REG = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;

function reg(args) {
  try { return execFileSync('reg', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

function readPac() {
  const o = reg(['query', REG, '/v', 'AutoConfigURL']);
  const m = o.match(/AutoConfigURL\s+REG_\w+\s+(.*)/);
  return m ? m[1].trim() : '';
}

function writePac(url) {
  if (url) reg(['add', REG, '/v', 'AutoConfigURL', '/t', 'REG_SZ', '/d', url, '/f']);
  else reg(['delete', REG, '/v', 'AutoConfigURL', '/f']);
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
    this.backup = null;
    this.targets = ['系统代理(注册表 AutoConfigURL)'];
    this.applied = false;
    this.log = opts.log || ((s) => console.log(s));
  }

  async capture() {
    if (this.applied) return this.targets;
    const original = readPac();
    this.backup = {
      platform: 'win32',
      createdAt: new Date().toISOString(),
      pid: process.pid,
      mode: this.mode,
      mitmPort: this.mitmPort,
      items: [{ service: 'AutoConfigURL', original }],
    };
    if (this.backupFile) writeBackup(this.backupFile, this.backup);

    this.pac = await startPacServer({ port: this.pacPort, mitmPort: this.mitmPort, upstream: this.upstream });
    writePac(this.pac.url);
    this.applied = true;
    this.log('  系统代理已临时指到本机 PAC（' + this.pac.url + '）');
    return this.targets;
  }

  release() {
    if (!this.applied && !this.backup) return;
    const pacUrl = this.pac ? this.pac.url : '';
    if (this.pac) {
      try { this.pac.close(); } catch {}
      this.pac = null;
    }
    const backup = this.backup || (this.backupFile ? readBackup(this.backupFile) : null);
    const original = backup && backup.items && backup.items[0] ? backup.items[0].original || '' : '';
    // 原来就有 PAC 就写回原值；原来没有（或原值就是我们自己上一轮写的）就删掉
    writePac(original && original !== pacUrl ? original : '');
    this.applied = false;
    this.backup = null;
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
