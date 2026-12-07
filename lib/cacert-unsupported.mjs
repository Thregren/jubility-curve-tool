// 兜底后端：Linux 等平台没法替用户改系统信任区。
// 只查不装：能读出来就报一声，读不出来就把手动步骤甩给用户。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function createRootCA(opts = {}) {
  const caFile = opts.caFile;
  const pem = fs.readFileSync(caFile);
  const x509 = new crypto.X509Certificate(pem);
  const sha1 = crypto.createHash('sha1').update(x509.raw).digest('hex').toUpperCase();

  const api = {
    caFile,
    sha1,
    cn: 'YYJ Extractor Root CA',
    describe() {
      return 'YYJ Extractor Root CA（指纹 ' + sha1.slice(0, 8) + '…）';
    },
    state() {
      const anchors = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem'];
      const installed = anchors.some((f) => {
        try { return fs.readFileSync(f, 'utf8').includes(pem.toString().trim()); } catch { return false; }
      });
      return { installed };
    },
    isInstalled() {
      return api.state().installed;
    },
    ensure() {
      if (api.isInstalled()) return { status: 'already' };
      throw new Error('本平台不会自动装根证书。请把 certs/ca.crt 加进系统信任区后重跑，或手动装：' + api.manualHint());
    },
    uninstall() {
      return '本平台不会自动装，也就没什么可撤的';
    },
    manualHint() {
      return 'sudo cp ' + path.join('certs', path.basename(caFile)) + ' /usr/local/share/ca-certificates/yyj-extractor.crt && sudo update-ca-certificates';
    },
    removeHint() {
      return 'sudo rm /usr/local/share/ca-certificates/yyj-extractor.crt && sudo update-ca-certificates --fresh';
    },
  };
  return api;
}
