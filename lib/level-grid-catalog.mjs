import fs from 'node:fs';
import path from 'node:path';
import { TEN_LV } from './level-grid.mjs';

const ROOT = path.dirname(import.meta.dirname);
const DATA_DIR = path.join(ROOT, 'data');
const AUTO_META = 'songs-meta.auto.json';
export const LEVEL_10_ASSET_DIR = path.join(ROOT, 'assets', 'level-10');

function readCatalog(file) {
  try {
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (catalog?.items && typeof catalog.items === 'object' && !Array.isArray(catalog.items)) return catalog;
  } catch { /* 没有可用曲库 */ }
  return null;
}

export function loadLevel10Catalog(stateDir = DATA_DIR) {
  const bundled = readCatalog(path.join(LEVEL_10_ASSET_DIR, 'catalog.json'));
  const current = readCatalog(path.join(stateDir, AUTO_META))
    ?? (path.resolve(stateDir) === DATA_DIR ? null : readCatalog(path.join(DATA_DIR, AUTO_META)));
  const charts = new Map();
  for (const catalog of [bundled, current]) {
    for (const [sid, item] of Object.entries(catalog?.items ?? {})) {
      for (const d of [1, 2, 3]) {
        const lv = Number(item?.lv?.[d]);
        if (!Number.isFinite(lv) || lv < TEN_LV) continue;
        const key = sid + '_' + d;
        const previous = charts.get(key);
        charts.set(key, {
          sid, d, lv: Math.round(lv * 10) / 10,
          title: item.title || previous?.title || sid,
          gen: item.gen || previous?.gen || '',
        });
      }
    }
  }
  return { charts: [...charts.values()], at: current?.at || '' };
}
