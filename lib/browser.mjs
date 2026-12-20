// 找本机可用的 Chromium 系浏览器：chart.mjs 截图用，fetch.mjs 的 --doctor 也用。
// Windows 版原来只认 Edge/Chrome 的固定路径；macOS 没有系统自带 Edge，
// 所以把常见安装位置和 PATH 里的命令行版都扫一遍，找不到就让调用方退回 Quick Look。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function findBrowser() {
  const env = process.env.YYJ_BROWSER;
  if (env) {
    if (fs.existsSync(env)) return env;
    console.warn('  !! YYJ_BROWSER 指向的文件不存在：' + env);
  }
  const home = os.homedir();
  const paths = process.platform === 'darwin'
    ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      '/Applications/Opera.app/Contents/MacOS/Opera',
      '/Applications/Yandex.app/Contents/MacOS/Yandex',
    ]
    : [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    ];
  for (const p of paths) if (fs.existsSync(p)) return p;
  // 最后看一眼 PATH 里的命令行版（Windows 没有 /bin/sh，固定路径已经覆盖常用安装位置）
  if (process.platform !== 'win32') {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome']) {
      try {
        const p = execFileSync('/bin/sh', ['-c', 'command -v ' + name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (p && fs.existsSync(p)) return p;
      } catch {}
    }
  }
  return null;
}

// macOS 有系统自带的 Quick Look，能当出图兜底
export function hasQuickLook() {
  return process.platform === 'darwin' && fs.existsSync('/usr/bin/qlmanage') && fs.existsSync('/usr/bin/sips');
}
