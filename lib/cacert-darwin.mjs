// macOS 根证书后端（security 命令）
//
// 微信小程序会校验 TLS 证书链：certs/ca.crt 没进信任区时，握手被静默丢弃，
// 表现就是「一直等 token 却一条连接都收不到」。所以开跑前先查、缺了先装。
//
// macOS 有三级信任域，优先级从低到高：用户域（~ 里的 login.keychain-db）、
// 管理域（/Library/Keychains/System.keychain，要 sudo）。这里先试用户域——
// 不需要密码、只影响当前用户；装不上再退到 sudo 写系统域。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const SECURITY = '/usr/bin/security';
const SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain';

function run(args) {
  return spawnSync(SECURITY, args, { encoding: 'utf8' });
}

const shQuote = (s) => "'" + String(s).replace(/'/g, `'\\''`) + "'";
const appleQuote = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

function userKeychainPath() {
  const guess = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db');
  if (fs.existsSync(guess)) return guess;
  const legacy = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain');
  if (fs.existsSync(legacy)) return legacy;
  const r = run(['default-keychain', '-d', 'user']);
  const m = String(r.stdout || '').match(/"([^"]+)"/);
  return m ? m[1] : guess;
}

// security find-certificate -a -Z 里每张证书一段，含 "SHA-1 hash: <大写十六进制>"
function sha1sInKeychain(keychain) {
  const r = run(['find-certificate', '-a', '-Z', keychain]);
  if (r.status !== 0) return [];
  return [...String(r.stdout || '').matchAll(/SHA-1 hash:\s*([0-9A-F]{40})/gi)].map((m) => m[1].toUpperCase());
}

// 信任设置只在「已勾选信任」后才存在：security dump-trust-settings 里列的是证书名
function trustSettingsMention(cn) {
  for (const args of [['dump-trust-settings'], ['dump-trust-settings', '-d']]) {
    const r = run(args);
    if (r.status !== 0) continue;
    const txt = String(r.stdout || '');
    if (new RegExp('Cert \\d+:\\s*' + cn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(txt)) return true;
  }
  return false;
}

export function createRootCA(opts = {}) {
  const caFile = opts.caFile;
  // 用一张由这张 CA 签发的叶子证书去问系统「你信不信这条链」，
  // 比解析信任设置更贴近微信真正做的事（SecTrustEvaluate）。
  const probeCert = opts.probeCert || '';
  const log = opts.log || ((s) => console.log(s));
  const pem = fs.readFileSync(caFile);
  const x509 = new crypto.X509Certificate(pem);
  const der = x509.raw;
  const sha1 = crypto.createHash('sha1').update(der).digest('hex').toUpperCase();
  const subject = x509.subject || '';
  const cnMatch = subject.match(/CN=([^\n,]+)/);
  const cn = cnMatch ? cnMatch[1].trim() : path.basename(caFile);
  const notAfter = x509.validTo;

  const api = {
    caFile,
    cn,
    sha1,
    describe() {
      return cn + '（指纹 ' + sha1.slice(0, 8) + '…，有效期至 ' + notAfter + '）';
    },
    // 证书在不在 keychain、信任设置有没有开，分别查
    state() {
      const userKc = userKeychainPath();
      return {
        userKeychain: userKc,
        inUserKeychain: sha1sInKeychain(userKc).includes(sha1),
        inSystemKeychain: sha1sInKeychain(SYSTEM_KEYCHAIN).includes(sha1),
      };
    },
    isInstalled() {
      if (probeCert && fs.existsSync(probeCert)) {
        const r = spawnSync(SECURITY, ['verify-cert', '-c', probeCert, '-p', 'ssl'], { encoding: 'utf8' });
        if (r.status === 0) return true;
      }
      const s = api.state();
      if (!s.inUserKeychain && !s.inSystemKeychain) return false;
      return trustSettingsMention(cn);
    },
    ensure() {
      if (api.isInstalled()) return { status: 'already' };
      log('  本机还没装抓取用的根证书，正在装到当前用户信任区（一般不用管理员密码，可能要你点一下授权）...');
      // ① 用户域：不需要 sudo
      run(['add-trusted-cert', '-r', 'trustRoot', '-k', userKeychainPath(), '-p', 'ssl', '-p', 'basic', caFile]);
      if (api.isInstalled()) return { status: 'user' };
      // ② 系统域：要管理员密码。批处理里没有 TTY 时先试 sudo -n，别卡在密码提示上
      log('  用户域装不上，改试系统信任区（需要管理员密码）...');
      const interactive = opts.interactive !== false && process.stdin.isTTY;
      const sudoArgs = ['security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-k', SYSTEM_KEYCHAIN, '-p', 'ssl', '-p', 'basic', caFile];
      const r = interactive
        ? spawnSync('sudo', ['-p', '请输入管理员密码：', ...sudoArgs], { stdio: 'inherit' })
        : spawnSync('sudo', ['-n', ...sudoArgs], { stdio: 'ignore' });
      if (api.isInstalled()) return { status: 'system' };
      throw new Error('根证书安装失败。请手动跑一次（会要管理员密码）：\n    ' + api.manualHint());
    },
    uninstall() {
      const before = api.state();
      const done = [];
      run(['remove-trusted-cert', caFile]);
      if (before.inUserKeychain) {
        // 按 SHA-1 精确删，别用 -c CN：同名旧 CA 可能还在这台机器上
        const r = run(['delete-certificate', '-Z', sha1, userKeychainPath()]);
        if (r.status === 0) done.push('用户域');
      }
      if (before.inSystemKeychain) {
        // 系统域需要管理员；桌面版的 stdin 不是 TTY，用 osascript 弹系统授权框。
        const cmd = 'security remove-trusted-cert -d ' + shQuote(caFile)
          + '; security delete-certificate -Z ' + sha1 + ' ' + shQuote(SYSTEM_KEYCHAIN);
        const r = spawnSync('/usr/bin/osascript',
          ['-e', 'do shell script ' + appleQuote(cmd) + ' with administrator privileges'],
          { stdio: 'ignore' });
        if (r.status === 0) done.push('系统域');
      }
      const after = api.state();
      if (after.inUserKeychain || after.inSystemKeychain) {
        throw new Error('根证书没有从信任区里删干净。请在「钥匙串访问」里搜索 '
          + cn + ' 并删除，或手动执行：\n    ' + api.removeHint());
      }
      return done.length ? '已撤销：' + done.join('、') : '本来就没装';
    },
    manualHint() {
      return 'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ' +
        path.relative(process.cwd(), caFile);
    },
    removeHint() {
      const f = shQuote(path.resolve(caFile));
      return 'security remove-trusted-cert ' + f
        + '\nsudo security remove-trusted-cert -d ' + f
        + '\nsecurity delete-certificate -Z ' + sha1 + ' ' + shQuote(userKeychainPath());
    },
  };
  return api;
}
