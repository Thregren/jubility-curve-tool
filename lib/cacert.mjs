// 根证书模块选择器：按平台挑 darwin / win32 / unsupported
//
// 三个后端暴露同一套接口：
//   describe()    证书指纹/名称一句话（打印用）
//   isInstalled() 是否已在该平台的信任区里
//   ensure()      没装就装（darwin 先试当前用户域，不行再 sudo 进系统域）
//   uninstall()   撤掉
//   manualHint()  装不上时甩给用户的手动命令
const implName = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'unsupported';
const impl = await import('./cacert-' + implName + '.mjs');

export const platform = implName;
export const createRootCA = impl.createRootCA;
