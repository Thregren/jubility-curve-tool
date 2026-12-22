export const DIMS = [
  { key: 'acc', cn: '判定准度', en: 'ACC' },
  { key: 'peak', cn: '难度掌握', en: 'PEAK' },
  { key: 'slide', cn: '钢琴押', en: 'SLIDE' },
  { key: 'handTrip', cn: '出张', en: 'HAND-TRIP' },
  { key: 'hold', cn: '长押', en: 'HOLD' },
  { key: 'chord', cn: '同时押', en: 'CHORD' },
];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// 从 player.json（或其 data 部分）里挑出雷达需要的字段；缺了就当没有。
export function radarOf(player, depth = 0) {
  if (!player || typeof player !== 'object' || depth > 4) return null;
  // 常见的包装层：{data:{…}} / {raw:{…}} / {profile:{…}} / {player_info:{…}} —— 逐层剥
  if (!player.radar && !player.serverRadarAvg) {
    for (const k of ['data', 'raw', 'profile', 'player', 'player_info', 'playerInfo']) {
      const v = player[k];
      if (v && typeof v === 'object') {
        const got = radarOf(v, depth + 1);
        if (got) return got;
      }
    }
    return null;
  }
  const src = player;
  let mine = (src && src.radar) || null;
  let avg = (src && src.serverRadarAvg) || null;
  // 也吃「已经归一化过」的形状：{ radar: { mine:{acc,…}, avg:{acc,…}, dimInfo, totalSongs } }
  if (mine && typeof mine === 'object' && mine.mine && typeof mine.mine === 'object') {
    avg = (mine.avg && typeof mine.avg === 'object') ? mine.avg : avg;
    mine = mine.mine;
  }
  if (!mine && !avg) return null;
  const pick = (o) => {
    const out = {};
    for (const d of DIMS) { const v = num(o && o[d.key]); if (v != null) out[d.key] = v; }
    return out;
  };
  const dimInfo = {};
  const dimSrc = (mine && mine.dimInfo) || (src.radar && src.radar.dimInfo) || null;
  if (dimSrc && typeof dimSrc === 'object') {
    for (const d of DIMS) {
      const x = dimSrc[d.key];
      if (x && typeof x === 'object') {
        dimInfo[d.key] = {
          count: num(x.count),
          total: num(x.total),
          efficiency: num(x.efficiency),
        };
      }
    }
  }
  const m = pick(mine), a = pick(avg);
  if (!Object.keys(m).length && !Object.keys(a).length) return null;
  return {
    mine: m,
    avg: a,
    dimInfo,
    totalSongs: num(mine && mine.totalSongs),
    efficiency: num(mine && mine.efficiency),
    isAvailable: !(mine && mine.isAvailable === false),
  };
}
