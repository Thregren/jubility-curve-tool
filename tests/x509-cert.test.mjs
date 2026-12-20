// 纯 Node X.509 生成的回归测试：序列号必须用最短 DER 编码，否则 OpenSSL 3.5+（内嵌 Node 22
// 就是）会以 `asn1 encoding routines::illegal padding` 拒绝整张证书；已有坏证书要能自动重签。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import test from 'node:test';

import { intFromBuf, generateCA, generateLeaf } from '../lib/x509.mjs';
import { ensureCertFiles, certsPresent, certPaths, LEAF_HOSTS } from '../lib/certgen.mjs';

const hex = (b) => Buffer.from(b).toString('hex');

test('DER INTEGER：去掉冗余前导 0x00，再按最高位补符号位', () => {
  assert.equal(hex(intFromBuf(Buffer.from([0x00, 0x7f]))), '02017f');
  assert.equal(hex(intFromBuf(Buffer.from([0x00, 0x00, 0x7f]))), '02017f');
  assert.equal(hex(intFromBuf(Buffer.from([0x00, 0x80]))), '02020080');
  assert.equal(hex(intFromBuf(Buffer.from([0x00, 0x00, 0x80]))), '02020080');
  assert.equal(hex(intFromBuf(Buffer.from([0x80]))), '02020080');
  assert.equal(hex(intFromBuf(Buffer.from([0x7f]))), '02017f');
  assert.equal(hex(intFromBuf(Buffer.from([0x00]))), '020100');
  assert.equal(hex(intFromBuf(Buffer.alloc(0))), '020100');
});

test('序列号以 0x00 开头时生成的证书仍能被 OpenSSL 严格解析', () => {
  const real = crypto.randomBytes;
  try {
    crypto.randomBytes = (n) => {
      const b = real(n);
      // 只改序列号的随机源（16 字节）；模拟旧版撞上的 00 00 7f … 这种最坏情况
      if (n === 16) { b[0] = 0x00; b[1] = 0x00; b[2] = 0x7f; }
      return b;
    };
    const ca = generateCA({ cn: 'YYJ Test CA' });
    const leaf = generateLeaf({ host: 'wamusic.wahlap.net', hosts: ['wamusic.wahlap.net', '*.wahlap.net'], ca });
    crypto.randomBytes = real;

    const caX = new crypto.X509Certificate(ca.certPem);
    const leafX = new crypto.X509Certificate(leaf.certPem);
    assert.ok(caX.ca);
    assert.equal(leafX.verify(caX.publicKey), true, '叶子证书应通过根证书验签');
    assert.ok(/^7F[0-9A-F]+$/i.test(leafX.serialNumber), '前导 0x00 不应出现在序列号值里：' + leafX.serialNumber);
    assert.doesNotThrow(() => tls.createSecureContext({ cert: leaf.certPem, key: leaf.keyPem }));
  } finally {
    crypto.randomBytes = real;
  }
});

test('ensureCertFiles：叶子坏了只重签叶子，根证书和正常叶子原样保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-cert-test-'));
  try {
    const first = ensureCertFiles(dir, { force: true });
    assert.equal(first.created, true);
    assert.equal(certsPresent(dir), true);
    const p = certPaths(dir);
    const caCertBefore = fs.readFileSync(p.ca, 'utf8');
    const caKeyBefore = fs.readFileSync(p.caKey, 'utf8');
    const goodLeaf = LEAF_HOSTS[1];
    const goodCertBefore = fs.readFileSync(p.leaf(goodLeaf), 'utf8');

    // 1) 证书与私钥不匹配
    fs.copyFileSync(p.leafKey(goodLeaf), p.leafKey(LEAF_HOSTS[0]));
    assert.equal(certsPresent(dir), false, '证书与私钥不匹配应判为不可用');
    const repaired = ensureCertFiles(dir);
    assert.deepEqual(repaired.repaired, [LEAF_HOSTS[0]]);
    assert.equal(fs.readFileSync(p.ca, 'utf8'), caCertBefore, '根证书不应被重写');
    assert.equal(fs.readFileSync(p.caKey, 'utf8'), caKeyBefore, '根证书私钥不应被重写');
    assert.equal(fs.readFileSync(p.leaf(goodLeaf), 'utf8'), goodCertBefore, '正常叶子不应被重写');
    assert.equal(certsPresent(dir), true);
    const caX = new crypto.X509Certificate(caCertBefore);
    const leafX = new crypto.X509Certificate(fs.readFileSync(p.leaf(LEAF_HOSTS[0]), 'utf8'));
    assert.equal(leafX.verify(caX.publicKey), true);

    // 2) 证书文件损坏（解析不了）
    fs.writeFileSync(p.leaf(goodLeaf), '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    assert.equal(certsPresent(dir), false);
    const repaired2 = ensureCertFiles(dir);
    assert.deepEqual(repaired2.repaired, [goodLeaf]);
    assert.equal(fs.readFileSync(p.ca, 'utf8'), caCertBefore, '修第二张叶子时根证书仍不应变动');
    assert.equal(certsPresent(dir), true);
    assert.equal(ensureCertFiles(dir).created, false, '全部修好后再次调用应直接复用');
  } finally {
    const tmpRoot = path.resolve(os.tmpdir()) + path.sep;
    const abs = path.resolve(dir);
    if (abs.startsWith(tmpRoot) && path.basename(abs).startsWith('yyj-cert-test-')) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
  }
});
