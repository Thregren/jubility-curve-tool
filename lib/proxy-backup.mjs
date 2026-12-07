// 系统代理快照的落盘与还原。
// 接管系统代理前先写盘：万一进程被强杀（关窗口、断电），下次跑 `--restore` 也能救回来。
import fs from 'node:fs';
import path from 'node:path';

export function writeBackup(file, backup) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(backup, null, 1));
  fs.renameSync(tmp, file);
}

export function readBackup(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function removeBackup(file) {
  try { fs.unlinkSync(file); } catch {}
}

export function backupAge(backup) {
  if (!backup || !backup.createdAt) return '';
  const mins = Math.round((Date.now() - Date.parse(backup.createdAt)) / 60000);
  if (!Number.isFinite(mins)) return '';
  return mins < 1 ? '刚刚' : mins < 120 ? mins + ' 分钟前' : Math.round(mins / 60) + ' 小时前';
}
