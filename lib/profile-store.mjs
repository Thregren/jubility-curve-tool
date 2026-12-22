// 多玩家本地隔离存储（规范 §8）：
//   <stateDir>/profiles/wahlap/<roleid>/
//       yyj-jubeat-<roleid>.json     单文件 bundle（玩家资料 + 游玩记录 + 可选头像 base64）
//       state.json                   轻量摘要（列表/界面/上传状态用，不含令牌或登录凭据）
//       cache/lists/<yymm>.json      该角色自己的月度列表缓存
//       cache/details.json           该角色的详情缓存
//       avatar.png                   当前静态 PNG 头像（bundle 内也嵌了一份）
//   <stateDir>/profiles/wahlap/active.json  最近一次抓取/选中的角色
//
// 不同 roleid 的目录完全分开；列表缓存、详情缓存、bundle、锁内数据都不会互相覆盖。
import fs from 'node:fs';
import path from 'node:path';
import * as store from './store.mjs';

export const SOURCE = 'wahlap';

export function isValidRoleid(v) {
  return typeof v === 'string' && /^[0-9]{1,20}$/.test(v);
}

export function sourceRoot(stateDir) {
  return path.join(stateDir, 'profiles', SOURCE);
}

export function profileDir(stateDir, roleid) {
  if (!isValidRoleid(roleid)) throw new Error('roleid 不合法：' + roleid);
  return path.join(sourceRoot(stateDir), roleid);
}

export function bundleName(roleid) {
  return 'yyj-jubeat-' + roleid + '.json';
}

export function openProfile(stateDir, roleid) {
  const dir = profileDir(stateDir, roleid);
  const cacheDir = path.join(dir, 'cache');
  const listsDir = path.join(cacheDir, 'lists');
  fs.mkdirSync(listsDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  return {
    source: SOURCE, roleid, dir,
    bundleFile: path.join(dir, bundleName(roleid)),
    stateFile: path.join(dir, 'state.json'),
    cacheDir, listsDir,
    avatarFile: path.join(dir, 'avatar.png'),
    logsDir: path.join(dir, 'logs'),
  };
}

export function writeProfileState(profile, state) {
  const payload = { source: SOURCE, roleid: profile.roleid, updatedAt: new Date().toISOString(), ...state };
  store.atomicWriteJson(profile.stateFile, payload, 1);
  return payload;
}

export function readProfileState(stateDir, roleid) {
  if (!isValidRoleid(roleid)) return null;
  return store.readJson(path.join(stateDir, 'profiles', SOURCE, roleid, 'state.json'), null);
}

export function writeActiveProfile(stateDir, roleid) {
  if (!isValidRoleid(roleid)) throw new Error('roleid 不合法：' + roleid);
  const file = path.join(sourceRoot(stateDir), 'active.json');
  store.atomicWriteJson(file, { source: SOURCE, roleid, updatedAt: new Date().toISOString() }, 1);
  return roleid;
}

function hasBundle(stateDir, roleid) {
  try {
    return fs.statSync(path.join(profileDir(stateDir, roleid), bundleName(roleid))).isFile();
  } catch { return false; }
}

export function readActiveRoleid(stateDir) {
  const j = store.readJson(path.join(sourceRoot(stateDir), 'active.json'), null);
  if (j?.source === SOURCE && isValidRoleid(j.roleid) && hasBundle(stateDir, j.roleid)) return j.roleid;
  // active.json 丢了但只有一个角色时，直接用那一个
  const all = listProfiles(stateDir);
  return all.length === 1 ? all[0].roleid : null;
}

export function listProfiles(stateDir) {
  const root = sourceRoot(stateDir);
  let names = [];
  try {
    names = fs.readdirSync(root).filter((n) => isValidRoleid(n));
  } catch { return []; }
  const out = [];
  for (const roleid of names) {
    const dir = path.join(root, roleid);
    if (!hasBundle(stateDir, roleid)) continue;
    const st = store.readJson(path.join(dir, 'state.json'), null) || {};
    out.push({
      roleid,
      source: SOURCE,
      name: typeof st.playerName === 'string' ? st.playerName : '',
      rating: typeof st.rating === 'number' ? st.rating : null,
      records: Number(st.records) || 0,
      ePlays: Number(st.ePlays) || 0,
      zeroPlays: Number(st.zeroPlays) || 0,
      charts: Number(st.charts) || 0,
      days: Number(st.days) || 0,
      updatedAt: st.updatedAt || st.fetchedAt || '',
      bundle: path.join(dir, bundleName(roleid)),
    });
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return out;
}

export function readBundleFile(file) {
  const j = store.readJson(file, null);
  return j && typeof j === 'object' ? j : null;
}
