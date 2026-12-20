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
//
// 启动时会把已有文件真的解析一遍（X509Certificate + 私钥匹配 + tls.createSecureContext）：
// 早先版本生成的证书如果撞上非最短 DER 序列号，文件存在但 OpenSSL 3.5+ 会拒绝解析
// （报 `asn1 encoding routines::illegal padding`）。这种情况只重签坏掉的叶子证书，保留根证书，
// 免得用户已经装好的信任区失效；只有根证书本身不可用时才整套重来。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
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

// 解析一组证书+私钥并做基本校验：能过 OpenSSL 的 DER 解析、公私钥匹配、没过期、
// （叶子）确实由 ca 签发且 SAN 覆盖 host。任何一步失败都返回 { ok:false, reason }。
function inspectPair(certFile, keyFile, { host, issuer } = {}) {
  try {
    const certPem = fs.readFileSync(certFile, 'utf8');
    const keyPem = fs.readFileSync(keyFile, 'utf8');
    const cert = new crypto.X509Certificate(certPem);
    const key = crypto.createPrivateKey(keyPem);
    const pubKey = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
    const pubCert = cert.publicKey.export({ type: 'spki', format: 'der' });
    if (!pubKey.equals(pubCert)) return { ok: false, reason: '证书与私钥不匹配' };
    const now = Date.now();
    if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) return { ok: false, reason: '不在有效期内' };
    if (issuer && (!cert.checkIssued(issuer) || !cert.verify(issuer.publicKey))) return { ok: false, reason: '不是当前根证书签发的' };
    if (host && !cert.checkHost(host)) return { ok: false, reason: 'SAN 不覆盖 ' + host };
    // 走一遍真正的 TLS 建上下文：坏 DER 会在这里现形（Node 22 自带 OpenSSL 3.5 就会抛）
    tls.createSecureContext({ cert: certPem, key: keyPem });
    return { ok: true, cert, key, certPem, keyPem };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || String(e) };
  }
}

function inspectCA(certDir) {
  const p = certPaths(certDir);
  const r = inspectPair(p.ca, p.caKey);
  if (!r.ok) return r;
  if (!r.cert.ca) return { ok: false, reason: '不是 CA 证书' };
  if (!r.cert.verify(r.cert.publicKey)) return { ok: false, reason: '自签名校验失败' };
  return r;
}

function inspectLeaf(certDir, host, caInfo) {
  const p = certPaths(certDir);
  return inspectPair(p.leaf(host), p.leafKey(host), { host, issuer: caInfo.cert });
}

function subjectField(cert, key) {
  const m = new RegExp('^' + key + '=(.*)$', 'm').exec(cert.subject || '');
  return m ? m[1] : '';
}

// 现有证书是否齐全且都能通过严格解析。任何一张坏了都算「没有可用证书」，
// 这样 makeCA()/--print-ca/--doctor 看到的都是真实可用状态，而不是「文件在就算在」。
export function certsPresent(certDir) {
  const ca = inspectCA(certDir);
  if (!ca.ok) return false;
  return LEAF_HOSTS.every((h) => inspectLeaf(certDir, h, ca).ok);
}

// 生成（或补齐/修复）证书；已经齐了且全部有效、没 force 就直接返回。
export function ensureCertFiles(certDir, { force = false, log = () => {} } = {}) {
  const p = certPaths(certDir);
  const writeLeaf = (host, leaf) => {
    fs.writeFileSync(p.leaf(host), leaf.certPem, { mode: 0o644 });
    fs.writeFileSync(p.leafKey(host), leaf.keyPem, { mode: 0o600 });
  };

  const caInfo = force ? { ok: false } : inspectCA(certDir);
  if (caInfo.ok) {
    // 根证书可用：只补/重签缺失或损坏的叶子，根证书私钥和已装好的信任不动
    let changed = false;
    const repaired = [];
    const ca = {
      cn: subjectField(caInfo.cert, 'CN') || CA_CN,
      key: {
        privateKey: caInfo.key,
        publicKey: crypto.createPublicKey(caInfo.key),
        pem: caInfo.keyPem,
      },
    };
    const org = subjectField(caInfo.cert, 'O') || 'YYJ Extractor';
    for (const host of LEAF_HOSTS) {
      const bad = inspectLeaf(certDir, host, caInfo);
      if (bad.ok) continue;
      if (!changed) log('  重签 MITM 叶子证书（' + bad.reason + '）…');
      writeLeaf(host, generateLeaf({ host, hosts: [host, '*.wahlap.net'], ca, org }));
      repaired.push(host);
      changed = true;
    }
    if (!changed) {
      let desc = null;
      try { desc = describeCert(caInfo.certPem); } catch {}
      return { created: false, caFile: p.ca, fingerprint: desc && desc.fingerprint };
    }
    log('  已重签叶子证书：' + repaired.join('、') + '（根证书未变，无需重装信任）');
    return { created: true, repaired, caFile: p.ca, fingerprint: caInfo.cert.fingerprint };
  }

  // 没有可用的根证书（首次运行、force，或 CA 本身损坏/过期）：整套重新生成
  fs.mkdirSync(certDir, { recursive: true });
  log('  生成 MITM 证书（纯 Node 实现，不需要 openssl）…');

  const ca = generateCA({ cn: CA_CN });
  fs.writeFileSync(p.ca, ca.certPem, { mode: 0o644 });
  fs.writeFileSync(p.caKey, ca.keyPem, { mode: 0o600 });
  log('  根证书 ' + CA_CN + '：' + ca.fingerprint);

  for (const host of LEAF_HOSTS) {
    const leaf = generateLeaf({ host, hosts: [host, '*.wahlap.net'], ca });
    writeLeaf(host, leaf);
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
