import fs from 'node:fs';
import path from 'node:path';

export function validateVersion(value) {
  // 同一个值要用于目录名、Go 链接参数和 macOS 的 bundle 版本。
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,1})\.(0|[1-9][0-9]{0,1})$/.test(value)) {
    throw new Error('版本号必须是 X.Y.Z（主版本最多 4 位，其余最多 2 位，且不带 v 或前导零）。');
  }
  return value;
}

export function readVersion(root) {
  return validateVersion(fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim());
}

export function createDistDir(root, version, stamp = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const base = `${stamp.getFullYear()}-${p(stamp.getMonth() + 1)}-${p(stamp.getDate())}_${p(stamp.getHours())}-${p(stamp.getMinutes())}-${p(stamp.getSeconds())}-v${validateVersion(version)}`;
  fs.mkdirSync(root, { recursive: true });
  for (let n = 1; ; n++) {
    const dir = path.join(root, n === 1 ? base : `${base}-${n}`);
    try {
      fs.mkdirSync(dir);
      return dir;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}
