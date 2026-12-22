// 谱面查看器上传模块：顺序/请求头/原始字节/重试/不重试的错误/本地格式与内容检查/头像转换。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  uploadSnapshot, validateRecords, validatePlayer, inspectPng, pngWithinLimits, prepareAvatarUpload,
  UploadError,
} from '../lib/uploader.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const TOKEN = 'tok-test-123456';
const PLAYER = { fetchedAt: '2026-12-20T00:00:00Z', normalized: { name: 'Tester', lv: 54, rating: 5300.9 } };

function validRecord(over = {}) {
  return {
    id: 1001, t: 1790000000, sid: '10000036', d: 2, lv: 8.0, rate: 93.5, sc: 950000, g: 7, rating: 72.3,
    name: 'bass 2 bass', title: 'bass 2 bass', artist: 'Ryu☆', pic: 'https://example.test/p.png',
    scope: 'pick', scopeNow: 'pick', scopeSrc: 'tag', notes: 500,
    jud: { p: 400, g: 80, gd: 15, po: 4, ms: 1 }, combo: 450, fast: 20, slow: 10, ex: 1200, marker: 2,
    radar: { chord: 50, handTrip: 10, hold: 20, notes: 60, peak: 70, slide: 30 },
    segments: 'A'.repeat(40), timing: [500, -1, 0, 1, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    exJud: { jp: 100, p: 300, g: 80, gd: 15, po: 4, ms: 1 },
    ...over,
  };
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
  return Buffer.concat([len, t, data, crc]);
}

function makePng(width, height, { animated = false, badIdat = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  const row = Buffer.alloc(1 + width * 4); // filter 0 + 全零像素
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)];
  if (animated) chunks.push(pngChunk('acTL', Buffer.alloc(8)));
  chunks.push(pngChunk('IDAT', badIdat ? Buffer.from('not-a-zlib-stream') : zlib.deflateSync(raw)));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-upload-test-'));
  const done = async () => {
    const abs = path.resolve(dir);
    const root = path.resolve(os.tmpdir()) + path.sep;
    if (abs.startsWith(root) && path.basename(abs).startsWith('yyj-upload-test-')) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
  };
  return Promise.resolve().then(() => fn(dir)).finally(done);
}

function writeSnapshot(dir, { records = [validRecord()], player = PLAYER, avatar = PNG_1X1 } = {}) {
  if (records !== null) fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify(records));
  if (player !== null) fs.writeFileSync(path.join(dir, 'player.json'), JSON.stringify(player));
  if (avatar !== null) fs.writeFileSync(path.join(dir, 'avatar.png'), avatar);
}

test('uploadSnapshot：按 records → player → avatar 顺序上传原始字节和正确请求头', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir);
    const calls = [];
    const events = [];
    const request = async (req) => {
      calls.push(req);
      if (req.filename === 'records.json') return { status: 200, headers: {}, text: '', json: { added: 2, duplicates: 1, changed: true } };
      return { status: 200, headers: {}, text: '', json: { saved: true } };
    };
    const res = await uploadSnapshot({
      stateDir: dir, token: TOKEN, request, log: () => {},
      onEvent: (type, data) => events.push([type, data]),
    });
    assert.deepEqual(calls.map((c) => c.filename), ['records.json', 'player.json', 'avatar.png']);
    assert.deepEqual(calls.map((c) => c.contentType), ['application/json', 'application/json', 'image/png']);
    assert.equal(calls[0].token, TOKEN);
    assert.equal(calls[0].timeoutMs, 150000);
    assert.deepEqual(calls[0].body, fs.readFileSync(path.join(dir, 'records.json')));
    assert.deepEqual(calls[1].body, fs.readFileSync(path.join(dir, 'player.json')));
    assert.deepEqual(calls[2].body, PNG_1X1);
    assert.match(res.summary, /records\.json：新增 2 条，重复 1 条，服务器已更新分析数据/);
    assert.match(res.summary, /player\.json：已保存/);
    assert.match(res.summary, /avatar\.png：已保存/);
    assert.ok(events.some(([t, d]) => t === 'start' && d.files.join(',') === 'records.json,player.json,avatar.png'));
    assert.ok(events.some(([t, d]) => t === 'done' && /avatar\.png/.test(d.summary)));
  });
});

test('uploadSnapshot：401 立即停止、不重试，并提示重新生成令牌', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir);
    let calls = 0;
    const slept = [];
    await assert.rejects(
      uploadSnapshot({
        stateDir: dir, token: TOKEN, log: () => {}, sleep: async (ms) => { slept.push(ms); },
        request: async () => { calls++; return { status: 401, headers: {}, text: '{"error":"bad token"}', json: { error: 'bad token' } }; },
      }),
      (e) => e instanceof UploadError && /401/.test(e.message) && /ub\.thregren\.world/.test(e.message) && /我的账号 → 外部工具上传/.test(e.message) && e.status === 401,
    );
    assert.equal(calls, 1, '401 不能重试，也不能继续传 player/avatar');
    assert.deepEqual(slept, []);
  });
});

test('uploadSnapshot：403 同样提示令牌失效并引导去网站重新生成', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir);
    let calls = 0;
    await assert.rejects(
      uploadSnapshot({
        stateDir: dir, token: TOKEN, log: () => {}, sleep: async () => {},
        request: async () => { calls++; return { status: 403, headers: {}, text: '', json: null }; },
      }),
      (e) => e instanceof UploadError && /403/.test(e.message) && /重新生成令牌/.test(e.message) && e.status === 403,
    );
    assert.equal(calls, 1);
  });
});

test('uploadSnapshot：503 按 Retry-After 退避一次后成功', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir, { player: null, avatar: null });
    const slept = [];
    const events = [];
    let calls = 0;
    const request = async () => {
      calls++;
      if (calls === 1) return { status: 503, headers: { 'retry-after': '2' }, text: 'busy', json: null };
      return { status: 200, headers: {}, text: '', json: { added: 1, duplicates: 0, changed: false } };
    };
    const res = await uploadSnapshot({
      stateDir: dir, token: TOKEN, request, log: () => {}, sleep: async (ms) => { slept.push(ms); },
      retryDelays: [50, 60], onEvent: (type, data) => events.push([type, data]),
    });
    assert.equal(calls, 2);
    assert.deepEqual(slept, [2000], '应优先遵循 Retry-After 而不是本地退避');
    assert.match(res.summary, /新增 1 条，重复 0 条/);
    assert.ok(events.some(([t, d]) => t === 'file' && d.state === 'retry' && d.status === 503));
    assert.ok(res.skipped.some((s) => /player\.json/.test(s)));
    assert.ok(res.skipped.some((s) => /没有头像/.test(s)), '没有玩家资料时头像也应跳过');
  });
});

test('uploadSnapshot：网络超时有限次数重试，用完后报错', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir, { player: null, avatar: null });
    const slept = [];
    let calls = 0;
    const request = async () => {
      calls++;
      const e = new Error('请求超时');
      e.code = 'ETIMEDOUT';
      throw e;
    };
    await assert.rejects(
      uploadSnapshot({
        stateDir: dir, token: TOKEN, request, log: () => {}, maxAttempts: 3, retryDelays: [10, 20],
        sleep: async (ms) => { slept.push(ms); },
      }),
      /上传 records\.json 失败（网络错误：请求超时）/,
    );
    assert.equal(calls, 3);
    assert.deepEqual(slept, [10, 20]);
  });
});

test('uploadSnapshot：400 这类内容错误不重试，并带出服务器错误说明', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir, { player: null, avatar: null });
    let calls = 0;
    await assert.rejects(
      uploadSnapshot({
        stateDir: dir, token: TOKEN, log: () => {}, sleep: async () => {},
        request: async () => { calls++; return { status: 400, headers: {}, text: '{"error":"bad record"}', json: { error: 'bad record' } }; },
      }),
      /服务器拒绝 records\.json（400，文件内容或上传顺序有误）：bad record/,
    );
    assert.equal(calls, 1);
  });
});

test('uploadSnapshot：坏 player.json 只跳过资料和头像，records 照常上传', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir, { player: { fetchedAt: 'x', normalized: {} }, avatar: PNG_1X1 });
    const called = [];
    const res = await uploadSnapshot({
      stateDir: dir, token: TOKEN, log: () => {},
      request: async (req) => { called.push(req.filename); return { status: 200, headers: {}, text: '', json: { added: 1, duplicates: 0, changed: false } }; },
    });
    assert.deepEqual(called, ['records.json']);
    assert.ok(res.skipped.some((s) => /player\.json 已跳过：player\.json 缺少 normalized\.name/.test(s)));
    assert.ok(res.skipped.some((s) => /玩家资料未上传，已跳过头像/.test(s)));
  });
});

test('uploadSnapshot：本地 records 内容不合格时一条请求都不发', async () => {
  await withDir(async (dir) => {
    writeSnapshot(dir, { records: [validRecord(), validRecord({ id: 1002, d: 4 })] });
    let calls = 0;
    await assert.rejects(
      uploadSnapshot({ stateDir: dir, token: TOKEN, request: async () => { calls++; return { status: 200, json: {} }; }, log: () => {} }),
      /records\.json 第 2 条：d 难度必须是 1（BASIC）、2（ADVANCED）或 3（EXTREME）/,
    );
    assert.equal(calls, 0, '本地校验失败不能发任何网络请求');
  });
});

test('validateRecords：拦下空壳/错误类型/越界字段，合法记录与零分记录放行', () => {
  const ok = (r) => validateRecords(Buffer.from(JSON.stringify([r])));
  assert.deepEqual(ok(validRecord()), { count: 1 });
  assert.deepEqual(ok(validRecord({ sc: 0, rate: 0, rating: 0, g: 1 })), { count: 1 }, '零分记录是合法快照记录（统计层单独计数）');
  assert.deepEqual(ok(validRecord({ extraUnknown: { anything: true } })), { count: 1 }, '额外未知字段应放行（前向兼容）');
  assert.throws(() => validateRecords(Buffer.from('[]')), /1–50000/);
  assert.throws(() => validateRecords(Buffer.from('{}')), /必须是记录数组/);
  assert.throws(() => validateRecords(Buffer.from('not json')), /不是合法 JSON/);
  assert.throws(() => ok({}), /第 1 条：id 必须是正整数或数字字符串/);
  assert.throws(() => ok(validRecord({ id: 0 })), /id 必须是正整数/);
  assert.throws(() => ok(validRecord({ t: 1 })), /t 必须是 Unix 秒时间戳/);
  assert.throws(() => ok(validRecord({ t: 1790000000.5 })), /t 必须是 Unix 秒时间戳/);
  assert.throws(() => ok(validRecord({ sid: 'abc' })), /sid 必须是纯数字的歌曲编号/);
  assert.throws(() => ok(validRecord({ sid: '' })), /sid 必须是纯数字的歌曲编号/);
  assert.throws(() => ok(validRecord({ d: 0 })), /d 难度必须是/);
  assert.throws(() => ok(validRecord({ lv: 0 })), /lv 定数必须是/);
  assert.throws(() => ok(validRecord({ lv: '8.0' })), /lv 定数必须是/);
  assert.throws(() => ok(validRecord({ sc: 1000001 })), /sc 分数必须是 0–1000000/);
  assert.throws(() => ok(validRecord({ sc: -1 })), /sc 分数必须是 0–1000000/);
  assert.throws(() => ok(validRecord({ rate: 250 })), /rate 达成率必须是 0–200/);
  assert.throws(() => ok(validRecord({ rating: -1 })), /rating 单曲值必须是/);
  assert.throws(() => ok(validRecord({ g: 10 })), /g 评级必须是 1–9/);
  assert.throws(() => ok(validRecord({ scope: 'unknown' })), /scope 只能是 common 或 pick/);
  assert.throws(() => ok(validRecord({ scopeSrc: 'x' })), /scopeSrc 只能是/);
  assert.throws(() => ok(validRecord({ fc: 2 })), /fc 只能是 0 或 1/);
  assert.throws(() => ok(validRecord({ jud: { p: 500, g: 1, gd: 0, po: 0, ms: 0 } })), /判定之和（501）超过 notes（500）/);
  assert.throws(() => ok(validRecord({ jud: { p: -1, g: 0, gd: 0, po: 0, ms: 0 } })), /jud\.p 必须是非负整数/);
  assert.throws(() => ok(validRecord({ combo: 501 })), /combo 不能超过 notes/);
  assert.throws(() => ok(validRecord({ fast: 400, slow: 200 })), /fast \+ slow 不能超过 notes/);
  assert.throws(() => ok(validRecord({ segments: 'short' })), /segments 必须是 40 位/);
  assert.throws(() => ok(validRecord({ timing: ['x'] })), /timing 必须是数字数组/);
  assert.throws(() => ok(validRecord({ err: 99999 })), /err 判定偏差/);
  assert.throws(() => ok([validRecord()]), /必须是 JSON 对象/);
  const big = Buffer.from(JSON.stringify([validRecord({ pad: 'x'.repeat(128 * 1024) })]));
  assert.throws(() => validateRecords(big), /第 1 条超过 128 KiB/);
});

test('validatePlayer：检查 normalized.name、快照时间与数值字段', () => {
  assert.deepEqual(validatePlayer(Buffer.from(JSON.stringify(PLAYER))), { name: 'Tester' });
  assert.deepEqual(validatePlayer(Buffer.from(JSON.stringify({ at: '2026-12-20T00:00:00Z', normalized: { name: 'A' } }))), { name: 'A' });
  assert.throws(() => validatePlayer(Buffer.from('[]')), /必须是 JSON 对象/);
  assert.throws(() => validatePlayer(Buffer.from(JSON.stringify({ fetchedAt: 'x', normalized: {} }))), /缺少 normalized\.name/);
  assert.throws(() => validatePlayer(Buffer.from(JSON.stringify({ normalized: { name: 'A' } }))), /缺少快照时间/);
  assert.throws(() => validatePlayer(Buffer.from(JSON.stringify({ fetchedAt: 'not-a-date', normalized: { name: 'A' } }))), /不是可解析的日期/);
  assert.throws(() => validatePlayer(Buffer.from(JSON.stringify({ fetchedAt: '2026-12-20T00:00:00Z', normalized: { name: 'A', rating: -1 } }))), /rating 必须是非负数字/);
  assert.throws(() => validatePlayer(Buffer.from(JSON.stringify({ fetchedAt: '2026-12-20T00:00:00Z', normalized: { name: 'A', grades: 'x' } }))), /grades 必须是数组/);
  assert.throws(() => validatePlayer(Buffer.from('x'.repeat(1024 * 1024 + 1))), /超过 1 MiB/);
});

test('inspectPng：校验签名/IHDR/CRC/IDAT 解压与限制；坏 PNG、APNG、超限都能识别', () => {
  const info = inspectPng(PNG_1X1);
  assert.ok(info);
  assert.equal(info.width, 1);
  assert.equal(info.height, 1);
  assert.equal(info.animated, false);
  assert.equal(info.bytes, PNG_1X1.length);
  assert.equal(pngWithinLimits(info), true);

  const generated = makePng(2, 2);
  assert.equal(pngWithinLimits(inspectPng(generated)), true);
  assert.equal(inspectPng(makePng(2, 2, { animated: true })).animated, true, 'APNG 应标记 animated');
  assert.equal(pngWithinLimits(inspectPng(makePng(2, 2, { animated: true }))), false);
  const wide = inspectPng(makePng(5000, 10));
  assert.equal(wide.width, 5000);
  assert.equal(pngWithinLimits(wide), false, '最长边超过 4096 不合规');

  assert.equal(inspectPng(Buffer.from('not a png')), null);
  assert.equal(inspectPng(makePng(2, 2, { badIdat: true })), null, 'IDAT 解压失败应判为坏 PNG');
  const corrupt = Buffer.from(makePng(2, 2));
  corrupt[corrupt.length - 20] ^= 0xff; // 改坏 IDAT 附近字节，CRC 对不上
  assert.equal(inspectPng(corrupt), null, 'CRC 错误应判为坏 PNG');
  const truncated = makePng(2, 2).subarray(0, 30);
  assert.equal(inspectPng(truncated), null);
});

test('prepareAvatarUpload：合规 PNG 原样上传，不合规的用系统工具转 PNG，失败返回 null', async () => {
  await withDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'avatar.png'), PNG_1X1);
    const direct = prepareAvatarUpload(dir);
    assert.deepEqual(direct.body, PNG_1X1);
    direct.cleanup();
    // 超限（5000×10）：需要转换
    fs.writeFileSync(path.join(dir, 'avatar.png'), makePng(5000, 10));

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-upload-test-jpg-'));
    try {
      fs.writeFileSync(path.join(dir2, 'avatar.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]));
      const calls = [];
      const run = (cmd, args) => {
        calls.push([cmd, args]);
        const i = args.indexOf('--out');
        if (i >= 0) fs.writeFileSync(args[i + 1], PNG_1X1);
        return { status: 0 };
      };
      const got = prepareAvatarUpload(dir2, { platform: 'darwin', spawn: run });
      assert.ok(got && Buffer.isBuffer(got.body));
      assert.deepEqual(got.body, PNG_1X1);
      assert.equal(calls[0][0], '/usr/bin/sips');
      assert.ok(calls[0][1].includes('512'));
      const outFile = calls[0][1][calls[0][1].indexOf('--out') + 1];
      got.cleanup();
      assert.equal(fs.existsSync(path.dirname(outFile)), false, '临时转换目录应被清理');
      fs.rmSync(path.join(dir2, 'avatar.jpg'), { force: true });
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // 转换工具失败（没产出文件）→ 返回 null，由 uploadSnapshot 跳过
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-upload-test-fail-'));
    try {
      fs.writeFileSync(path.join(dir3, 'avatar.webp'), Buffer.from('RIFFxxxxWEBP'));
      assert.equal(prepareAvatarUpload(dir3, { platform: 'darwin', spawn: () => ({ status: 1 }) }), null);
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- 新版单文件 bundle / 多角色

import { splitRecordBatches } from '../lib/uploader.mjs';
import { buildPlayerSnapshot } from '../lib/bundle.mjs';

function specRec(over = {}) {
  return { id: '12345678901234567890', t: 1797811200, sid: '40000045', d: 3, lv: 10.5, sc: 982345, g: 8, rate: 98.4, title: '示例歌曲', artist: '示例艺术家', ...over };
}

function writeProfileBundle(stateDir, roleid, { name, records, avatar = true, fetchedAt = '2026-12-20T12:00:00Z' }) {
  const dir = path.join(stateDir, 'profiles', 'wahlap', roleid);
  fs.mkdirSync(dir, { recursive: true });
  const bundle = {
    format: 'yyj-jubeat-bundle', version: 1, source: 'wahlap', roleid,
    fetchedAt, exportedAt: fetchedAt,
    player: buildPlayerSnapshot({ name, lv: 54, rating: 5300.9 }, fetchedAt),
    ...(avatar ? { avatarPngBase64: PNG_1X1.toString('base64') } : {}),
    records,
  };
  fs.writeFileSync(path.join(dir, 'yyj-jubeat-' + roleid + '.json'), JSON.stringify(bundle));
  return path.join(dir, 'yyj-jubeat-' + roleid + '.json');
}

test('uploadSnapshot：自动读取 active 角色的单文件 bundle，拆成 records/player/avatar 上传', async () => {
  await withDir(async (dir) => {
    writeProfileBundle(dir, '1001', { name: 'Alice', records: [specRec(), specRec({ id: '12345678901234567891', sc: 0, g: 1, rate: 0 })] });
    fs.writeFileSync(path.join(dir, 'profiles', 'wahlap', 'active.json'), JSON.stringify({ source: 'wahlap', roleid: '1001' }));
    const calls = [];
    const res = await uploadSnapshot({
      stateDir: dir, token: TOKEN, log: () => {},
      request: async (req) => {
        calls.push(req);
        if (req.filename === 'records.json') {
          const arr = JSON.parse(req.body.toString('utf8'));
          assert.equal(arr.length, 2);
          return { status: 200, headers: {}, json: { added: arr.length, duplicates: 0, changed: false } };
        }
        return { status: 200, headers: {}, json: { saved: true } };
      },
    });
    assert.deepEqual(calls.map((c) => c.filename), ['records.json', 'player.json', 'avatar.png']);
    assert.deepEqual(JSON.parse(calls[1].body.toString()).normalized, { name: 'Alice', lv: 54, rating: 5300.9 });
    assert.equal(JSON.parse(calls[1].body.toString()).fetchedAt, '2026-12-20T12:00:00.000Z');
    assert.deepEqual(calls[2].body, PNG_1X1);
    assert.equal(res.roleid, '1001');
    assert.match(res.summary, /records\.json：新增 2 条/);
  });
});

test('多玩家隔离：两个角色的 bundle 互不覆盖，按 active / roleid 选择上传对应玩家', async () => {
  await withDir(async (dir) => {
    writeProfileBundle(dir, '1001', { name: 'Alice', records: [specRec({ id: '1', sid: 'alice' })] });
    writeProfileBundle(dir, '2002', { name: 'Bob', records: [specRec({ id: '2', sid: 'bob' })] });
    const activeFile = path.join(dir, 'profiles', 'wahlap', 'active.json');
    fs.writeFileSync(activeFile, JSON.stringify({ source: 'wahlap', roleid: '1001' }));

    const sent = [];
    const request = async (req) => {
      if (req.filename === 'records.json') sent.push(JSON.parse(req.body.toString()).map((r) => r.sid));
      return { status: 200, headers: {}, json: req.filename === 'records.json' ? { added: 1, duplicates: 0, changed: false } : { saved: true } };
    };
    const r1 = await uploadSnapshot({ stateDir: dir, token: TOKEN, request, log: () => {} });
    assert.equal(r1.roleid, '1001');
    const r2 = await uploadSnapshot({ stateDir: dir, token: TOKEN, request, roleid: '2002', log: () => {} });
    assert.equal(r2.roleid, '2002');
    assert.deepEqual(sent, [['alice'], ['bob']]);
    // 切换 active 后默认上传 Bob，Alice 的 bundle 仍完好
    fs.writeFileSync(activeFile, JSON.stringify({ source: 'wahlap', roleid: '2002' }));
    const r3 = await uploadSnapshot({ stateDir: dir, token: TOKEN, request, log: () => {} });
    assert.equal(r3.roleid, '2002');
    const alice = JSON.parse(fs.readFileSync(path.join(dir, 'profiles', 'wahlap', '1001', 'yyj-jubeat-1001.json'), 'utf8'));
    assert.equal(alice.records[0].sid, 'alice');
  });
});

test('uploadSnapshot：bundle 内容不合格时一条网络请求都不发', async () => {
  await withDir(async (dir) => {
    writeProfileBundle(dir, '1001', { name: 'Alice', records: [specRec({ g: 1 })] }); // g 与 sc 不符
    fs.writeFileSync(path.join(dir, 'profiles', 'wahlap', 'active.json'), JSON.stringify({ source: 'wahlap', roleid: '1001' }));
    let calls = 0;
    await assert.rejects(
      uploadSnapshot({ stateDir: dir, token: TOKEN, log: () => {}, request: async () => { calls++; return { status: 200, json: {} }; } }),
      /数据包格式\/内容检查失败.*g 必须与 sc/,
    );
    assert.equal(calls, 0);
  });
});

test('splitRecordBatches：超过 50000 条自动分批，每批不超条数上限', () => {
  const rows = Array.from({ length: 50001 }, (_, i) => ({ id: String(i), t: 1 }));
  const batches = splitRecordBatches(rows);
  assert.equal(batches.length, 2);
  assert.equal(JSON.parse(batches[0].toString()).length, 50000);
  assert.equal(JSON.parse(batches[1].toString()).length, 1);
  assert.throws(() => splitRecordBatches([{ id: '1', pad: 'x'.repeat(128 * 1024) }]), /超过 128 KiB/);
});

test('uploadSnapshot：records 超过 50000 条时自动分两批上传并汇总', async () => {
  await withDir(async (dir) => {
    const rows = Array.from({ length: 50001 }, (_, i) => ({ id: String(i), t: 1, sid: 's', d: 1, lv: 1, sc: 0, g: 1, rate: 0 }));
    writeProfileBundle(dir, '1001', { name: 'Alice', records: rows, avatar: false });
    const calls = [];
    const res = await uploadSnapshot({
      stateDir: dir, token: TOKEN, log: () => {},
      request: async (req) => {
        calls.push(req.filename);
        if (req.filename === 'records.json') {
          const n = JSON.parse(req.body.toString()).length;
          return { status: 200, headers: {}, json: { added: n, duplicates: 0, changed: false } };
        }
        return { status: 200, headers: {}, json: { saved: true } };
      },
    });
    assert.deepEqual(calls, ['records.json', 'records.json', 'player.json']);
    assert.match(res.summary, /新增 50001 条.*分 2 批/);
  });
});
