// Rebuild the offline Noto Sans CJK WOFF2 files. Running the report needs no Python or network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const FONT_DIR = path.join(ROOT, 'assets', 'fonts');
const SOURCE = 'NotoSansCJKsc-VF.ttf';
const LICENSE = 'LICENSE-NotoSansCJK.txt';
const UPSTREAM = 'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/';
const argv = process.argv.slice(2);

function getSource(directory, name, url, refresh) {
  const file = path.join(directory, name);
  if (fs.existsSync(file) && !refresh) return file;
  const temporary = file + '.download';
  try {
    execFileSync('curl', ['-fLsS', '--connect-timeout', '15', '--max-time', '600', '-o', temporary, url], { stdio: 'inherit' });
    fs.renameSync(temporary, file);
    return file;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function main() {
  if (argv.includes('--help')) {
    console.log('用法：node scripts/fetch-font.mjs [--src 含源字体与 OFL 的目录] [--force] [--stats]');
    return;
  }
  if (argv.includes('--stats')) {
    const manifest = JSON.parse(fs.readFileSync(path.join(FONT_DIR, 'faces.json'), 'utf8'));
    const bytes = manifest.faces.reduce((total, face) => total + fs.statSync(path.join(FONT_DIR, face.file)).size, 0);
    console.log(manifest.charsetCount + ' 个 Unicode 字符 · ' + manifest.faces.length + ' 个 WOFF2 · ' + (bytes / 1024 ** 2).toFixed(1) + ' MB');
    return;
  }

  const sourceArg = argv.indexOf('--src');
  if (sourceArg >= 0 && !argv[sourceArg + 1]) throw new Error('--src 需要一个目录');
  const sourceDir = sourceArg >= 0 ? path.resolve(argv[sourceArg + 1]) : path.join(os.tmpdir(), 'yyj-cjk-source');
  if (sourceArg < 0) fs.mkdirSync(sourceDir, { recursive: true });
  const original = (name, upstreamName) => sourceArg >= 0
    ? path.join(sourceDir, name)
    : getSource(sourceDir, name, UPSTREAM + upstreamName, argv.includes('--force'));

  const source = original(SOURCE, 'Variable/TTF/' + SOURCE);
  const license = original(LICENSE, 'LICENSE');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-cjk-build-'));
  try {
    execFileSync('python3', [path.join(import.meta.dirname, 'subset-font.py'), source, staging, ROOT], { stdio: 'inherit' });
    fs.copyFileSync(license, path.join(staging, LICENSE));
    fs.mkdirSync(FONT_DIR, { recursive: true });
    const files = fs.readdirSync(staging);
    for (const file of files.filter((name) => name !== 'faces.json')) {
      fs.copyFileSync(path.join(staging, file), path.join(FONT_DIR, file));
    }
    fs.copyFileSync(path.join(staging, 'faces.json'), path.join(FONT_DIR, 'faces.json'));
    for (const file of fs.readdirSync(FONT_DIR)) {
      if (!files.includes(file) && /^(yyj-(?:sans|cjk)-.*\.woff2|LICENSE-(?:NotoSansSC|Inter)\.txt)$/.test(file)) {
        fs.unlinkSync(path.join(FONT_DIR, file));
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error('字体构建失败：' + error.message + '。构建需要 Python 3、fonttools 和 brotli。');
  process.exitCode = 1;
}
