// 机器可读进度事件。
//
// GUI 宿主（desktop/ 里的单文件程序）启动 Node 时会设置 YYJ_PROGRESS=1，
// 这里把事件按「一行一个 JSON」写到 fd 1，宿主解析后推给界面。
// 普通终端里 YYJ_PROGRESS 没开，emit() 完全是空操作，不影响原来的日志输出。
//
// 用 fs.writeSync 而不是 process.stdout.write：抓取结束时 fetch.mjs 会立刻
// process.exit()，异步写可能丢掉最后一条 done 事件。
import fs from 'node:fs';

const PREFIX = '@@YYJ@@';
const enabled = process.env.YYJ_PROGRESS === '1';

export function progressEnabled() {
  return enabled;
}

export function emit(type, data = {}) {
  if (!enabled) return;
  try {
    fs.writeSync(1, PREFIX + JSON.stringify(Object.assign({ type, at: Date.now() }, data)) + '\n');
  } catch {
    // 宿主关掉了管道就别再折腾
  }
}

export { PREFIX };
