// MITM 代理：只拦截 wahlap.net，其余流量直通（CONNECT 隧道）
// 职责：从 get_access_token 响应里抠出 access_token，回调给抓取器
// 证书由调用方用 certDir 指过来；根证书是否已装进系统由 fetch.mjs 负责检查与补齐
//
// 稳定性约定：这里跑在抓取的等待循环里，任何单连接异常（证书坏了、上游超时、客户端断开、
// 响应解压失败）都只能影响这一条连接，不能把整个进程带崩，也不能破坏小程序本来能拿到的数据。
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';

const INTERCEPT = new Set(['wamusic.wahlap.net']);
// 需要临时多看几个域名时（covers.mjs 的「边浏览边收集」、capture.mjs 的截包），
// 用 YYJ_INTERCEPT 追加，逗号分隔；支持 `*.wahlap.net` 这种后缀通配。
const INTERCEPT_SUFFIX = [];
function addIntercept(h) {
  if (!h) return;
  if (h.startsWith('*.')) INTERCEPT_SUFFIX.push(h.slice(1)); // '.wahlap.net'
  else INTERCEPT.add(h);
}
for (const h of String(process.env.YYJ_INTERCEPT || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
  addIntercept(h);
}
export function intercepted(host) {
  const h = String(host || '').toLowerCase();
  if (INTERCEPT.has(h)) return true;
  return INTERCEPT_SUFFIX.some((suf) => h.endsWith(suf));
}

// 有的客户端会带 Accept-Encoding: gzip/br。响应压缩时不能直接当文本找 access_token，
// 要解压后再匹配。返回 { body, decoded }：解不开时 decoded=false，调用方必须原样转发原始
// 字节并保留 content-encoding，不能把压缩数据当明文发给客户端（那样小程序直接解析失败）。
export function decodeBody(buf, encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  if (!e || e === 'identity') return { body: buf, decoded: true };
  try {
    if (e.includes('br')) return { body: zlib.brotliDecompressSync(buf), decoded: true };
    if (e.includes('gzip')) return { body: zlib.gunzipSync(buf), decoded: true };
    if (e.includes('deflate')) return { body: zlib.inflateSync(buf), decoded: true };
  } catch { /* 落到下面：原样转发 */ }
  return { body: buf, decoded: false };
}

const DEBUG = () => !!process.env.YYJ_DEBUG;
function dbg(tag, text) {
  if (DEBUG()) process.stderr.write('[mitm] ' + tag + ' ' + text + '\n');
}

export class MitmProxy extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.port = opts.port != null ? Number(opts.port) : 8899;
    this.certDir = opts.certDir;
    this.upstream = opts.upstream || null; // 'host:port'
    this.rejectUnauthorized = opts.rejectUnauthorized !== false;
    this.upstreamTimeoutMs = Number(opts.upstreamTimeoutMs) > 0 ? Number(opts.upstreamTimeoutMs) : 30000;
    this.server = null;
    this.inner = null;
    this.sockets = new Set();
    this.certs = {};
  }

  // 通过上游代理建立隧道（CONNECT 握手成功后原样双向转发）
  connectViaUpstream(host, port, clientSocket, head) {
    const parts = String(this.upstream || '').split(':');
    const uh = parts[0];
    const up = Number(parts[1]);
    if (!uh || !up) { try { clientSocket.destroy(); } catch {} return; }
    const s = net.connect(up, uh);
    let buf = Buffer.alloc(0);
    let established = false;
    const fail = () => {
      try { s.destroy(); } catch {}
      try { clientSocket.destroy(); } catch {}
    };
    s.setTimeout(this.upstreamTimeoutMs, () => { if (!established) fail(); });
    s.on('connect', () => {
      s.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n');
    });
    const onData = (d) => {
      if (established) return;
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 64 * 1024) fail();       // 上游回了一堆垃圾，别无限攒内存
        return;
      }
      s.removeListener('data', onData);
      const status = Number((buf.subarray(0, idx).toString('latin1').match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/) || [])[1]);
      if (status !== 200) { fail(); return; }
      established = true;
      s.setTimeout(0);
      try { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch {}
      const rest = buf.subarray(idx + 4);
      if (rest.length) s.unshift(rest);
      if (head && head.length) s.write(head);
      s.pipe(clientSocket); clientSocket.pipe(s);
    };
    s.on('data', onData);
    s.on('error', fail);
    clientSocket.on('error', fail);
    clientSocket.on('close', () => { try { s.destroy(); } catch {} });
    s.on('close', () => { try { clientSocket.destroy(); } catch {} });
  }

  // 不拦截的流量（以及 MITM 证书不可用时的兜底）：原样打通客户端到目标服务器的 TCP
  tunnel(host, port, clientSocket, head) {
    if (this.upstream) { this.connectViaUpstream(host, port, clientSocket, head); return; }
    const upstream = net.connect(port, host);
    let connected = false;
    upstream.setTimeout(this.upstreamTimeoutMs, () => { if (!connected) upstream.destroy(new Error('upstream timeout')); });
    upstream.once('connect', () => {
      connected = true;
      upstream.setTimeout(0);
      try { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch {}
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket); clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSocket.destroy(); } catch {} });
    upstream.on('close', () => { try { clientSocket.destroy(); } catch {} });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
    clientSocket.on('close', () => { try { upstream.destroy(); } catch {} });
  }

  // 证书来源优先级：①内存注入（exe 内嵌） ②certDir 目录（开发期）
  loadCert(host) {
    const key = String(host || '').toLowerCase();
    if (this.certs[key] !== undefined) return this.certs[key];
    if (this.certDir && typeof this.certDir === 'object' && this.certDir[key]) {
      const c = this.certDir[key];
      this.certs[key] = (c.crt && c.key) ? { cert: c.crt, key: c.key } : null;
      return this.certs[key];
    }
    if (typeof this.certDir === 'string') {
      const crt = path.join(this.certDir, key + '.crt');
      const keyFile = path.join(this.certDir, key + '.key');
      this.certs[key] = (fs.existsSync(crt) && fs.existsSync(keyFile))
        ? { cert: fs.readFileSync(crt), key: fs.readFileSync(keyFile) }
        : null;
      return this.certs[key];
    }
    this.certs[key] = null;
    return null;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handlePlain(req, res));
      const inner = http.createServer((req, res) => {
        const target = req.socket && req.socket._yyjTarget;
        if (!target) { try { res.writeHead(502); res.end('proxy route missing'); } catch {} return; }
        this.handleInner(target.host, target.port, req, res);
      });
      inner.on('clientError', (err, socket) => { try { socket.destroy(); } catch {} });
      server.on('connect', (req, socket, head) => this.handleConnect(req, socket, head));
      server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
      this.server = server;
      this.inner = inner;
      const onListenError = (e) => { this.server = null; this.inner = null; reject(e); };
      server.once('error', onListenError);
      server.listen(this.port, '127.0.0.1', () => {
        // 监听失败的处理只负责启动阶段；成功后必须摘掉，否则后续偶发错误会把 server 置空
        server.removeListener('error', onListenError);
        server.on('error', (e) => { if (DEBUG()) process.stderr.write('[mitm] server error ' + e.message + '\n'); });
        if (this.port === 0 && server.address() && typeof server.address() === 'object') this.port = server.address().port;
        resolve(this.port);
      });
    });
  }

  handleConnect(req, clientSocket, head) {
    const authority = String(req.url || '');
    const idx = authority.lastIndexOf(':');
    const host = (idx > 0 ? authority.slice(0, idx) : authority).replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(idx > 0 ? authority.slice(idx + 1) : '') || 443;
    this.emit('connect', host);
    if (DEBUG()) process.stderr.write('[connect] ' + host + ':' + port + '\n');
    clientSocket.on('error', () => { /* 后续各自接管清理；先兜住，别让 reset 变成未捕获异常 */ });
    if (!intercepted(host)) { this.tunnel(host, port, clientSocket, head); return; }
    const c = this.loadCert(host);
    if (!c) {
      // 没证书就按非拦截域名直通：看不见内容，但绝不把 App 弄挂
      if (DEBUG()) process.stderr.write('[tunnel] 无证书，直通 ' + host + ':' + port + '\n');
      this.emit('nocert', host);
      this.tunnel(host, port, clientSocket, head);
      return;
    }
    // 先建 SecureContext 再回 200：证书/私钥坏了（比如旧版非最短 DER 序列号）时这里会抛，
    // 必须就地降级成直通，不能把异常丢给 EventEmitter 冒成 uncaughtException。
    let secureContext;
    try {
      secureContext = tls.createSecureContext({ cert: c.cert, key: c.key });
    } catch (e) {
      this.emit('mitm-error', { host, error: e });
      if (DEBUG()) process.stderr.write('[mitm] 证书/私钥不可用（' + host + '）：' + e.message + ' → 直通\n');
      this.tunnel(host, port, clientSocket, head);
      return;
    }
    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const tlsSocket = new tls.TLSSocket(clientSocket, { isServer: true, secureContext });
      tlsSocket.once('secure', () => {
        if (!this.inner) { try { tlsSocket.destroy(); } catch {} return; }
        tlsSocket._yyjTarget = { host, port };
        this.inner.emit('connection', tlsSocket);
      });
      tlsSocket.on('error', () => { try { clientSocket.destroy(); } catch {} });
      clientSocket.on('error', () => { try { tlsSocket.destroy(); } catch {} });
      clientSocket.on('close', () => { try { tlsSocket.destroy(); } catch {} });
    } catch (e) {
      this.emit('mitm-error', { host, error: e });
      try { clientSocket.destroy(); } catch {}
    }
  }

  handleInner(host, port, req, res) {
    const chunks = [];
    req.on('error', () => {});
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      // 请求体里就带 roleid（音游街每个接口都有），比从响应里猜更可靠：先存一份
      const reqTxt = body.toString('utf8');
      const act = (/"action"\s*:\s*"([^"]+)"/.exec(reqTxt) || [])[1] || '';
      if (DEBUG()) {
        dbg('req', req.method + ' ' + req.url + ' action=' + (act || '-') + ' len=' + body.length +
          ' body=' + JSON.stringify(reqTxt.slice(0, 160)));
      }
      const rid = /"roleid"\s*:\s*"?([0-9]+)/.exec(reqTxt);
      if (rid) this.emit('roleid', rid[1]);
      const headers = Object.assign({}, req.headers);
      // 请求体已经缓冲成完整的 body，重发时必须去掉逐跳头（尤其是 transfer-encoding），
      // 否则和下面的 content-length 同时出现，上游会按 RFC 直接回 400。
      for (const h of ['proxy-connection', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect']) delete headers[h];
      headers['content-length'] = String(body.length);
      headers['host'] = host;
      let settled = false;
      const fail = (code) => {
        if (settled) return;
        settled = true;
        if (!res.headersSent) { try { res.writeHead(code); res.end('proxy upstream error'); } catch {} }
        else { try { res.destroy(); } catch {} }
      };
      const up = https.request({
        host, port, path: req.url, method: req.method, headers,
        timeout: this.upstreamTimeoutMs, rejectUnauthorized: this.rejectUnauthorized,
      }, (upRes) => {
        const rc = [];
        upRes.on('data', (c) => rc.push(c));
        upRes.on('error', () => fail(502));
        upRes.on('end', () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(rc);
          const { body: rbody, decoded } = decodeBody(raw, upRes.headers['content-encoding']);
          const txt = decoded ? rbody.toString('utf8') : '';
          if (DEBUG()) dbg('res', upRes.statusCode + ' enc=' + (upRes.headers['content-encoding'] || '-') +
            ' raw=' + raw.length + ' dec=' + rbody.length + ' decoded=' + decoded + ' head=' + JSON.stringify(txt.slice(0, 200)));
          if (txt && txt.includes('access_token')) this.emit('token', this.parseToken(txt));
          // reqBody/action/reqHeaders 一并抛出去：截包工具要靠它把「请求动作」和「响应正文」对上
          this.emit('body', {
            host, url: req.url, method: req.method, status: upRes.statusCode, text: txt,
            contentType: String(upRes.headers['content-type'] || ''),
            reqBody: reqTxt, action: act, reqHeaders: headers,
          });
          // 有的接口 roleid 只出现在响应里（player_info 等），一并兜住
          const rr = txt ? /"roleid"\s*:\s*"?([0-9]+)/.exec(txt) : null;
          if (rr) this.emit('roleid', rr[1]);
          const h2 = Object.assign({}, upRes.headers);
          // 只有真解压成功才删掉编码/长度字段；解不开就原样转发，客户端自己按原编码处理
          if (decoded) {
            delete h2['content-encoding'];
            delete h2['content-length'];
            delete h2['transfer-encoding'];
          }
          try { res.writeHead(upRes.statusCode, h2); res.end(rbody); }
          catch { try { res.destroy(); } catch {} }
        });
      });
      up.on('timeout', () => { up.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })); });
      up.on('error', (e) => {
        if (DEBUG()) dbg('up-error', host + ' ' + ((e && e.code) || '') + ' ' + ((e && e.message) || ''));
        fail(e && e.code === 'ETIMEDOUT' ? 504 : 502);
      });
      res.on('close', () => { if (!res.writableEnded && !settled) { settled = true; try { up.destroy(); } catch {} } });
      up.end(body);
    });
  }

  // 普通 HTTP 请求（非 CONNECT）：一律转发到真实上游，不做 MITM
  handlePlain(req, res) {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, note: 'yyj-extractor proxy alive' }));
      return;
    }
    this.emit('plain', target.host);
    const isHttps = target.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers = Object.assign({}, req.headers);
    delete headers['proxy-connection'];
    headers.host = target.host;
    const upOpts = this.upstream ? {
      host: this.upstream.split(':')[0],
      port: Number(this.upstream.split(':')[1]),
      path: target.href,
      method: req.method,
      headers,
      timeout: this.upstreamTimeoutMs,
    } : {
      host: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers,
      timeout: this.upstreamTimeoutMs,
      rejectUnauthorized: this.rejectUnauthorized,
    };
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) { try { res.writeHead(502); res.end('proxy upstream error'); } catch {} }
      else { try { res.destroy(); } catch {} }
    };
    const up = mod.request(upOpts, (upRes) => {
      const rc = [];
      upRes.on('data', (c) => rc.push(c));
      upRes.on('error', fail);
      upRes.on('end', () => {
        if (settled) return;
        settled = true;
        const raw = Buffer.concat(rc);
        const { body: rbody, decoded } = decodeBody(raw, upRes.headers['content-encoding']);
        const h2 = Object.assign({}, upRes.headers);
        if (decoded) {
          delete h2['content-encoding'];
          delete h2['content-length'];
          delete h2['transfer-encoding'];
        }
        try { res.writeHead(upRes.statusCode, h2); res.end(rbody); }
        catch { try { res.destroy(); } catch {} }
      });
    });
    up.on('timeout', () => { up.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })); });
    up.on('error', fail);
    res.on('close', () => { if (!res.writableEnded && !settled) { settled = true; try { up.destroy(); } catch {} } });
    req.on('error', () => { try { up.destroy(); } catch {} });
    req.pipe(up);
  }

  parseToken(txt) {
    try {
      const o = JSON.parse(txt);
      const t = o && o.data && o.data.access_token;
      if (t) return t;
    } catch {}
    const m = /"access_token"\s*:\s*"([^"]+)"/.exec(txt);
    return m ? m[1] : null;
  }

  stop() {
    for (const s of this.sockets) { try { s.destroy(); } catch {} }
    this.sockets.clear();
    if (this.inner) { try { this.inner.close(); } catch {} this.inner = null; }
    if (this.server) {
      const s = this.server;
      this.server = null;
      try { s.close(); } catch {}
    }
    this.certs = {};
  }
}
