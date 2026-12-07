// Windows 根证书后端（certutil）
// 逻辑沿用原版 fetch.mjs：装的是「当前用户根证书区」，不需要管理员。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export function createRootCA(opts = {}) {
  const caFile = opts.caFile;
  const log = opts.log || ((s) => console.log(s));
  const der = new crypto.X509Certificate(fs.readFileSync(caFile)).raw;
  const thumb = crypto.createHash('sha1').update(der).digest('hex').toUpperCase();

  const api = {
    caFile,
    sha1: thumb,
    cn: 'YYJ Extractor Root CA',
    describe() {
      return 'YYJ Extractor Root CA（指纹 ' + thumb.slice(0, 8) + '…）';
    },
    state() {
      // certutil -store 命中回 0，未装回 0x80090011（execFileSync 抛异常）
      try {
        execFileSync('certutil', ['-store', '-user', 'Root', thumb], { stdio: 'ignore' });
        return { installed: true };
      } catch {
        return { installed: false };
      }
    },
    isInstalled() {
      return api.state().installed;
    },
    ensure() {
      if (api.isInstalled()) return { status: 'already' };
      log('  本机还没装抓取用的根证书，正在自动装到当前用户根证书区...');
      try {
        execFileSync('certutil', ['-addstore', '-f', '-user', 'Root', caFile], { stdio: 'ignore' });
      } catch {
        throw new Error('根证书安装失败，请手动跑（管理员不必）：\n    ' + api.manualHint());
      }
      if (!api.isInstalled()) throw new Error('根证书装完仍查不到，请手动跑：\n    ' + api.manualHint());
      return { status: 'user' };
    },
    uninstall() {
      let removed = false;
      try {
        execFileSync('certutil', ['-delstore', '-user', 'Root', thumb], { stdio: 'ignore' });
        removed = true;
      } catch {}
      if (api.isInstalled()) {
        throw new Error('根证书没有从当前用户根证书区删掉。可以手动执行：\n    ' + api.removeHint());
      }
      return removed ? '已撤销' : '本来就没装';
    },
    manualHint() {
      return 'certutil -addstore -user Root ' + path.join('certs', path.basename(caFile));
    },
    removeHint() {
      return 'certutil -delstore -user Root ' + thumb;
    },
  };
  return api;
}
