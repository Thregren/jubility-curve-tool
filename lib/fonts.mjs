// The bundle is built at packaging time. Report generation reads only the font pieces it needs.
import fs from 'node:fs';
import path from 'node:path';

const FONT_DIR = path.resolve(import.meta.dirname, '..', 'assets', 'fonts');
const FAMILY = 'YYJ Sans';
export const FONT_STACK = '"YYJ Sans", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Yu Gothic", sans-serif';
export const FONT_STACK_ATTR = FONT_STACK.replace(/"/g, '&quot;');

export function hasJapaneseKana(text) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
}

let manifest;
let summary = { ok: false, faces: 0, bytes: 0, reason: '未载入内嵌字体' };

function coversText(unicodeRange, points) {
  if (!unicodeRange) return true;
  let index = 0;
  for (const range of unicodeRange.split(',')) {
    const [start, end = start] = range.trim().slice(2).split('-').map((hex) => parseInt(hex, 16));
    while (index < points.length && points[index] < start) index++;
    if (index < points.length && points[index] <= end) return true;
  }
  return false;
}

function faceRules(text = '') {
  try {
    manifest ??= JSON.parse(fs.readFileSync(path.join(FONT_DIR, 'faces.json'), 'utf8'));
  } catch (error) {
    summary = { ok: false, faces: 0, bytes: 0, reason: '无法读取字体清单：' + error.message };
    return '';
  }
  const points = [...new Set(Array.from(text, (char) => char.codePointAt(0)))].sort((a, b) => a - b);
  const rules = [];
  const missing = [];
  let bytes = 0;
  for (const face of manifest.faces) {
    if (text && !face.core && !coversText(face.unicodeRange, points)) continue;
    const file = path.basename(face.file);
    try {
      const data = fs.readFileSync(path.join(FONT_DIR, file));
      if (data.toString('ascii', 0, 4) !== 'wOF2') throw new Error('无效的 WOFF2');
      const weight = /^\d+(?: \d+)?$/.test(face.weight) ? face.weight : 400;
      rules.push('@font-face{font-family:"' + FAMILY + '";font-style:normal;font-weight:' + weight
        + ';src:url(data:font/woff2;base64,' + data.toString('base64') + ') format("woff2")'
        + (face.unicodeRange ? ';unicode-range:' + face.unicodeRange : '') + '}');
      bytes += data.length;
    } catch {
      missing.push(file);
    }
  }
  if (missing.length) process.stderr.write('  !! 字体文件缺失或无效：' + missing.join('、') + '\n');
  summary = {
    ok: rules.length > 0,
    faces: rules.length,
    bytes,
    charsetCount: manifest.charsetCount,
    sources: (manifest.sources || []).map((source) => source.label + '（' + source.license + '）'),
    reason: rules.length ? '' : '没有可用的内嵌字体',
  };
  if (rules.length && manifest.sources?.some((source) => source.label === 'Noto Sans CJK')) {
    try {
      const license = fs.readFileSync(path.join(FONT_DIR, 'LICENSE-NotoSansCJK.txt'), 'utf8');
      rules.push('/*\n' + license.replace(/\*\//g, '* /') + '\n*/');
    } catch {
      process.stderr.write('  !! 缺少 Noto Sans CJK 的 OFL 许可文件\n');
    }
  }
  return rules.join('\n');
}

export function fontFaceCss(text) {
  const rules = faceRules(text);
  return rules ? '<style>\n' + rules + '\n</style>' : '';
}

export function svgFontStyle(text) {
  const rules = faceRules(text);
  const escaped = rules.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return rules ? '<style>' + escaped + 'svg{font-family:' + FONT_STACK + '}</style>' : '';
}

export function fontSummary() {
  return summary;
}
