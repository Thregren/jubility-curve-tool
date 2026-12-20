// lib/proxy.mjs 的集成回归：正常 MITM 抓 token / 坏证书自动直通不崩进程 /
// 上游连不上回 502 / 解压失败原样转发（不能删掉 content-encoding）。
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import test from 'node:test';

import { generateCA, generateLeaf } from '../lib/x509.mjs';

// proxy.mjs 在模块加载时读 YYJ_INTERCEPT，所以先设环境变量再动态 import
process.env.YYJ_INTERCEPT = [process.env.YYJ_INTERCEPT, 'localhost'].filter(Boolean).join(',');
const { MitmProxy, decodeBody } = await import('../lib/proxy.mjs');

const ca = generateCA({ cn: 'YYJ Proxy Test CA' });
const leaf = generateLeaf({ host: 'localhost', hosts: ['localhost'], ca });

function startUpstream(handler) {
  const server = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: '::', ipv6Only: false }, () => resolve({ server, port: server.address().port }));
  });
}

function closeUpstream(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections && server.closeAllConnections(); } catch {}
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

// 走 CONNECT 隧道，再在隧道里做 TLS（证书由测试 CA 验证，等价于小程序那一步）
function connectThroughProxy(proxyPort, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      raw.removeListener('data', onData);
      const head = buf.subarray(0, idx).toString('latin1');
      const status = Number((head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/) || [])[1]);
      if (status !== 200) { raw.destroy(); reject(new Error('CONNECT status ' + status)); return; }
      const rest = buf.subarray(idx + 4);
      if (rest.length) raw.unshift(rest);
      const sock = tls.connect({ socket: raw, servername: targetHost, ca: ca.certPem, rejectUnauthorized: true });
      sock.once('secureConnect', () => resolve(sock));
      sock.once('error', reject);
    };
    raw.on('data', onData);
    raw.once('error', reject);
    raw.write('CONNECT ' + targetHost + ':' + targetPort + ' HTTP/1.1\r\nHost: ' + targetHost + ':' + targetPort + '\r\n\r\n');
  });
}

// 在 TLS socket 上发一条 HTTP/1.1 请求；交给 Node 的 HTTP 客户端解析，自动处理 chunked
function httpOnTls(sock, { method = 'GET', path = '/', body = '', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: 'localhost', method, path,
      headers: { Connection: 'close', ...headers },
      createConnection: () => sock,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

test('decodeBody：正常解压 / 坏数据标记 decoded=false', () => {
  const raw = zlib.gzipSync('{"access_token":"x"}');
  const ok = decodeBody(raw, 'gzip');
  assert.equal(ok.decoded, true);
  assert.equal(ok.body.toString(), '{"access_token":"x"}');
  const bad = decodeBody(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01]), 'gzip');
  assert.equal(bad.decoded, false, '坏 gzip 不能被当成已解码');
  assert.deepEqual(bad.body, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01]));
});

test('MITM：gzip 响应解压后转发，并抓到 token / roleid / action', async () => {
  const payload = JSON.stringify({ ok: true, data: { access_token: 'tok-abc-123', roleid: 1007953 } });
  const upstream = await startUpstream((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let action = '';
      try { action = JSON.parse(Buffer.concat(chunks).toString()).action; } catch {}
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-action': action || '' });
      res.end(zlib.gzipSync(payload));
    });
  });
  const proxy = new MitmProxy({
    port: 0,
    certDir: { localhost: { crt: leaf.certPem, key: leaf.keyPem } },
    rejectUnauthorized: false,
  });
  const tokens = [];
  const roles = [];
  const bodies = [];
  proxy.on('token', (t) => tokens.push(t));
  proxy.on('roleid', (r) => roles.push(r));
  proxy.on('body', (b) => bodies.push(b));
  try {
    const port = await proxy.start();
    assert.ok(port > 0, 'port=0 时应拿到实际监听端口');
    const sock = await connectThroughProxy(port, 'localhost', upstream.port);
    const res = await httpOnTls(sock, {
      method: 'POST', path: '/api/info/mp',
      body: JSON.stringify({ action: 'get_access_token', roleid: '1007953' }),
      headers: { 'content-type': 'application/json' },
    });
    sock.destroy();
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined, '解压后应剥掉 content-encoding');
    assert.equal(res.headers['x-action'], 'get_access_token', '上游收到的请求体应完整转发');
    assert.equal(res.body.toString('utf8'), payload);
    assert.deepEqual(tokens, ['tok-abc-123']);
    assert.ok(roles.includes('1007953'));
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].action, 'get_access_token');
    assert.equal(bodies[0].status, 200);
  } finally {
    proxy.stop();
    await closeUpstream(upstream.server);
  }
});

test('MITM：叶子证书损坏时自动直通，不产生未捕获异常', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const proxy = new MitmProxy({
    port: 0,
    certDir: { localhost: { crt: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n', key: leaf.keyPem } },
    rejectUnauthorized: false,
  });
  const errors = [];
  const uncaught = [];
  proxy.on('mitm-error', (e) => errors.push(e));
  const onUncaught = (e) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    const port = await proxy.start();
    const sock = await connectThroughProxy(port, 'localhost', upstream.port);
    const res = await httpOnTls(sock, { method: 'GET', path: '/ping' });
    sock.destroy();
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), '{"ok":true}', '直通后客户端直连真实上游证书，应成功拿到响应');
    assert.ok(errors.length >= 1, '应发出 mitm-error 事件');
    assert.equal(uncaught.length, 0, '坏证书不能让代理进程崩掉');
  } finally {
    process.removeListener('uncaughtException', onUncaught);
    proxy.stop();
    await closeUpstream(upstream.server);
  }
});

test('MITM：上游连接被拒时返回 502，而不是挂起', async () => {
  const probe = await startUpstream((req, res) => res.end());
  const deadPort = probe.port;
  await closeUpstream(probe.server);
  const proxy = new MitmProxy({
    port: 0,
    certDir: { localhost: { crt: leaf.certPem, key: leaf.keyPem } },
    rejectUnauthorized: false,
  });
  try {
    const port = await proxy.start();
    const sock = await connectThroughProxy(port, 'localhost', deadPort);
    const res = await httpOnTls(sock, { method: 'GET', path: '/x' });
    sock.destroy();
    assert.equal(res.status, 502);
  } finally {
    proxy.stop();
  }
});

test('MITM：解压失败时原样转发压缩字节并保留 content-encoding', async () => {
  const raw = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.end(raw);
  });
  const proxy = new MitmProxy({
    port: 0,
    certDir: { localhost: { crt: leaf.certPem, key: leaf.keyPem } },
    rejectUnauthorized: false,
  });
  const bodies = [];
  proxy.on('body', (b) => bodies.push(b));
  try {
    const port = await proxy.start();
    const sock = await connectThroughProxy(port, 'localhost', upstream.port);
    const res = await httpOnTls(sock, { method: 'GET', path: '/broken-gzip' });
    sock.destroy();
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip', '解不开时必须保留原始编码头');
    assert.deepEqual(res.body, raw, '原始字节应原样送达客户端');
    assert.equal(bodies[0].text, '', '解不开的正文不参与 token 匹配');
  } finally {
    proxy.stop();
    await closeUpstream(upstream.server);
  }
});
