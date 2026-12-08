// 构建期扫描 out/，把「主题 id → 图片文件名」的映射交给页面。
//
// 为什么要这一步：看板图 / 长图是按主题分别导出的（node chart.mjs --theme <id>），
// 而用户在报告页里选哪个主题只存在浏览器 localStorage（yyj.reportTheme），构建时不知道。
// 所以这里把「现在磁盘上有哪些主题图」列成表嵌进页面，页面在加载和切主题时
// 读 localStorage 挑一张；没有这个主题的图就回落到不带主题后缀的那张，并提示去生成。
//
// 只做文件系统扫描 + 拼名字，不碰 DOM，方便直接单测（见 tests/theme-export.test.mjs）。
import fs from 'node:fs';
import path from 'node:path';

const KINDS = [
  { kind: 'chart', base: 'jubility-curve' },   // 横版看板（chart.mjs）
  { kind: 'poster', base: 'mobile-poster' },   // 手机长图（poster.mjs）
];

// out/ → { chart: { <theme>: '<file>', _default: '<file>' }, poster: { … } }
// 同一张图同时有 png 和 svg 时优先 png（README 里的默认产物就是 png，浏览器打开也更稳）。
export function scanExports(outDir, options = {}) {
  const io = options.fs || fs;
  let names = [];
  try {
    names = io.readdirSync(outDir);
  } catch {
    names = [];                                 // 目录还不存在＝一张图都没生成
  }
  const result = {};
  for (const { kind, base } of KINDS) {
    // 后缀限定成字母数字：jubility-curve-jubeat.bak.png 这种改名不会被误当成主题图
    const pattern = new RegExp('^' + base + '(?:-([A-Za-z0-9]+))?\\.(png|svg)$');
    const found = new Map();                    // 主题 id（或 '_default'）→ { png, svg }
    for (const name of names) {
      const m = pattern.exec(name);
      if (!m) continue;
      const key = m[1] || '_default';
      const slot = found.get(key) || {};
      if (!slot[m[2]]) slot[m[2]] = name;
      found.set(key, slot);
    }
    const map = {};
    for (const [key, slot] of found) {
      const file = slot.png || slot.svg;
      if (file && key !== '_default') map[key] = file;
    }
    // _default 一定写进去：主题图还没生成时，页面至少有一条能落的 href
    const def = found.get('_default');
    map._default = (def && (def.png || def.svg)) || base + '.png';
    result[kind] = map;
  }
  return result;
}

// 报告里要不要渲染「图表」那一组链接：有主题图，或者默认图真的在磁盘上。
export function hasExport(map, outDir, options = {}) {
  const io = options.fs || fs;
  if (!map) return false;
  if (Object.keys(map).some((key) => key !== '_default')) return true;
  return !!map._default && io.existsSync(path.join(outDir, map._default));
}
