// 玩家概览（全网排名 / 拥有歌曲 / 完成成就 / 等级 / 徽章 / 签到 / 解禁跑图进度）。
//
// 全部来自 `player_info` 这一个接口（fetch.mjs 已经每次都在调），实测字段（2026-12-08）：
//   nickName Thregren · lv 54 · exp 159496/159500 · badge 128 · songNum 464 · achieveNum 145
//   rating 5300.9 · ratingName VIOLET · ratingPic ... · jubilityRank 708
//   fansCount 4 · followCount 5 · vipNum 0 · roleId 13387
//   gradeStat [{count,grade}...] · radar / serverRadarAvg / radar.dimInfo / radar.totalSongs
//   monikerName "WEC2026爱了爱了" · lableList [{id,text,type}] · wearBuddy {...}
// 另外两个可选来源（截包确认存在）：
//   rank_role   {myRank:163, myValue:471335625, rankSize:1000, rankList:[…100]}
//   music_map   {mapId:201, list:[{id,name:'RAINBOW',curProg:3,maxProg:13}]}  ← 解禁跑图进度
//   sign_in_info{coin:6245, signDays:9, lastSignTs}
import fs from 'node:fs';
import path from 'node:path';
import { radarOf } from './radar-player.mjs';

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const s = (v, max = 64) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export const GRADE_NAMES = { 1: 'E', 2: 'D', 3: 'C', 4: 'B', 5: 'A', 6: 'S', 7: 'SS', 8: 'SSS', 9: 'EXC' };

export function normalizePlayer(raw, depth = 0) {
  if (!raw || typeof raw !== 'object' || depth > 4) return null;
  if (!raw.nickName && !raw.rating) {
    for (const k of ['data', 'raw', 'profile', 'player', 'player_info', 'playerInfo']) {
      if (raw[k] && typeof raw[k] === 'object') {
        const got = normalizePlayer(raw[k], depth + 1);
        if (got) return got;
      }
    }
    return null;
  }
  // 既吃 player_info 原始响应（achieveNum/badge/jubilityRank…），也吃已经归一化过的
  // `normalized` 块（achieves/badges/rank…）—— 两种都认，避免 fetch 写哪一版都能用。
  const d = Object.assign({}, raw);
  if (d.achieves != null && d.achieveNum == null) d.achieveNum = d.achieves;
  if (d.badges != null && d.badge == null) d.badge = d.badges;
  if (d.songs != null && d.songNum == null) d.songNum = d.songs;
  if (d.rank && typeof d.rank === 'object') {
    if (d.jubilityRank == null) d.jubilityRank = d.rank.jubility;
    if (d.rankRole == null) d.rankRole = d.rank.role;
  }
  if (d.ratingName == null && d.rating && typeof d.rating === 'object') d.ratingName = d.rating.name;
  const radar = radarOf(d) || radarOf({ radar: d.radar, serverRadarAvg: d.serverRadarAvg });
  const rawGrades = Array.isArray(d.gradeStat) ? d.gradeStat : d.grades;
  const grades = Array.isArray(rawGrades)
    ? rawGrades
      .map((g) => ({ grade: n(g && g.grade), count: n(g && g.count) }))
      .filter((g) => g.grade != null && g.count != null)
      .sort((a, b) => a.grade - b.grade)
    : [];
  return {
    name: s(d.nickName) || s(d.name) || s(d.monikerName),
    avatar: s(d.photo, 300),
    roleId: n(d.roleId),
    lv: n(d.lv),
    exp: n(d.exp),
    expMax: n(d.expMax),
    rating: n(d.rating),                       // TOTAL jubility（服务器口径）
    ratingName: s(d.ratingName, 24),
    ratingPic: s(d.ratingPic, 300),
    rank: {
      jubility: n(d.jubilityRank),             // 全网 jubility 排名
      role: null,                              // 由 rank_role 补（fetch 有就填）
      size: null,
      value: null,
    },
    songs: n(d.songNum),                       // 拥有歌曲
    achieves: n(d.achieveNum),                 // 完成成就
    badges: n(d.badge),
    fans: n(d.fansCount),
    following: n(d.followCount),
    vip: n(d.vipNum),
    grades,
    radar,
    moniker: s(d.monikerName, 48),
    labels: Array.isArray(d.lableList)
      ? d.lableList.map((x) => ({ id: n(x && x.id), text: s(x && x.text, 24), type: n(x && x.type) })).filter((x) => x.text)
      : [],
    achieveRate: n(d.songNum) && n(d.achieveNum) ? Math.round((Number(d.achieveNum) / Number(d.songNum)) * 1000) / 10 : null,
  };
}

// 把 rank_role / music_map / sign_in_info 这些零散响应并进概览
export function mergeExtras(profile, extras = {}) {
  if (!profile) return profile;
  const out = JSON.parse(JSON.stringify(profile));
  const rr = extras.rankRole && (extras.rankRole.data || extras.rankRole);
  if (rr && typeof rr === 'object') {
    out.rank.role = n(rr.myRank);
    out.rank.size = n(rr.rankSize);
    out.rank.value = n(rr.myValue);
  }
  const mm = extras.musicMap && (extras.musicMap.data || extras.musicMap);
  if (mm && typeof mm === 'object') {
    out.unlockMap = {
      mapId: n(mm.mapId),
      routes: Array.isArray(mm.list) ? mm.list.map((r) => ({
        id: n(r && r.id), name: s(r && r.name, 24),
        cur: n(r && r.curProg), max: n(r && r.maxProg), color: s(r && r.color, 12),
      })) : [],
    };
  }
  const si = extras.signIn && (extras.signIn.data || extras.signIn);
  if (si && typeof si === 'object') {
    out.signIn = { coin: n(si.coin), days: n(si.signDays) };
  }
  return out;
}

// 报告/CLI 用的一行行指标（label / value / 备注）
export function overviewRows(profile) {
  if (!profile) return [];
  const f = (v) => (v == null ? '—' : new Intl.NumberFormat('en-US').format(v));
  const rows = [
    { key: 'rating', label: 'jubility', value: profile.rating == null ? '—' : profile.rating.toFixed(1), note: profile.ratingName || '' },
    { key: 'rankJubility', label: '全网排名', value: profile.rank.jubility == null ? '—' : '#' + f(profile.rank.jubility), note: 'jubility 榜' },
    { key: 'songs', label: '拥有歌曲', value: f(profile.songs), note: profile.radar && profile.radar.totalSongs ? '曲库 ' + f(profile.radar.totalSongs) : '' },
    { key: 'achieves', label: '完成成就', value: f(profile.achieves), note: profile.achieveRate == null ? '' : '占 ' + profile.achieveRate + '%' },
    { key: 'lv', label: '等级', value: f(profile.lv), note: profile.expMax ? f(profile.exp) + ' / ' + f(profile.expMax) : '' },
    { key: 'badges', label: '徽章', value: f(profile.badges), note: '' },
  ];
  if (profile.rank.role != null) {
    rows.splice(3, 0, { key: 'rankRole', label: '综合排名', value: '#' + f(profile.rank.role), note: profile.rank.size ? '榜内 ' + f(profile.rank.size) : '' });
  }
  return rows;
}

export function loadPlayerProfile(root = path.resolve(import.meta.dirname, '..'), dataDir = path.join(root, 'data')) {
  for (const f of [path.join(dataDir, 'player.json'), path.join(dataDir, 'fetch-meta.json')]) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      // fetch 写的是 {at, …, normalized, raw, extras}：优先用 normalized（已经归一化过），
      // 没有就退回原始响应（截包直接落的那种）。
      let p = normalizePlayer(j.normalized || j);
      if (!p) continue;
      let extras = j.extras || null;
      if (!extras) {
        try { extras = JSON.parse(fs.readFileSync(path.join(dataDir, 'player-extra.json'), 'utf8')); } catch { extras = null; }
      }
      if (extras) p = mergeExtras(p, extras);
      return p;
    } catch { /* 下一个 */ }
  }
  return null;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const p = loadPlayerProfile();
  if (!p) { console.error('没有 data/player.json —— 先跑一次 fetch.mjs'); process.exit(1); }
  for (const r of overviewRows(p)) console.log(`  ${r.label}\t${r.value}\t${r.note}`);
  if (p.radar) {
    const keys = ['acc', 'peak', 'slide', 'handTrip', 'hold', 'chord'];
    console.log('  雷达  我的 ' + keys.map((k) => k + ' ' + p.radar.mine[k]).join(' / '));
    console.log('  雷达  全服 ' + keys.map((k) => k + ' ' + p.radar.avg[k]).join(' / '));
  }
  if (p.unlockMap) console.log('  解禁跑图 ' + p.unlockMap.routes.map((r) => `${r.name} ${r.cur}/${r.max}`).join('  '));
}
