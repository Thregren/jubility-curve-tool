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
