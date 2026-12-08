// 封面缓存（lib/covers.mjs）的单元测试。
//
// 不碰真网络：下载路径打的是 127.0.0.1 上的临时 HTTP 服务（用例自带 PNG 素材），
// 失败/重试/跳过都在本机闭环。缩略图用的是系统后端（darwin sips / win32 PowerShell /
// magick·convert），后端不在就 expect 对应行为。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  COVER_DIR, appendCaptureLine, coverIndex, loadThumbs, makeThumb, readManifest, readPics, syncCovers,
  thumbPath,
} from '../lib/covers.mjs';

// ---------------------------------------------------------------- 测试素材（手搓 PNG）

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([len, typed, crc]);
}

// 噪声图：deflate 压不动，保证文件 > 2KB（syncCovers 的「已有原图」门槛）
function noisePng(width, height, seed = 1) {
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s & 0xff;
  };
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < stride; x++) raw[y * (stride + 1) + 1 + x] = rnd();
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_160x90 = noisePng(160, 90, 7);

function jpegSize(buf) {
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (m === 0xd9 || m === 0xda) break;
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    }
    i += 2 + len;
  }
  throw new Error('找不到 JPEG SOF 段');
}

// ---------------------------------------------------------------- 临时目录 / 本地服务

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-covers-test-'));
  t.after(() => {
    assert.ok(dir.includes('yyj-covers-test-'), '拒绝删除非测试目录：' + dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function startServer(t) {
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    const n = (hits.get(p) || 0) + 1;
    hits.set(p, n);
    if (p === '/a.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_160x90);
      return;
    }
    if (p === '/flaky.png') {
      if (n <= 2) { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_160x90);
      return;
    }
    if (p === '/notimage.png') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>CDN 错误页</html>');
      return;
    }
    if (p === '/die.png') {
      // 第一次给图，之后就挂——用来测「--force 刷新失败继续用旧图」
      if (n === 1) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_160x90);
        return;
      }
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { base: 'http://127.0.0.1:' + port, hits };
}

const FAST_RETRY = [5, 5, 5];

// ---------------------------------------------------------------- makeThumb

test('makeThumb：长边缩到 96px 的 JPEG（q80），返回 {ok,bytes,how}', async (t) => {
  const dir = tmpDir(t);
  const src = path.join(dir, 'src.png');
  const dst = path.join(dir, 'out.jpg');
  fs.writeFileSync(src, PNG_160x90);

  const r = await makeThumb(src, dst);
  const backends = ['sips', 'powershell', 'magick', 'convert'];
  assert.equal(r.ok, true, '缩略图后端一个都没成功：' + JSON.stringify(r));
  assert.ok(backends.includes(r.how), '未知后端：' + r.how);
  if (process.platform === 'darwin') assert.equal(r.how, 'sips');
  if (process.platform === 'win32') assert.equal(r.how, 'powershell');

  const buf = fs.readFileSync(dst);
  assert.deepEqual(jpegSize(buf), { w: 96, h: 54 });   // 160×90 等比缩到长边 96
  assert.equal(r.bytes, buf.length);
  assert.equal(r.w, 96);
  assert.equal(r.h, 54);
  assert.equal(r.fmt, 'jpeg');
  assert.ok(buf.length < 16 * 1024, '缩略图应该很小，实际 ' + buf.length + ' 字节');
});

test('makeThumb：源文件不存在时 ok:false 而不是抛异常', async (t) => {
  const dir = tmpDir(t);
  const r = await makeThumb(path.join(dir, 'nope.png'), path.join(dir, 'x.jpg'));
  assert.equal(r.ok, false);
  assert.equal(r.err, 'src-missing');
  assert.equal(r.bytes, 0);
  assert.equal(fs.existsSync(path.join(dir, 'x.jpg')), false);
});

test('thumbPath 指向 thumb/<sid>.jpg', () => {
  assert.equal(thumbPath('10000036'), path.join(COVER_DIR, 'thumb', '10000036.jpg'));
});

// ---------------------------------------------------------------- syncCovers

test('syncCovers：下载 + 缩略图 + 清单（失败条目也进清单）', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 1: srv.base + '/a.png', 2: '', 3: 'not-a-url' };

  const r = await syncCovers({ pics, sids: ['4'], dir, concurrency: 3, retryDelays: FAST_RETRY });
  assert.equal(r.ok, 1);
  assert.equal(r.failed, 3);
  assert.equal(r.skipped, 0);
  assert.equal(r.downloaded, 1);
  assert.equal(r.thumbs, 1);
  assert.ok(r.bytes > 2048, '下载字节数应该 > 2KB，实际 ' + r.bytes);
  assert.deepEqual(r.missing.slice().sort(), ['2', '3', '4']);
  assert.equal(srv.hits.get('/a.png'), 1);
  assert.equal(fs.existsSync(path.join(dir, 'placeholder.png')), false, '不该再生成 placeholder.png');

  // 磁盘上的文件
  assert.ok(fs.existsSync(path.join(dir, 'by-id', '1.png')));
  assert.ok(fs.existsSync(path.join(dir, 'thumb', '1.jpg')));
  assert.equal(fs.existsSync(path.join(dir, 'thumb', '2.jpg')), false);

  // manifest：契约 §2.2 的字段，失败的也在
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(man.length, 4);
  const e1 = man.find((e) => e.sid === '1');
  assert.equal(e1.ok, true);
  assert.equal(e1.err, null);
  assert.equal(e1.file, 'by-id/1.png');
  assert.equal(e1.thumb, 'thumb/1.jpg');
  assert.match(e1.sha1, /^[0-9a-f]{40}$/);
  assert.ok(e1.fetchedAt && !Number.isNaN(Date.parse(e1.fetchedAt)));
  assert.equal(e1.source, 'detail');
  assert.ok(e1.bytes > 2048);
  for (const sid of ['2', '3', '4']) {
    const e = man.find((x) => x.sid === sid);
    assert.equal(e.ok, false);
    assert.equal(e.thumb, null);
    assert.equal(e.file, null);
  }
  assert.equal(man.find((e) => e.sid === '2').err, 'no-pic');
  assert.equal(man.find((e) => e.sid === '3').err, 'bad-pic');
  assert.equal(man.find((e) => e.sid === '4').err, 'no-pic');

  // readManifest → Map
  const mp = readManifest(dir);
  assert.equal(mp.size, 4);
  assert.equal(mp.get('1').sha1, e1.sha1);

  // thumbs.json
  const thumbs = JSON.parse(fs.readFileSync(path.join(dir, 'thumbs.json'), 'utf8'));
  assert.equal(thumbs.length, 1);
  assert.deepEqual(thumbs[0], {
    sid: '1',
    file: 'thumb/1.jpg',
    bytes: fs.statSync(path.join(dir, 'thumb', '1.jpg')).size,
    w: 96,
    h: 54,
    fmt: 'jpeg',
    at: thumbs[0].at,
  });
  assert.ok(!Number.isNaN(Date.parse(thumbs[0].at)));
});

test('syncCovers：二次运行全部 skipped，不再打网络', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 1: srv.base + '/a.png', 2: '', 3: 'not-a-url' };

  const r1 = await syncCovers({ pics, sids: ['4'], dir, concurrency: 2, retryDelays: FAST_RETRY });
  assert.equal(r1.downloaded, 1);
  const man1 = readManifest(dir);
  const fetchedAt = man1.get('1').fetchedAt;
  const sha1 = man1.get('1').sha1;

  const r2 = await syncCovers({ pics, sids: ['4'], dir, concurrency: 2, retryDelays: FAST_RETRY });
  assert.equal(r2.skipped, 1);
  assert.equal(r2.downloaded, 0);
  assert.equal(r2.bytes, 0);
  assert.equal(r2.thumbs, 0);
  assert.equal(srv.hits.get('/a.png'), 1, '命中缓存不该再请求');

  // 跳过时元数据沿用，不重算
  const man2 = readManifest(dir);
  assert.equal(man2.get('1').fetchedAt, fetchedAt);
  assert.equal(man2.get('1').sha1, sha1);
  assert.equal(man2.get('1').source, 'cache');
});

test('syncCovers：force 会重下原图并重出缩略图', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 1: srv.base + '/a.png' };

  await syncCovers({ pics, dir, retryDelays: FAST_RETRY });
  const r = await syncCovers({ pics, dir, force: true, retryDelays: FAST_RETRY });
  assert.equal(r.downloaded, 1);
  assert.equal(r.thumbs, 1);
  assert.equal(srv.hits.get('/a.png'), 2);
});

test('syncCovers：force 刷新失败时继续用旧图（不让报告整片空白）', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 5: srv.base + '/die.png' };

  const r1 = await syncCovers({ pics, dir, retryDelays: FAST_RETRY });
  assert.equal(r1.ok, 1);
  const r2 = await syncCovers({ pics, dir, force: true, retryDelays: FAST_RETRY });
  assert.equal(r2.ok, 1);
  assert.equal(r2.failed, 0);
  const e = readManifest(dir).get('5');
  assert.equal(e.ok, true);
  assert.equal(e.source, 'cache');
  assert.match(e.err, /refresh-failed/);
  assert.equal(e.thumb, 'thumb/5.jpg');
  assert.ok(fs.existsSync(path.join(dir, 'by-id', '5.png')));
});

test('syncCovers：500 之后重试成功（重试 3 次，指数退避）', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const r = await syncCovers({ pics: { 9: srv.base + '/flaky.png' }, dir, retryDelays: FAST_RETRY });
  assert.equal(r.ok, 1);
  assert.equal(r.downloaded, 1);
  assert.equal(srv.hits.get('/flaky.png'), 3, '两次 500 + 一次成功');
  assert.equal(readManifest(dir).get('9').source, 'detail');
});

test('syncCovers：返回 HTML 错误页不写入缓存，最终失败但流程不断', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const r = await syncCovers({ pics: { 9: srv.base + '/notimage.png' }, dir, retryDelays: FAST_RETRY });
  assert.equal(r.failed, 1);
  assert.equal(r.ok, 0);
  assert.equal(srv.hits.get('/notimage.png'), 4, '首次 + 3 次重试');
  assert.equal(fs.existsSync(path.join(dir, 'by-id', '9.png')), false);
  const e = readManifest(dir).get('9');
  assert.equal(e.ok, false);
  assert.match(e.err, /NOT_IMAGE/);
});

test('syncCovers：非法地址不重试、不发请求', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const r = await syncCovers({ pics: { 9: 'ftp://example.com/x.png' }, dir, retryDelays: FAST_RETRY });
  assert.equal(r.failed, 1);
  assert.equal(srv.hits.size, 0);
  assert.equal(readManifest(dir).get('9').err, 'bad-pic');
});

test('syncCovers：pics 的来源优先于 pics.json 的 harvest 缓存', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  fs.writeFileSync(path.join(dir, 'pics.json'), JSON.stringify({ 1: { pic: srv.base + '/harvest.png' } }));
  // pics 和 sids 都指向同一首：后加的 sids 不能把 source 从 detail 改成 harvest
  const r = await syncCovers({ pics: { 1: srv.base + '/a.png' }, sids: ['1'], dir, retryDelays: FAST_RETRY });
  assert.equal(r.ok, 1);
  const e = readManifest(dir).get('1');
  assert.equal(e.source, 'detail');
  assert.equal(e.pic, srv.base + '/a.png');
  assert.equal(srv.hits.get('/a.png'), 1);
  assert.equal(srv.hits.get('/harvest.png'), undefined);
});

test('syncCovers：manifest 合并，后续小范围同步不丢已有条目', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  await syncCovers({ pics: { 1: srv.base + '/a.png' }, dir, retryDelays: FAST_RETRY });
  const r2 = await syncCovers({ sids: ['2'], dir });
  assert.equal(r2.failed, 1);
  const man = readManifest(dir);
  assert.equal(man.size, 2);
  assert.equal(man.get('1').ok, true);
  assert.equal(man.get('1').thumb, 'thumb/1.jpg');
  assert.equal(man.get('2').err, 'no-pic');
});

test('syncCovers：thumbsOnly 只补缩略图，不下载原图', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  fs.mkdirSync(path.join(dir, 'by-id'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'by-id', '7.png'), PNG_160x90);   // 预置原图

  const pics = { 7: srv.base + '/a.png', 8: srv.base + '/a.png' };
  const r = await syncCovers({ pics, dir, thumbsOnly: true });
  assert.equal(r.downloaded, 0);
  assert.equal(r.ok, 1);
  assert.equal(r.failed, 1);          // 8 没有原图
  assert.equal(r.thumbs, 1);
  assert.equal(srv.hits.size, 0, 'thumbsOnly 不该下载');
  assert.ok(fs.existsSync(path.join(dir, 'thumb', '7.jpg')));
  assert.equal(readManifest(dir).get('8').err, 'no-file');

  const r2 = await syncCovers({ pics, dir, thumbsOnly: true });
  assert.equal(r2.thumbs, 0, '缩略图比原图新就跳过');
  assert.equal(readManifest(dir).get('7').thumb, 'thumb/7.jpg');
});

test('syncCovers：没有任何来源时抛错', async () => {
  await assert.rejects(() => syncCovers({}), /pics 或 sids/);
});

// ---------------------------------------------------------------- loadThumbs / coverIndex

test('loadThumbs：返回 data URI（JPEG）、按 maxBytes 过滤、进程内缓存', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 1: srv.base + '/a.png', 2: '' };
  await syncCovers({ pics, dir, retryDelays: FAST_RETRY });

  const lt = loadThumbs({ dir });
  assert.equal(lt.bySid.size, 1);
  const one = lt.bySid.get('1');
  assert.match(one.uri, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
  assert.ok(one.bytes > 0);
  assert.equal(one.w, 96);
  assert.equal(one.h, 54);
  assert.equal(lt.totalBytes, one.bytes);
  // thumbs.json 里只有成功条目，所以 missing 为空（没有缩略图的曲目在 manifest 里看 thumb:null）
  assert.deepEqual(lt.missing, []);
  assert.equal(loadThumbs({ dir }), lt, '重复调用应该命中缓存');

  // 超过 maxBytes → 进 missing
  const tiny = loadThumbs({ dir, maxBytes: 10 });
  assert.equal(tiny.bySid.size, 0);
  assert.deepEqual(tiny.missing, ['1']);

  // 文件被删 → 新 key 重新读盘后进 missing，不抛
  fs.unlinkSync(path.join(dir, 'thumb', '1.jpg'));
  const gone = loadThumbs({ dir, maxBytes: 1024 * 1024 });
  assert.equal(gone.bySid.size, 0);
  assert.deepEqual(gone.missing, ['1']);
});

test('loadThumbs：thumbs.json 丢了还能扫 thumb/ 目录', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  await syncCovers({ pics: { 1: srv.base + '/a.png' }, dir, retryDelays: FAST_RETRY });
  fs.unlinkSync(path.join(dir, 'thumbs.json'));
  const lt = loadThumbs({ dir, maxBytes: 64 * 1024 });
  assert.equal(lt.bySid.size, 1);
  assert.equal(lt.bySid.get('1').w, 96);
});

test('coverIndex：有缩略图的进 bySid，其余进 missing', async (t) => {
  const dir = tmpDir(t);
  const srv = await startServer(t);
  const pics = { 1: srv.base + '/a.png', 2: '' };
  await syncCovers({ pics, dir, retryDelays: FAST_RETRY });
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

  const idx = coverIndex(man, dir);
  assert.deepEqual(Object.keys(idx.bySid), ['1']);
  assert.equal(idx.bySid['1'].rel, 'thumb/1.jpg');
  assert.equal(idx.bySid['1'].thumb, path.join(dir, 'thumb', '1.jpg'));
  assert.equal(idx.bySid['1'].file, 'by-id/1.png');
  assert.deepEqual(idx.missing, ['2']);
});

// ---------------------------------------------------------------- 杂项

test('readPics：没有 pics.json 时返回空对象', (t) => {
  const dir = tmpDir(t);
  assert.deepEqual(readPics(dir), {});
  fs.writeFileSync(path.join(dir, 'pics.json'), JSON.stringify({ 1: { pic: 'https://x/y.png', name: 'n' } }));
  assert.equal(readPics(dir)['1'].pic, 'https://x/y.png');
});

test('readManifest：坏 JSON 不抛，返回空 Map', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{oops');
  assert.equal(readManifest(dir).size, 0);
});

test('appendCaptureLine：一行一条追加写，不覆盖已有内容', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'data', 'capture-harvest', '2026-12-08_12-30-00.ndjson');
  const n1 = appendCaptureLine(file, { url: 'https://a/1', status: 200, text: '{"a":1}' });
  const n2 = appendCaptureLine(file, { url: 'https://a/2', status: 500, text: 'oops' });
  assert.ok(n1 > 0);
  assert.ok(n2 > 0);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const a = JSON.parse(lines[0]);
  const b = JSON.parse(lines[1]);
  assert.equal(a.url, 'https://a/1');
  assert.equal(a.status, 200);
  assert.equal(a.text, '{"a":1}');
  assert.equal(b.url, 'https://a/2');
  assert.equal(b.status, 500);
});

test('不再导出 placeholderPath（占位图归报告侧 CSS）', async () => {
  const mod = await import('../lib/covers.mjs');
  assert.equal(mod.placeholderPath, undefined);
});
