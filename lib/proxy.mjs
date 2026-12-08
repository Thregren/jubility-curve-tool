// MITM 代理：只拦截 wahlap.net，其余流量直通（CONNECT 隧道）
// 职责：从 get_access_token 响应里抠出 access_token，回调给抓取器
// 证书由调用方用 certDir 指过来；根证书是否已装进系统由 fetch.mjs 负责检查与补齐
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
for (const h of String(process.env.YYJ_INTERCEPT || '').split(',').map((x) => x.trim()).filter(Boolean)) {
  addIntercept(h);
}
export function intercepted(host) {
  if (INTERCEPT.has(host)) return true;
  return INTERCEPT_SUFFIX.some((suf) => host.endsWith(suf));
}

// 有的客户端会带 Accept-Encoding: gzip/br。原版直接把原始字节当文本找 access_token，
// 压缩过的响应就永远匹配不上（表现为 roleid 抓到了、token 一直等不到）。
// 这里统一解压后再找，并把解压后的内容转发给客户端（content-encoding 本来就被剥掉了）。
function decodeBody(buf, encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  if (!e || e === 'identity') return buf;
  try {
    if (e.includes('br')) return zlib.brotliDecompressSync(buf);
    if (e.includes('gzip')) return zlib.gunzipSync(buf);
    if (e.includes('deflate')) return zlib.inflateSync(buf);
  } catch {}
  return buf;
}

const DEBUG = () => !!process.env.YYJ_DEBUG;
function dbg(tag, text) {
  if (DEBUG()) process.stderr.write('[mitm] ' + tag + ' ' + text + '\n');
}

export class MitmProxy extends EventEmitter {
  constructor(opts) {
    super();
    this.port = opts.port || 8899;
    this.certDir = opts.certDir;
    this.server = null;
    this.sockets = new Set();
    this.certs = {};
    // 上游代理（如 clash 127.0.0.1:7897）：非目标域名的流量转给它，
    // 这样系统代理指向本机 8899 时，其它网站照常走 clash 不会被打断。
    this.upstream = opts.upstream || null; // 'host:port'
  }

  // 通过上游代理建立隧道
  connectViaUpstream(host, port, clientSocket, head) {
    const [uh, up] = this.upstream.split(':');
    const s = net.connect(Number(up), uh, () => {
      s.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n');
      if (head && head.length) s.write(head);
      const onData = (d) => {
        const idx = d.indexOf('\r\n\r\n');
        if (idx === -1) return;
        s.removeListener('data', onData);
        const rest = d.slice(idx + 4);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) s.unshift(rest);
        s.pipe(clientSocket); clientSocket.pipe(s);
      };
      s.on('data', onData);
    });
    s.on('error', () => { try { clientSocket.destroy(); } catch {} });
    clientSocket.on('error', () => { try { s.destroy(); } catch {} });
  }

  // 证书来源优先级：①内存注入（exe 内嵌） ②certDir 目录（开发期）
  loadCert(host) {
    if (this.certs[host] !== undefined) return this.certs[host];
    if (this.certDir && typeof this.certDir === 'object' && this.certDir[host]) {
      const c = this.certDir[host];
      this.certs[host] = (c.crt && c.key) ? { cert: c.crt, key: c.key } : null;
      return this.certs[host];
    }
    if (typeof this.certDir === 'string') {
      const crt = path.join(this.certDir, host + '.crt');
      const key = path.join(this.certDir, host + '.key');
      this.certs[host] = (fs.existsSync(crt) && fs.existsSync(key))
        ? { cert: fs.readFileSync(crt), key: fs.readFileSync(key) }
        : null;
      return this.certs[host];
    }
    this.certs[host] = null;
    return null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handlePlain(req, res));
      this.server.on('connect', (req, socket, head) => this.handleConnect(req, socket, head));
      this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
      this.server.on('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => resolve(this.port));
    });
  }

  handleConnect(req, clientSocket, head) {
    const [host, portStr] = String(req.url).split(':');
    const port = Number(portStr) || 443;
    this.emit('connect', host);
    // 诊断：把每个 CONNECT 目标打到 stderr，便于判断小程序是否真的走代理
    if (process.env.YYJ_DEBUG) process.stderr.write('[connect] ' + host + ':' + port + '\n');
    if (!intercepted(host)) {
      if (this.upstream) { this.connectViaUpstream(host, port, clientSocket, head); return; }
      const upstream = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(clientSocket); clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      return;
    }
    const c = this.loadCert(host);
    if (!c) {
      // 没证书就按非拦截域名直通：看不见内容，但绝不把 App 弄挂
      if (process.env.YYJ_DEBUG) process.stderr.write('[tunnel] 无证书，直通 ' + host + ':' + port + '\n');
      this.emit('nocert', host);
      if (this.upstream) { this.connectViaUpstream(host, port, clientSocket, head); return; }
      const up2 = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up2.write(head);
        up2.pipe(clientSocket); clientSocket.pipe(up2);
      });
      up2.on('error', () => { try { clientSocket.destroy(); } catch {} });
      clientSocket.on('error', () => { try { up2.destroy(); } catch {} });
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true, secureContext: tls.createSecureContext({ cert: c.cert, key: c.key }),
    });
    tlsSocket.on('secure', () => {
      const inner = http.createServer((ireq, ires) => this.handleInner(host, port, ireq, ires));
      inner.on('clientError', () => tlsSocket.destroy());
      inner.emit('connection', tlsSocket);
    });
    tlsSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => tlsSocket.destroy());
  }

  handleInner(host, port, req, res) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      // 请求体里就带 roleid（音游街每个接口都有），比从响应里猜更可靠：先存一份
      const reqTxt = body.toString('utf8');
      if (DEBUG()) {
        const act = /"action"\s*:\s*"([^"]+)"/.exec(reqTxt);
        dbg('req', req.method + ' ' + req.url + ' action=' + (act ? act[1] : '-') + ' len=' + body.length +
          ' body=' + JSON.stringify(reqTxt.slice(0, 160)));
      }
      const rid = /"roleid"\s*:\s*"?([0-9]+)/.exec(reqTxt);
      if (rid) this.emit('roleid', rid[1]);
      const headers = Object.assign({}, req.headers);
      delete headers['proxy-connection'];
      headers['content-length'] = String(body.length);
      headers['host'] = host;
      const up = https.request({ host, port, path: req.url, method: req.method, headers }, (upRes) => {
        const rc = [];
        upRes.on('data', (c) => rc.push(c));
        upRes.on('end', () => {
          const raw = Buffer.concat(rc);
          const rbody = decodeBody(raw, upRes.headers['content-encoding']);
          const txt = rbody.toString('utf8');
          if (DEBUG()) dbg('res', upRes.statusCode + ' enc=' + (upRes.headers['content-encoding'] || '-') +
            ' raw=' + raw.length + ' dec=' + rbody.length + ' head=' + JSON.stringify(txt.slice(0, 200)));
          if (txt.includes('access_token')) this.emit('token', this.parseToken(txt));
          // reqBody/action/reqHeaders 一并抛出去：截包工具要靠它把「请求动作」和「响应正文」对上
          this.emit('body', {
            host, url: req.url, method: req.method, status: upRes.statusCode, text: txt,
            contentType: String(upRes.headers['content-type'] || ''),
            reqBody: reqTxt, action: (/"?action"?\s*:\s*"([^"]+)"/.exec(reqTxt) || [])[1] || '',
            reqHeaders: headers,
          });
          // 有的接口 roleid 只出现在响应里（player_info 等），一并兜住
          const rr = /"roleid"\s*:\s*"?([0-9]+)/.exec(txt);
          if (rr) this.emit('roleid', rr[1]);
          const h2 = Object.assign({}, upRes.headers);
          delete h2['content-encoding'];
          delete h2['content-length'];
          delete h2['transfer-encoding'];
          res.writeHead(upRes.statusCode, h2);
          res.end(rbody);
        });
      });
      up.on('error', (e) => { try { res.writeHead(502); res.end('proxy upstream error'); } catch {} });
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
    const up = mod.request(this.upstream ? {
      host: this.upstream.split(':')[0],
      port: Number(this.upstream.split(':')[1]),
      path: target.href,
      method: req.method,
      headers,
    } : {
      host: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers,
    }, (upRes) => {
      const rc = [];
      upRes.on('data', (c) => rc.push(c));
      upRes.on('end', () => {
        const rbody = decodeBody(Buffer.concat(rc), upRes.headers['content-encoding']);
        const h2 = Object.assign({}, upRes.headers);
        delete h2['content-encoding'];
        delete h2['content-length'];
        delete h2['transfer-encoding'];
        try { res.writeHead(upRes.statusCode, h2); res.end(rbody); }
        catch { try { res.destroy(); } catch {} }
      });
    });
    up.on('error', () => { try { res.writeHead(502); res.end('proxy upstream error'); } catch {} });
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
    if (this.server) this.server.close();
  }
}
