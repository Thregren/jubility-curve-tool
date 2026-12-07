// 玩家资料（昵称 + 头像）的读取与归一化。
//
// 抓取阶段会把 `player_info` 的响应存成 `<state>/player.json`，并把头像下载成
// `<state>/avatar.<ext>`。出图/报告只依赖这个模块，所以换字段名时改这里一处即可。
//
// player_info 的响应字段没有公开文档，这里按常见命名递归找：
//   昵称：name / nickName / playerName / roleName / userName / displayName ...
//   头像：avatar / avatarUrl / headImg / headPic / headUrl / portrait / iconUrl ...
// 找不到就回退成「玩家 <roleid>」+ 名字首字圆形徽标，保证报告不会空着。
import fs from 'node:fs';
import path from 'node:path';

const NAME_KEYS = [
  'playername', 'rolename', 'usernickname', 'nickname', 'displayname', 'username',
  'wxnickname', 'wxnickname', 'wechatnickname', 'wechatname', 'showname',
  'nick', 'name', 'user_name', 'player_name', 'role_name', 'user_nickname',
];
const AVATAR_KEYS = [
  'avatarurl', 'avatar_url', 'headimgurl', 'headimg', 'headpic', 'headurl',
  'portraiturl', 'portrait', 'iconurl', 'imageurl', 'avatar', 'photo', 'image',
];

function isHttpUrl(v) {
  return typeof v === 'string' && /^(https?:)?\/\//i.test(v.trim());
}

function cleanText(v, max = 64) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s || s.length > 200) return '';
  return s.slice(0, max);
}

// 递归找字段。先找当前层，再找嵌套；数组只扫前 20 个。
function findField(obj, keys, wantUrl, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  if (seen.has(obj)) return '';
  seen.add(obj);
  const entries = Array.isArray(obj) ? obj.slice(0, 20).map((v, i) => [String(i), v]) : Object.entries(obj);
  const lower = new Map(entries.map(([k, v]) => [String(k).toLowerCase().replace(/[_-]/g, ''), v]));
  for (const key of keys) {
    const v = lower.get(key);
    if (wantUrl ? isHttpUrl(v) : cleanText(v)) return wantUrl ? String(v).trim() : cleanText(v);
  }
  for (const [, v] of entries) {
    if (v && typeof v === 'object') {
      const found = findField(v, keys, wantUrl, depth + 1, seen);
      if (found) return found;
    }
  }
  return '';
}

// 最后兜底：扫所有字符串里像图片地址的值（player_info 的键名可能完全没猜到）。
function findAnyHttpUrl(obj, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  if (seen.has(obj)) return '';
  seen.add(obj);
  const entries = Array.isArray(obj) ? obj.slice(0, 20) : Object.values(obj);
  for (const v of entries) {
    if (typeof v === 'string' && /^(https?:)?\/\//i.test(v.trim())) return v.trim();
  }
  for (const v of entries) {
    if (v && typeof v === 'object') {
      const found = findAnyHttpUrl(v, depth + 1, seen);
      if (found) return found;
    }
  }
  return '';
}

function findAnyImageUrl(obj, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  if (seen.has(obj)) return '';
  seen.add(obj);
  const entries = Array.isArray(obj) ? obj.slice(0, 20) : Object.values(obj);
  for (const v of entries) {
    if (typeof v === 'string') {
      const s = v.trim();
      if (/^(https?:)?\/\//i.test(s) && /(avatar|head|portrait|icon|photo|image|\.png|\.jpe?g|\.webp)/i.test(s)) return s;
    }
  }
  for (const v of entries) {
    if (v && typeof v === 'object') {
      const found = findAnyImageUrl(v, depth + 1, seen);
      if (found) return found;
    }
  }
  return '';
}

export function extractProfile(payload, roleid = '') {
  const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : payload;
  let name = findField(data, NAME_KEYS, false);
  let avatarUrl = findField(data, AVATAR_KEYS, true);
  if (!avatarUrl) avatarUrl = findAnyImageUrl(data) || findAnyHttpUrl(data) || '';
  if (name && isHttpUrl(name)) name = '';
  if (avatarUrl && !isHttpUrl(avatarUrl) && /^data:image\//i.test(avatarUrl)) {
    // data URI 原样保留
  } else if (avatarUrl && avatarUrl.startsWith('//')) {
    avatarUrl = 'https:' + avatarUrl;
  } else if (avatarUrl && avatarUrl.startsWith('/')) {
    avatarUrl = 'https://wamusic.wahlap.net' + avatarUrl;
  }
  return {
    name: cleanText(name, 40),
    avatarUrl: avatarUrl && (isHttpUrl(avatarUrl) || /^data:image\//i.test(avatarUrl)) ? avatarUrl : '',
    roleid: roleid ? String(roleid) : '',
  };
}

export function initialsOf(name) {
  const s = String(name || '').trim();
  if (!s) return '街';
  // 纯英文/数字取首字母；中日文取第一个字。
  const first = Array.from(s)[0];
  return /[A-Za-z0-9]/.test(first) ? first.toUpperCase() : first;
}

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'application/octet-stream';
}

export function loadPlayer(stateDir) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'player.json'), 'utf8')) || {};
  } catch {}
  const extracted = extractProfile(saved.raw || saved, saved.roleid || '');
  const name = cleanText(saved.name, 40) || extracted.name ||
    (saved.roleid ? '玩家 ' + saved.roleid : '音游街玩家');
  const roleid = saved.roleid ? String(saved.roleid) : '';
  let avatar = '';
  if (typeof saved.avatar === 'string' && /^data:image\//i.test(saved.avatar)) {
    avatar = saved.avatar;
  } else if (saved.avatarFile) {
    const file = path.join(stateDir, String(saved.avatarFile));
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 16) {
        avatar = 'data:' + mimeOf(file) + ';base64,' + fs.readFileSync(file).toString('base64');
      }
    } catch {}
  }
  if (!avatar && typeof saved.avatarUrl === 'string' && /^data:image\//i.test(saved.avatarUrl)) {
    avatar = saved.avatarUrl;
  }
  return {
    name,
    roleid,
    avatar,
    initials: initialsOf(name),
    hasAvatar: !!avatar,
    avatarFile: saved.avatarFile || '',
    avatarUrl: saved.avatarUrl || '',
  };
}
