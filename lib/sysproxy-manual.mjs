// 兜底后端：Linux 等平台不自动改系统代理。
//
// 这类平台的代理配置五花八门（GNOME 的 gsettings、KDE 的 kioslaverc、环境变量……），
// 瞎改比不改更烦人，所以这里只做两件事：把 MITM 需要的地址打出来让用户自己指，
// 以及原样转发 --restore（没有快照可还原）。
import { readBackup, removeBackup } from './proxy-backup.mjs';
import { PAC_DEFAULT_PORT } from './pac.mjs';

export class ManualSysProxy {
  constructor(opts = {}) {
    this.platform = process.platform;
    this.mode = opts.mode === 'http' ? 'http' : 'pac';
    this.mitmPort = opts.mitmPort || 8899;
    this.pacPort = opts.pacPort || PAC_DEFAULT_PORT;
    this.upstream = opts.upstream || null;
    this.backupFile = opts.backupFile;
    this.targets = [];
    this.applied = false;
    this.log = opts.log || ((s) => console.log(s));
  }

  async capture() {
    const proxy = '127.0.0.1:' + this.mitmPort;
    this.log('  本平台不支持自动改系统代理，请手动设置代理（HTTP 与 HTTPS 都设）：' + proxy);
    this.log('  临时办法：在终端里跑 export https_proxy=http://' + proxy + ' http_proxy=http://' + proxy + ' 后重启微信');
    this.applied = true;
    return [];
  }

  release() {
    this.applied = false;
  }

  statusText() {
    const env = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || '';
    return '环境变量代理：' + (env || '未设置') + '（本平台需要自己把代理指到 127.0.0.1:' + this.mitmPort + '）';
  }

  diagnose() {
    return '（未接管，请确认系统/终端代理已指向 127.0.0.1:' + this.mitmPort + '）';
  }
}


export function createSysProxy(opts) {
  return new ManualSysProxy(opts);
}

export function restoreFromBackup(backupFile) {
  const backup = readBackup(backupFile);
  if (!backup) return { restored: false, reason: '没有待还原的代理快照' };
  removeBackup(backupFile);
  return { restored: false, reason: '本平台无需还原系统代理（快照已丢弃）' };
}
