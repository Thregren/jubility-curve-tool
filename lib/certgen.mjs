// 把 MITM 证书落盘（不依赖 openssl）。fetch.mjs 首次运行会自己调这里，也可以单独跑 CLI。
//
// 产物（<certDir>/ 下，和旧 openssl 版完全一致）：
//   ca.crt / ca.key                    根证书（装进系统信任区的那张）
//   wamusic.wahlap.net.crt/.key        游玩记录 API 的叶子证书
//   music-st.wahlap.net.crt/.key       曲绘/资源域名的叶子证书
//
// 设计取舍：整台机器只留一套 CA（默认 CN=YYJ Extractor Root CA），多个域名共用同一张 CA 签发，
// 这样「信任一次」就够；叶子证书 820 天（macOS 的 825 天上限，含回拨的一天）、CA 10 年，
// 过期了删掉 certs/ 重跑即可。
import fs from 'node:fs';
import path from 'node:path';
import { generateCA, generateLeaf, describeCert } from './x509.mjs';

export const LEAF_HOSTS = ['wamusic.wahlap.net', 'music-st.wahlap.net'];
export const CA_CN = process.env.YYJ_CA_CN || 'YYJ Extractor Root CA';

export function certPaths(certDir) {
  return {
    ca: path.join(certDir, 'ca.crt'),
    caKey: path.join(certDir, 'ca.key'),
    leaf: (h) => path.join(certDir, h + '.crt'),
    leafKey: (h) => path.join(certDir, h + '.key'),
  };
}

export function certsPresent(certDir) {
  const p = certPaths(certDir);
  if (!fs.existsSync(p.ca) || !fs.existsSync(p.caKey)) return false;
  return LEAF_HOSTS.every((h) => fs.existsSync(p.leaf(h)) && fs.existsSync(p.leafKey(h)));
}

// 生成（或补齐）证书；已经齐了且没 force 就直接返回
export function ensureCertFiles(certDir, { force = false, log = () => {} } = {}) {
  const p = certPaths(certDir);
  if (!force && certsPresent(certDir)) {
    let desc = null;
    try { desc = describeCert(fs.readFileSync(p.ca, 'utf8')); } catch {}
    return { created: false, caFile: p.ca, fingerprint: desc && desc.fingerprint };
  }
  fs.mkdirSync(certDir, { recursive: true });
  log('  生成 MITM 证书（纯 Node 实现，不需要 openssl）…');

  const ca = generateCA({ cn: CA_CN });
  fs.writeFileSync(p.ca, ca.certPem, { mode: 0o644 });
  fs.writeFileSync(p.caKey, ca.keyPem, { mode: 0o600 });
  log('  根证书 ' + CA_CN + '：' + ca.fingerprint);

  for (const host of LEAF_HOSTS) {
    const leaf = generateLeaf({ host, hosts: [host, '*.wahlap.net'], ca });
    fs.writeFileSync(p.leaf(host), leaf.certPem, { mode: 0o644 });
    fs.writeFileSync(p.leafKey(host), leaf.keyPem, { mode: 0o600 });
    log('  叶子证书 ' + host + '（SAN: ' + leaf.san.join(', ') + '）');
  }
  return { created: true, caFile: p.ca, fingerprint: ca.fingerprint };
}

// 读根证书指纹（体检/展示用）
export function caFingerprint(certDir) {
  try {
    const pem = fs.readFileSync(certPaths(certDir).ca, 'utf8');
    return describeCert(pem).fingerprint;
  } catch { return null; }
}

// PEM → DER（部分平台装证书只要 DER）
export function caDer(certDir) {
  const pem = fs.readFileSync(certPaths(certDir).ca, 'utf8');
  const b64 = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}
