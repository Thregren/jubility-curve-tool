// 纯 Node 生成自签证书（X.509 v3），不依赖 openssl —— Windows 上也能一键跑。
//
// 只实现这个工具真正要用的那点 DER：RSA-2048、SHA-256 签名、CN/SAN、CA 与叶子两种模板。
// 产物与 openssl 版逐字段对齐（basicConstraints / keyUsage / extendedKeyUsage / SAN /
// subjectKeyIdentifier / authorityKeyIdentifier），PEM 格式也一样，代理那边不用改。
//
// 用法（脚本层见 scripts/gen-certs.mjs）：
//   const ca = generateCA({ cn: 'YYJ Extractor Root CA' });
//   const leaf = generateLeaf({ host: 'wamusic.wahlap.net', ca });
import crypto from 'node:crypto';

// ---------- DER 编码原语 ----------
function lenBytes(n) {
  if (n < 0x80) return Buffer.from([n]);
  const out = [];
  let v = n;
  while (v > 0) { out.unshift(v & 0xff); v >>= 8; }
  return Buffer.from([0x80 | out.length, ...out]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), lenBytes(body.length), body]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));

// DER INTEGER 的最短编码：先吃掉冗余的前导 0x00（否则 OpenSSL 严格 DER 解析会报
// `asn1 encoding routines::illegal padding`），再按最高位决定要不要补一个 0x00 保持正数。
// 序列号是 16 字节随机数：首字节为 0x00 且次字节 < 0x80 的概率约 1/512，纯 Node 签的证书
// 只要撞上一次，tls.createSecureContext 就会在最外层连接进来时直接抛错。
export function intFromBuf(buf) {
  if (!buf || !buf.length) buf = Buffer.from([0]);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  const body = buf.subarray(i);
  return tlv(0x02, body[0] & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body);
}
function intFromNum(n) {
  const bytes = [];
  let v = n;
  do { bytes.unshift(v & 0xff); v >>= 8; } while (v > 0);
  return intFromBuf(Buffer.from(bytes));
}
function oid(str) {
  const parts = str.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = p >> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>= 7; }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const octet = (buf) => tlv(0x04, buf);
const bitstr = (buf, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), buf]));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utcTime = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return tlv(0x17, Buffer.from(
    String(d.getUTCFullYear()).slice(2) + p(d.getUTCMonth() + 1) + p(d.getUTCDate())
    + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z', 'ascii'));
};
const explicit = (n, inner) => tlv(0xa0 | n, inner);

// ---------- 名字 / 算法 / 扩展 ----------
function name(cn, org) {
  const rdns = [];
  if (org) rdns.push(set(seq(oid('2.5.4.10'), utf8(org))));   // O
  rdns.push(set(seq(oid('2.5.4.3'), utf8(cn))));              // CN
  return seq(...rdns);
}
const ALG_SHA256_RSA = seq(oid('1.2.840.113549.1.1.11'), tlv(0x05, Buffer.alloc(0)));

function ext(id, critical, value) {
  const parts = [oid(id)];
  if (critical) parts.push(bool(true));
  parts.push(octet(value));
  return seq(...parts);
}

// 从 SPKI 里抠出 subjectPublicKey 的比特内容，用来算 SKI
function publicKeyBits(spkiDer) {
  const readAt = (offset) => {
    const tag = spkiDer[offset];
    let len = spkiDer[offset + 1];
    let hdr = 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let k = 0; k < n; k++) len = (len << 8) | spkiDer[offset + 2 + k];
      hdr = 2 + n;
    }
    const bodyStart = offset + hdr;
    const end = bodyStart + len;
    return { tag, bodyStart, end, len };
  };
  try {
    const outer = readAt(0);                 // SEQUENCE (SPKI)
    if (outer.tag !== 0x30) return null;
    const alg = readAt(outer.bodyStart);     // AlgorithmIdentifier
    const bits = readAt(alg.end);            // BIT STRING
    if (bits.tag !== 0x03 || bits.len < 2) return null;
    return spkiDer.subarray(bits.bodyStart + 1, bits.end);   // 去掉 unused-bits 字节
  } catch { return null; }
}

function skiOf(spkiDer) {
  const bits = publicKeyBits(spkiDer);
  if (!bits) return null;
  return crypto.createHash('sha1').update(bits).digest();
}

function pemOf(der, label) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return '-----BEGIN ' + label + '-----\n' + b64 + '\n-----END ' + label + '-----\n';
}

function fingerprint(der, algo = 'sha1') {
  return crypto.createHash(algo).update(der).digest('hex').toUpperCase().match(/.{2}/g).join(':');
}

function makeCert({ subjectCn, subjectOrg, issuerDer, issuerKey, issuerSki, key, days, isCA, hosts }) {
  const spki = key.publicKey.export({ type: 'spki', format: 'der' });
  const ski = skiOf(spki);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);   // 往前一天，防时区/时钟误差
  const notAfter = new Date(now.getTime() + days * 24 * 3600 * 1000);
  const serial = crypto.randomBytes(16);

  const exts = [];
  exts.push(ext('2.5.29.19', true, isCA ? seq(bool(true)) : seq()));                        // basicConstraints
  exts.push(ext('2.5.29.15', true, isCA
    ? bitstr(Buffer.from([0x06]), 1)                                                        // keyCertSign + cRLSign
    : bitstr(Buffer.from([0xa0]), 5)));                                                     // digitalSignature + keyEncipherment
  if (isCA) {
    if (ski) exts.push(ext('2.5.29.14', false, octet(ski)));                                // SKI
    if (ski) exts.push(ext('2.5.29.35', false, seq(tlv(0x80, ski))));                       // AKI（自签）
  } else {
    exts.push(ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))));                      // EKU serverAuth
    const names = Buffer.concat((hosts || []).map((h) => tlv(0x82, Buffer.from(h, 'ascii')))); // SAN dNSName
    if (names.length) exts.push(ext('2.5.29.17', false, seq(names)));
    if (ski) exts.push(ext('2.5.29.14', false, octet(ski)));
    if (issuerSki) exts.push(ext('2.5.29.35', false, seq(tlv(0x80, issuerSki))));           // AKI = 签发者 SKI
  }

  const tbs = seq(
    explicit(0, intFromNum(2)),                                  // version v3
    intFromBuf(serial),
    ALG_SHA256_RSA,
    issuerDer,                                                   // issuer
    seq(utcTime(notBefore), utcTime(notAfter)),                  // validity
    name(subjectCn, subjectOrg),                                 // subject
    spki,
    explicit(3, seq(...exts)),                                   // extensions
  );
  const sig = crypto.sign('sha256', tbs, issuerKey.privateKey);
  const der = seq(tbs, ALG_SHA256_RSA, bitstr(sig));
  return { der, pem: pemOf(der, 'CERTIFICATE'), fingerprint: fingerprint(der), ski };
}

// ---------- 对外 ----------
export function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey, publicKey,
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export function generateCA({ cn = 'YYJ Extractor Root CA', org = 'YYJ Extractor', days = 3650 } = {}) {
  const key = newKey();
  const der = name(cn, org);                                  // 自签：issuer == subject
  const cert = makeCert({ subjectCn: cn, subjectOrg: org, issuerDer: der, issuerKey: key, key, days, isCA: true });
  return { cn, keyPem: key.pem, certPem: cert.pem, certDer: cert.der, fingerprint: cert.fingerprint, ski: cert.ski, key };
}

// macOS 从 2020 年起对 TLS 叶子证书有 825 天上限（含 notBefore 的回拨一天），
// 超过会被 SecTrustEvaluate 判成 CSSMERR_TP_CERT_SUSPENDED —— 微信直接握手失败。
// 实测 826 天必挂、820 天正常，这里留 5 天余量。
export function generateLeaf({ host, hosts, ca, days = 820, org = 'YYJ Extractor' }) {
  const sanList = hosts && hosts.length ? hosts : [host, '*.wahlap.net'];
  const key = newKey();
  const issuerDer = name(ca.cn, org);
  const issuerSki = ca.ski || skiOf(ca.key.publicKey.export({ type: 'spki', format: 'der' }));
  const cert = makeCert({
    subjectCn: host, subjectOrg: org, issuerDer,
    issuerKey: ca.key, issuerSki, key, days, isCA: false, hosts: sanList,
  });
  return { host, keyPem: key.pem, certPem: cert.pem, certDer: cert.der, fingerprint: cert.fingerprint, san: sanList };
}

// 给体检/日志用：读 PEM 证书的几个关键字段（Node 自带 X509Certificate）
export function describeCert(pem) {
  const c = new crypto.X509Certificate(pem);
  return {
    subject: c.subject,
    issuer: c.issuer,
    validFrom: c.validFrom,
    validTo: c.validTo,
    fingerprint: c.fingerprint,
    ca: c.ca,
    san: c.subjectAltName || '',
  };
}
