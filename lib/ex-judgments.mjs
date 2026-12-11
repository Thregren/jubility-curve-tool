// 游玩分析的三个附加字段：分段表现 segments、判定稳定性 timing、完整 EX 判定 exJud。
//
// 数据来源都是同一局 `play_record_detail` 的 `data.musicDetail.song_score`（沿用现有详情请求，
// 不额外发请求）。外层 `data.musicDetail.musicGraph` 是谱面密度，另有用处，不是这里的分段表现。
//
// 契约（字段名区分大小写）：
//   musicGraph                              → segments  40 字符 Base64URL
//   judgeErrors                             → timing    15 个数字的数组
//   exJPerfect/exPerfect/exGreat/exGood/…   → exJud     六个计数的对象
//   exScore                                 → ex        沿用旧字段，在 fetch.mjs 里写
//
// 三档语义（网站显示用）：原值 1/2/3/100 编码成 0/1/2/3，前三档是偏低/中/较高，100 是「状态未知」。
// 编码失败（长度不对、出现别的原值）就整条省略字段，不要写半截数据——网站那边按「有就画、没有就跳过」处理。
import fs from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

// 单局记录里由本模块负责的字段，顺序即写盘时的插入顺序
export const PLAY_ANALYSIS_FIELDS = ['exJud', 'segments', 'timing'];

// ---------------------------------------------------------------- 完整 EX 判定

const EX_FIELDS = {
  jp: 'exJPerfect', p: 'exPerfect', g: 'exGreat', gd: 'exGood', po: 'exPoor', ms: 'exMiss',
};

/**
 * 六个 EX 计数 → {jp,p,g,gd,po,ms}。
 * 六项齐全、都是非负整数、合计在 1..1,000,000 才认；全零是接口的占位（这局没有 EX 判定），
 * 返回 null 让调用方省略字段。合计大于 0 时 `jp: 0` 是真 0，要留。
 */
export function readExJudgments(score) {
  const counts = {};
  let total = 0;
  for (const [key, field] of Object.entries(EX_FIELDS)) {
    const count = score?.[field];
    if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return null;
    counts[key] = count;
    total += count;
  }
  return total > 0 && total <= 1_000_000 ? counts : null;
}

// ---------------------------------------------------------------- 分段表现

// 120 个两比特值正好 40 个 Base64URL 字符（30 字节）
const SEGMENT_COUNT = 120;
const SEGMENT_PALETTE = new Map([[1, 0], [2, 1], [3, 2], [100, 3]]);

/**
 * 120 段游玩表现 → 40 字符 Base64URL（无填充）。
 * 每四段写一个字节，第一段放最高两位。长度或原值不符返回 null。
 */
export function packSegments(graph) {
  if (!Array.isArray(graph) || graph.length !== SEGMENT_COUNT) return null;
  const bytes = Buffer.alloc(SEGMENT_COUNT / 4);
  for (let i = 0; i < graph.length; i++) {
    const code = SEGMENT_PALETTE.get(graph[i]);
    if (code === undefined) return null;
    bytes[i >> 2] |= code << (6 - (i & 3) * 2);
  }
  return bytes.toString('base64url');
}

// ---------------------------------------------------------------- 判定稳定性

// 分桶边界：第一桶 x < -60，中间桶左闭右开，最后一桶 x >= 60（共 11 桶）
const TIMING_EDGES = [-60, -40, -25, -12, -4, 4, 12, 25, 40, 60];

/**
 * 逐音符偏差数组 → [样本数, P10, P50, P90, 桶0…桶10]。
 * 百分位用排序后的原值按 (n-1)×p 线性插值，四舍五入到 0.1 ms；网站用 P90-P10 画中间 80% 宽度。
 * 空数组、非有限值、超 ±10,000 ms、样本数不在 1..1,000,000 都返回 null（省略字段）。
 */
export function summarizeTiming(values) {
  if (!Array.isArray(values) || !values.length || values.length > 1_000_000) return null;
  if (!values.every((value) => Number.isFinite(value) && Math.abs(value) <= 10_000)) return null;

  const bins = Array(TIMING_EDGES.length + 1).fill(0);
  for (const value of values) {
    // findIndex 给的是「第一个严格大于该值的边界」→ 落在左闭右开的桶里
    const edge = TIMING_EDGES.findIndex((limit) => value < limit);
    bins[edge < 0 ? TIMING_EDGES.length : edge]++;
  }

  const ordered = values.slice().sort((a, b) => a - b);
  const percentile = (fraction) => {
    const index = (ordered.length - 1) * fraction;
    const start = Math.floor(index);
    const span = ordered[Math.ceil(index)] - ordered[start];
    return Math.round((ordered[start] + span * (index - start)) * 10) / 10;
  };
  return [ordered.length, percentile(0.1), percentile(0.5), percentile(0.9), ...bins];
}

// ---------------------------------------------------------------- 一条详情的三个字段

/**
 * 从 `song_score` 一次取出三个字段，取不到的直接不出现（对象键缺席 = 该局没有这项数据）。
 * @param {object} score `data.musicDetail.song_score`
 * @returns {{exJud?:object, segments?:string, timing?:number[]}}
 */
export function readPlayAnalysis(score) {
  const values = {
    exJud: readExJudgments(score),
    segments: packSegments(score?.musicGraph),
    timing: summarizeTiming(score?.judgeErrors),
  };
  const out = {};
  for (const field of PLAY_ANALYSIS_FIELDS) if (values[field] != null) out[field] = values[field];
  return out;
}

// ---------------------------------------------------------------- 旧记录补档

/**
 * 同一局的匹配键：id + playTime + songId + 基础难度（diff & 7）+ 普通分。
 * `diff` 高位带着谱面难度档，只比低三位才是同一张谱。
 * 任一项不像样就返回 null（这行归档不参与补档，宁可缺也别错配）。
 */
function archiveKey(id, time, song, difficulty, score) {
  if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || !/^(0|[1-9][0-9]{0,19})$/.test(String(id))) return null;
  if (!Number.isSafeInteger(time) || time <= 0 || song == null) return null;
  if (!Number.isInteger(difficulty) || difficulty < 1 || !Number.isInteger(score)) return null;
  return JSON.stringify([String(id), time, String(song), difficulty & 7, score]);
}

/**
 * 从原始响应归档（data/raw/details-*.ndjson）给已有记录补 segments/timing/exJud，只补缺少的字段。
 *
 * - 只认同一局：id + playTime + songId + 基础难度 + 普通分全对上。
 * - 同局在不同归档里对某个字段给出不同值时，该字段留空（不猜）。
 * - 幂等：三字段齐全的记录直接跳过，重复跑不会改动数据。
 *
 * @param {Array<object>} records 会被就地修改
 * @param {string} rawDir 归档目录
 * @param {(file:string, error:Error)=>void} [onError] 读文件失败时的回调（缺目录不算错）
 * @returns {Promise<number>} 补到字段的记录条数
 */
export async function backfillPlayAnalysis(records, rawDir, onError = () => {}) {
  const missing = new Map();
  for (const play of records) {
    if (play == null || typeof play !== 'object') continue;
    if (PLAY_ANALYSIS_FIELDS.every((field) => play[field] != null)) continue;
    const key = archiveKey(play.id, play.t, play.sid, play.d, play.sc);
    if (key == null) continue;
    if (!missing.has(key)) missing.set(key, []);
    missing.get(key).push(play);
  }
  if (!missing.size) return 0;

  let files;
  try {
    files = await readdir(rawDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') onError('raw', error);
    return 0;
  }

  const matches = new Map();
  for (const file of files) {
    if (!file.isFile() || !/^details-.+\.ndjson$/.test(file.name)) continue;
    const input = fs.createReadStream(path.join(rawDir, file.name));
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const detail = row?.musicDetail;
        const score = detail?.song_score;
        const key = archiveKey(row?.id, row?.playTime, detail?.songId, detail?.diff, score?.score);
        if (key == null || !missing.has(key)) continue;
        const analysis = readPlayAnalysis(score);
        const merged = matches.get(key) ?? {};
        for (const field of PLAY_ANALYSIS_FIELDS) {
          if (analysis[field] === undefined) continue;
          if (merged[field] === undefined) merged[field] = analysis[field];
          // 两个归档对同一局给出不同答案 → 只把这个字段作废，别的字段照补
          else if (merged[field] !== null && JSON.stringify(merged[field]) !== JSON.stringify(analysis[field])) {
            merged[field] = null;
          }
        }
        matches.set(key, merged);
      }
    } catch (error) {
      onError(file.name, error);
    } finally {
      lines.close();
      input.destroy();
    }
  }

  let filled = 0;
  for (const [key, analysis] of matches) {
    for (const play of missing.get(key)) {
      const fields = PLAY_ANALYSIS_FIELDS.filter((field) => play[field] == null && analysis[field] != null);
      for (const field of fields) play[field] = analysis[field];
      if (fields.length) filled++;
    }
  }
  return filled;
}
