// 出图后端：把一段 SVG 截成 PNG。图和手机长图共用这一份，别再各写一遍。
//
// 优先级：本机 Chromium 系浏览器（可 2x）→ macOS Quick Look（1x，只按正方形出图，需要补白再裁）。
// 两条路都不需要用户额外安装东西：有 Chrome/Edge 就用，没有就用系统自带的 WebKit。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { findBrowser, hasQuickLook } from './browser.mjs';

function pngSize(file) {
  try {
    const b = fs.readFileSync(file).subarray(16, 24);
    return { width: b.readUInt32BE(0), height: b.readUInt32BE(4) };
  } catch { return null; }
}

// Quick Look 只接受一个正方形边长：把内容居中补白成 max(w,h) 的正方形。
// 返回的 SVG 尺寸是正方形，截完再按 (h, w) 中心裁回原比例。
export function padToSquare(svg, w, h) {
  const side = Math.max(w, h);
  const padX = Math.round((side - w) / 2);
  const padY = Math.round((side - h) / 2);
  const open = (svg.match(/<svg[^>]*>/) || [''])[0];
  const font = (open.match(/font-family="([^"]*)"/) || [])[1] || 'sans-serif';
  const lang = (open.match(/xml:lang="([^"]*)"/) || [])[1] || 'zh-CN';
  const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + side + '" height="' + side
    + '" viewBox="0 0 ' + side + ' ' + side + '" font-family="' + font + '" xml:lang="' + lang + '">'
    + '<rect width="' + side + '" height="' + side + '" fill="#ffffff"/>'
    + '<g transform="translate(' + padX + ',' + padY + ')">' + inner + '</g></svg>';
}

export function shoot(svg, opts) {
  const w = Math.round(opts.width);
  const h = Math.round(opts.height);
  const pngPath = opts.pngPath;
  const scale = opts.scale || 2;
  const bg = opts.fontFamily || 'sans-serif';
  const html = '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff}svg{display:block}</style>' + svg;

  const fresh = () => { try { fs.unlinkSync(pngPath); } catch {} };
  const done = (via) => ({
    ok: fs.existsSync(pngPath) && fs.statSync(pngPath).size > 1000,
    via,
    size: pngSize(pngPath),
  });

  // ① 浏览器（YYJ_RENDERER=chrome 可强制；失败自动降级）
  const want = process.env.YYJ_RENDERER || '';
  const browser = want === 'quicklook' ? null : findBrowser();
  if (browser) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-shot-'));
    const file = path.join(tmp, 'page.html');
    fs.writeFileSync(file, html);
    fresh();
    try {
      execFileSync(browser, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
        '--no-sandbox', '--disable-extensions', '--mute-audio', '--disable-sync',
        '--force-device-scale-factor=' + scale, '--force-color-profile=srgb',
        '--user-data-dir=' + path.join(tmp, 'profile'),
        '--window-size=' + w + ',' + h,
        '--screenshot=' + pngPath, pathToFileURL(file).href,
      ], { stdio: 'ignore', timeout: 180000 });
    } catch (e) {
      if (want === 'chrome') throw e;
      process.stderr.write('  !! 浏览器截图失败（' + e.message + '），换兜底渲染\n');
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
    const r = done('无头浏览器 ' + path.basename(browser));
    if (r.ok) return r;
  }

  // ② Quick Look（1x）
  if (want !== 'chrome' && hasQuickLook()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-ql-'));
    try {
      const side = Math.max(w, h);
      const svgFile = path.join(tmp, 'pic.svg');
      fs.writeFileSync(svgFile, padToSquare(svg, w, h).replace(/font-family="[^"]*"/, 'font-family="' + bg + '"'));
      fresh();
      execFileSync('/usr/bin/qlmanage', ['-t', '-s', String(side), '-o', tmp, svgFile], { stdio: 'ignore', timeout: 180000 });
      const shot = path.join(tmp, 'pic.svg.png');
      if (fs.existsSync(shot)) {
        execFileSync('/usr/bin/sips', ['-c', String(h), String(w), shot, '--out', pngPath], { stdio: 'ignore', timeout: 90000 });
      }
      const r = done('系统 Quick Look');
      if (r.ok) return r;
    } catch (e) {
      if (want === 'quicklook') throw e;
      process.stderr.write('  !! Quick Look 渲染失败（' + e.message + '）\n');
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }
  return { ok: false, via: '', size: null };
}
