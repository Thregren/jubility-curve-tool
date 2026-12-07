// 系统代理后端的选择器：按平台挑 darwin / win32 / manual
//
// 三个后端暴露同一套接口：
//   capture()   接管系统代理（内部负责快照落盘与 PAC 服务）
//   release()   逐字段还原，失败也只报不抛（退出钩子里用）
//   diagnose()  返回一句中文状态，给「等 token 中」的进度提示用
//   还有模块级 restoreFromBackup(file)：命令行 --restore 用
const implName = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'manual';
const impl = await import('./sysproxy-' + implName + '.mjs');

export const platform = implName;
export const createSysProxy = impl.createSysProxy;
export const restoreFromBackup = impl.restoreFromBackup;
export const describePlatform = () =>
  implName === 'darwin' ? 'macOS（networksetup）' : implName === 'win32' ? 'Windows（注册表 PAC）' : process.platform + '（需手动设置代理）';
