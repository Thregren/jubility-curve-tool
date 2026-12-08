// 就地缩小 PNG（报告要 base64 内联，原图动辄 50-100 KB，缩到 160px 内能省 80%）。
// 跨平台后端：darwin=`sips`，win32=PowerShell+System.Drawing，其它=试着找 magick/convert。
// 全都不行就保持原图（只是报告大一点，不影响功能）。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const has = (bin) => {
  try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; }
};

let warned = false;
const warn = (msg) => { if (!warned) { warned = true; console.warn('  (缩图后端不可用：' + msg + '，保持原图)'); } };

function sips(file, maxEdge) {
  execFileSync('sips', ['-Z', String(maxEdge), file, '--out', file], { stdio: 'ignore' });
}

function powershell(file, maxEdge) {
  const ps = [
    'Add-Type -AssemblyName System.Drawing',
    `$img=[System.Drawing.Image]::FromFile('${file.replace(/'/g, "''")}')`,
    `$s=[Math]::Min(${maxEdge}/$img.Width, ${maxEdge}/$img.Height)`,
    '$w=[int]($img.Width*$s); $h=[int]($img.Height*$s)',
    '$b=New-Object System.Drawing.Bitmap($w,$h)',
    '$g=[System.Drawing.Graphics]::FromImage($b)',
    '$g.InterpolationMode="HighQualityBicubic"',
    '$g.DrawImage($img,0,0,$w,$h)',
    '$img.Dispose()',
    `$b.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$b.Dispose()',
  ].join('; ');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
}

function magick(file, maxEdge) {
  const bin = has('magick') ? 'magick' : 'convert';
  execFileSync(bin, [file, '-resize', `${maxEdge}x${maxEdge}>`, file], { stdio: 'ignore' });
}

// 返回 {resized:boolean, how:string, before, after}
export function shrinkInPlace(file, maxEdge = 160, opts = {}) {
  let before = 0;
  try { before = fs.statSync(file).size; } catch { return { resized: false, how: 'missing', before: 0, after: 0 }; }
  if (opts.skip) return { resized: false, how: 'skip', before, after: before };
  const hook = opts.hook || null;                    // 测试注入：直接拿到 (file,maxEdge)
  try {
    if (hook) hook(file, maxEdge);
    else if (process.platform === 'darwin' && has('sips')) sips(file, maxEdge);
    else if (process.platform === 'win32') powershell(file, maxEdge);
    else if (has('magick') || has('convert')) magick(file, maxEdge);
    else { warn(process.platform + ' 上没有 sips/PowerShell/magick'); return { resized: false, how: 'none', before, after: before }; }
  } catch (e) {
    warn(e.message);
    return { resized: false, how: 'error', before, after: before };
  }
  const after = fs.statSync(file).size;
  return { resized: after < before, how: hook ? 'hook' : process.platform, before, after };
}
