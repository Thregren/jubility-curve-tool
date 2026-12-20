import { gradeRows } from './grade-icons.mjs';

// 网页与图片共用统计结果，图片按当前主题在浏览器中重新排版。
export function buildImageExports(model, { profile, unlockMap, mapIcons } = {}) {
  const pools = [model.dayModel.finalCommon, model.dayModel.finalPick].map((pool) =>
    pool.map(({ sid, d, lv, rate, rating }) => ({ sid, d, lv, rate, rating })));

  const unlock = unlockMap && {
    unlocked: unlockMap.unlocked, total: unlockMap.total,
    routes: unlockMap.routes.map(({ id, name, cur, max, pct, color }) => ({
      name, cur, max, pct, color, icon: mapIcons?.byId?.get(id)?.uri,
    })),
  };

  return { grades: gradeRows(profile), ePlays: model.ePlays, zeroPlays: model.zeroPlays ?? 0, unlock, pools };
}
