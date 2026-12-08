# v1.2 改造契约（并行开发的唯一口径）

> 本文件由主控（lead）维护。**所有子代理必须严格按本文件的字段名/文件路径/函数签名实现**，
> 不要自行改名。需要改契约，先在回报里说明，不要擅自改。

项目根：`/Users/thregren/Documents/ChatGPT/音游街抓取`
Node：`node -v` → v22.22.3（ESM，无构建步骤，无 npm 依赖）
基线快照：`data/records.json`（1145 条 / 608 谱面 / 309 首）+ `data/fetch-meta.json`
跑法：`node report.mjs --no-open`、`node chart.mjs`、`node poster.mjs`、`node covers.mjs`

## 0. 需求编号（用户提的 8 条）

| # | 需求 | 归属 |
| --- | --- | --- |
| 1 | COMMON / PICK UP 分类判定错误 → jubility 算错，改成从小程序抓取真实分类 | lead（截包）+ model-tags |
| 2 | 抓取时一并抓封面；所有出现曲名的地方显示封面 | cover-cache + report-server/client |
| 3 | 封面抓取失败的占位图 | cover-cache + report-server/client |
| 4 | 明细记录里同一首歌三难度合并成一个列表项 + 难度筛选 | report-server + report-client |
| 5 | 抓取并发提到 20/50 | fetch-core |
| 6 | 抓取进度 + 失败重试日志 | fetch-core |
| 7 | 封面本地缓存，避免重复请求 | cover-cache |
| 8 | 本地数据缓存、持久化、增量更新 | fetch-core |

## 1. 分类（scope）口径

### 1.1 权威来源
`data/song-tags.json`（新建，由 `capture.mjs` 截包生成）：

```json
{
  "generatedAt": "2026-12-08T12:00:00.000Z",
  "source": "capture",
  "roleid": "1007953",
  "capture": "data/capture/2026-12-08_12-30-00",
  "items": {
    "10000036": {
      "scope": "common",
      "title": "bass 2 bass",
      "gen": "jubeat",
      "pic": "https://music-st.wahlap.net/wazone-jubeat/release/res_out/song/<md5>.png",
      "by": "api-field:musicType",
      "at": "2026-12-08T12:31:00.000Z"
    }
  }
}
```

- `scope` 只能是 `"common"` / `"pick"`。
- `by` 记录这一条是哪来的：`api-field:<字段名>` / `api-list:<endpoint>` / `user-tab:<tab名>` / `heuristic`。
- 只有 `scope` 必填；`title/gen/pic` 有就填。

### 1.2 取值优先级（fetch.mjs 里唯一的 `scopeOf(sid)`）
1. `data/song-tags.json` → `items[sid].scope`，此时 `scopeSrc = 'tag'`
2. 回退到启发式（现有 `data/songs-meta.json` 的 gen/unlock 规则），`scopeSrc = 'guess'`
3. 都没有 → `'common'`，`scopeSrc = 'default'`

**不要删掉启发式**：它是联网失败时的兜底。但报告里必须把 `guess/default` 的来源标出来。

### 1.3 快照字段
`data/records.json` 每条新增：

| 字段 | 值 | 说明 |
| --- | --- | --- |
| `scope` | `"common"` / `"pick"` | 不变，语义同前 |
| `scopeSrc` | `"tag"` / `"guess"` / `"default"` | 新增 |

### 1.4 口径自检（model.mjs 新增导出）
`buildModel(...)` 的返回值新增 `scopeAudit`：

```js
scopeAudit: {
  charts: { tag: 0, guess: 0, default: 0 },     // 谱面数按来源
  plays:  { tag: 0, guess: 0, default: 0 },     // 记录数按来源
  flip: [                                        // 与启发式口径不一致的曲子（最多 50 条）
    { sid, title, d, tagScope: 'pick', guessScope: 'common', lv, bR }
  ],
  totals: { current: 5363.4, guessOnly: 5210.0, delta: 153.4 }  // best60 合计：现口径 vs 纯启发式
}
```

## 2. 封面（covers）

### 2.1 目录与文件（全部在 `covers/` 下，`.gitignore` 已忽略）
```
covers/by-id/<sid>.png        原图（缓存，标准文件名）
covers/thumb/<sid>.jpg        缩略图：96px 长边、JPEG q80（报告内联用；实测 ~3.7 KB/张）
covers/thumbs.json            缩略图索引 [{sid,file,bytes,w,h,fmt,at}]
covers/manifest.json          清单（见下）
covers/pics.json              harvest 收来的 sid → {pic,name,artist}（已有，保留）
covers/<曲名> [<sid>].png      人看的副本（已有行为，用硬链接，失败则复制）
```

### 2.2 manifest.json
```json
[
  {
    "sid": "10000036",
    "title": "bass 2 bass",
    "artist": "...",
    "gen": "jubeat",
    "unlock": "解禁I - KUMQUAT",
    "diffs": [1,2,3],
    "pic": "https://music-st.wahlap.net/...png",
    "file": "by-id/10000036.png",
    "thumb": "thumb/10000036.jpg",
    "bytes": 123456,
    "sha1": "…",
    "fetchedAt": "2026-12-08T…",
    "source": "detail|cache|harvest",
    "ok": true,
    "err": null
  }
]
```
`ok:false` 的条目 `thumb` 为 `null`（报告那边自动回落到占位图）。清单里**所有**曲目都要有条目，
包括没拿到封面的（`ok:false, err:"no-pic"`）。

### 2.3 lib/covers.mjs（新建，唯一实现，被 covers.mjs / fetch.mjs / report.mjs 复用）
```js
export const COVER_DIR;                       // <root>/covers
export function thumbPath(sid);               // <root>/covers/thumb/<sid>.jpg
export function loadThumbs(opts);              // → {bySid:Map<sid,{uri,bytes,w,h}>, missing, totalBytes}
export function readManifest();               // → Map<sid, entry>
export function readPics();                   // → { sid: {pic,name,artist} }
export async function syncCovers(opts);       // 见下
export async function makeThumb(src, dst);    // 缩到 128 宽，返回 {ok, bytes, how}
export function coverIndex(manifest);         // → { bySid: {sid: {thumb, rel}}, missing: [sid] }
```

`syncCovers` 选项与返回：
```js
await syncCovers({
  // 至少要给一个来源
  pics: { sid: url } | null,        // 已知封面地址（records.json 的 pic、pics.json）
  sids: [sid, ...] | null,          // 只有 id 的（从 songs-meta/tags 来）
  meta,                             // songs-meta.json（补 title/gen/unlock）
  concurrency: 6,                   // 1..16
  force: false,                     // 重下已存在的
  onProgress: (p) => {},            // {done,total,ok,failed,skipped,bytes,current}
});
// →
{ ok: n, failed: n, skipped: n, bytes: n, thumbs: n, missing: [sid], manifest: [...] }
```
行为要求：
- `by-id/<sid>.png` 存在且 > 2KB → 跳过下载（`force` 才重下）。
- 下载失败重试 3 次（指数退避 300/900/1800ms），失败条目写进 manifest 并且**不中断**整体流程。
- 缩略图：`thumb/<sid>.jpg` 存在且 mtime ≥ 原图 mtime → 跳过；否则生成。
- 缩略图生成后端优先级：`sips`（darwin）→ PowerShell + System.Drawing（win32）→ `magick`/`convert`/`cwebp`
  → 跳过并 warn（`thumb:null`）。**不允许**新增 npm 依赖，也**不要**用原图冒充缩略图（会把报告撑爆）。
- 并发默认 6，上限 16（封面站是 CDN，别打太狠）。
- 空/无效的 pic（无 http(s)）→ manifest `ok:false, err:'bad-pic'`，不重试。

## 3. 抓取（fetch-core）

### 3.1 lib/crawl.mjs（新建，纯逻辑，可注入 api，方便测试）
```js
export const MONTHS = (from, to) => [...];              // 'YYYYMM'
export async function crawlRecords({ api, months, onProgress, log });   // → [{id, playTime, songId, ...}]
export async function fetchDetails({ api, records, concurrency = 8, minConcurrency = 1,
                                     maxConcurrency = 32, sleepMs = 0, onProgress, log });  // → 明细数组
export async function repairDetails({ api, list, rounds = 3, onProgress, log });
export function pickDetail(md, ss);                     // 从 fetch.mjs 挪过来
```
`api(action, payload)` 由调用方注入；返回解析好的 JSON。所有网络错误/空详情都在这里处理。

并发要求：
- 并发数可配（`--concurrency`，默认 8），**必须能跑到 20 和 50**；上限 64。
- 自适应：连续 `nodetail`/`限流` 达到阈值（默认 6）时把并发减半（不低于 `minConcurrency`），
  连续成功 50 次再缓增；每次调整都记日志（`concurrency: 20 → 10（原因：连续 6 次空详情）`）。
- 成功路径**不要**再固定 `sleep(55)`（那是 4 线程时代的限速）；改为可选 `--sleep`。
- 进度回调至少每 10 条一次，带 `{done,total,ok,failed,rate,eta,concurrency}`。

### 3.2 增量缓存（lib/store.mjs 新建）
```
data/cache/details.json      { "<id>": {playTime, at, d: pickDetail对象} }   原子写（tmp+rename）
data/cache/lists/<yymm>.json { at, pages: [...], total }
```
- `--fresh` 忽略缓存；默认命中缓存就不发请求。
- 详情缓存只在 `rating != null` 时写入。
- 缓存命中也要计入进度（`cache: n`）。
- 月度列表缓存 TTL：当月 10 分钟，历史月份 24 小时。

### 3.3 日志（需求 6）
```
data/logs/fetch-<时间戳>.ndjson   一行一个事件（机器读）
data/logs/fetch.log              追加的人类可读日志（每次运行写一段，带 start/done 分隔）
```
事件类型（与 `lib/progress.mjs` 的 `emit()` 并行，两套都要发）：
`start` `phase` `crawl` `details` `retry` `concurrency` `cover` `save` `done` `error`。
`retry` 必须带 `{scope:'detail'|'list'|'cover', key, attempt, maxAttempts, reason, waitMs}`。
TTY 下面再打一行会覆盖的进度条：`详情 812/1145  71%  38/s  ETA 9s  并发 20  失败 3`。
非 TTY（GUI 宿主）不打进度条，只发事件。

### 3.4 fetch.mjs 编排改动
- `crawl()/details()/repair()` 挪进 `lib/crawl.mjs`，fetch.mjs 只保留 `api()` 注入与编排。
- `scopeOf(sid)` → 按 §1.2 三级取值，写 `scope` + `scopeSrc`。
- 详情抓完后调用 `syncCovers({ pics, sids, meta, concurrency: 6 })`（需求 2+7）；
  `--no-covers` 可跳过。
- 新增参数：`--concurrency <n>`、`--fresh`、`--no-covers`、`--covers-only`、`--since YYYYMM`。
- `data/fetch-meta.json` 追加：`scopeSrc` 分布、`concurrency`、`cacheHits`、`covers:{ok,failed}`、`durationMs`。

## 4. 报告（report-server / report-client）

### 4.1 记录行 schema（`report.mjs` 压缩数组）
现有下标（改动只能**追加**，不能改已有下标含义，否则客户端要同步改）：

| idx | 字段 | 备注 |
| --- | --- | --- |
| 0 | t | Unix 秒 |
| 1 | sid | 曲目 id |
| 2 | d | 难度 1/2/3 |
| 3 | lv | 定数 |
| 4 | rate | 达成率 |
| 5 | sc | 分数 |
| 6 | rating | 单曲 jubility |
| 7 | title | 曲名 |
| 8 | scope(0/1) | 0=COMMON 1=PICK UP |
| 9 | gen | 世代 |
| 10 | fc | 是否 FC |
| 11 | delay | 判定延迟 |
| 12 | hard | HARD 模式 |
| 13 | name | 接口原名 |
| 14 | artist | 作者 |
| 15 | jud | 判定对象 |
| 16 | combo | 最大连击 |
| 17 | notes | 物量 |
| 18 | marker | 标记 id |
| 19 | exc | EXC |
| 20 | fast/slow… | 现状为准 |

> 实际下标以 `report.mjs` 的 row 构造为准，report-server 负责把**最终表**写进 `docs/row-schema.md`
> 并把本表更新到一致；report-client 只读这张表。

新增（追加在末尾，客户端按位读前先判断 `r.length`）：
- `[N]` = `scopeSrc`（`'tag'|'guess'|'default'`）
- `[N+1]` = `cover`（`'1'` 有缩略图 / `''` 没有）

### 4.2 曲目封面渲染（内联 base64，不引用外部文件）
`report.html` 的卖点是「单文件、双击即看」，所以缩略图**内联**：

- 新增 `lib/report-payload.mjs`：把 `report.mjs:156-206` 的 `buildPayload` 抽出来并 `export`，
  方便测试 import（现在 `report.mjs` 顶层直接 `main()`，测不了）。
- payload 的 `songs[sid]` 从 `{t,g}` 扩成 `{t,g,c?}`，`c` = `data:image/jpeg;base64,…`
  （来自 `lib/covers.mjs` 的 `loadThumbs()`；缺失就**不要有** `c` 这个键，不要写空串）。
  实测 309 首 × ~3.7 KB × 4/3 ≈ +1.4 MB，报告从 11.3 MB 涨到 ~12.7 MB（字体占 10.6 MB，可接受）。
- 统一用 `coverHtml(sid, size)`（`report.mjs` 与 `report-client.js` 各一份、行为一致）：
  ```html
  <img class="cover" src="data:…" width="40" height="40" alt="" loading="lazy" decoding="async">
  <!-- 没图时 -->
  <span class="cover cover-empty" aria-hidden="true">♪</span>
  ```
- CSS（加在 `lib/report.css` 变量区）：
  ```css
  --cover-size: 40px; --cover-radius: 8px;
  .cover{width:var(--cover-size);height:var(--cover-size);border-radius:var(--cover-radius);
         object-fit:cover;flex:0 0 auto;background:var(--tint)}
  .cover-empty{display:inline-flex;align-items:center;justify-content:center;
         border:1px solid var(--hair);color:var(--ink3);font-size:14px}
  @media (max-width:520px){:root{--cover-size:32px;--cover-radius:6px}}
  @media print{.cover{display:none}}
  ```
  占位图**纯 CSS**，不用图片文件（这样 14 套主题都能自动配色，且 0 字节）。
- 曲名旁一律「封面 + 曲名」两列布局（`display:flex;gap:8px;align-items:center`），别用 background-image。
- 明细表行高会变，`line-height`/`padding` 跟着调；表格别被 40px 图挤爆。

### 4.2b 玩家区（v1.2 追加，用户 12-08 截图提的需求）
四块卡，按顺序，缺数据就跳，全部受 `--no-player` 控制：

| 卡 | 数据 | 模块 |
| --- | --- | --- |
| 玩家概览（jubility / 全网排名 / 综合排名 / 拥有歌曲 / 完成成就 / 等级 / 徽章） | `player_info` + `rank_role` | `lib/player-profile.mjs` → `loadPlayerProfile()` / `overviewRows()` |
| 综合能力图谱（六维雷达，我的 vs 全服平均） | `player_info.radar` / `serverRadarAvg` | `lib/radar-player.mjs` → `radarSvg()` / `radarRows()` |
| 评级次数（EXC/SSS/SS/S/A/B/C/D/E 九格 + 占比条） | `player_info.gradeStat` + `rank_grade` 图标 | `lib/grade-icons.mjs` → `gradeRows()` / `loadGradeIcons()` |
| 歌曲解禁进度（RAINBOW/CHERRY/KUMQUAT/LIME/BLUEBERRY 五条路线） | `music_map` | `lib/unlock-map.mjs` → `unlockCardHtml()` |

实测基线（2026-12-08，roleid 1007953）：jubility 5300.9 VIOLET · 全网 #708 · 综合 #163 ·
拥有歌曲 464（曲库 499）· 完成成就 145（31.3%）· 等级 54 · 徽章 128 · 评级 EXC 2 / SSS 90 / SS 134 /
S 176 / A 66 / B 27 / C 9 / D 0 / E 109（合计 613）· 解禁 20/61（23.10 / 91.70 / 16.70 / 25.00 / 8.30%）。

### 4.3 明细记录：按歌曲分组（需求 4）
- 默认「按歌曲分组」视图：一行 = 一首歌，单元格依次是 `BASIC / ADVANCED / EXTREME` 三格
  （每格：定数、达成率、单曲值、局数；没打过的格子显示「—」并置灰）。点一行展开 = 该曲的全部记录。
- 顶部新增视图切换：`分组 / 平铺`（默认分组）；难度筛选 chip 沿用现有 `data-diff` 机制，
  分组视图下按「该曲至少要有一个被选难度」过滤，展开里只显示被选难度的记录。
- 排序：分组视图按「三难度里最好的单曲值」默认降序，可点其它列。
- 分页：分组视图按曲目数分页（**每页 30 首**，`GROUP_PER=30`）。
- 展开面板显示该曲**实际打过的全部难度**（不受难度 chip 过滤，chip 只决定"哪些歌留下"）。
- 分组表只有 **2 列**（`曲目 | BASIC/ADVANCED/EXTREME`），三个难度格放在同一个 `<td>` 的 `.diff-cells` 里；
  `<th>` 数量与展开行 `colspan` 必须由同一个函数算（`recordColSpan(view)`）。
- 平铺视图 = 现有行为，保持不变（回归测试要盯）。

## 5. 验收（每条都要能跑）
```bash
node report.mjs --no-open          # 出 out/report.html；分组视图 + 封面 + 占位图都对
node chart.mjs --svg-only          # 不炸（有封面的地方可选显示）
node poster.mjs --svg-only         # 不炸
node covers.mjs --list             # 只读清单
node covers.mjs                    # 下载 + 缩略图 + manifest
node tests/*.mjs / node --test     # 现有 + 新增测试全绿
```
禁止：改 `run.command`/`run.bat` 的对外语义、删现有导出、加 npm 依赖、git commit。
