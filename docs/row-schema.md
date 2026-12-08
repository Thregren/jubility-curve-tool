# 报告 payload 行 schema（`window.DATA`，v1.2）

> 契约 `docs/dev-contract-v1.2.md` §4.1 要求「实际下标以 `report.mjs` 的 row 构造为准，
> report-server 负责把最终表写进 `docs/row-schema.md`」——这份就是那个最终表。
> 生产方：`lib/report-payload.mjs` 的 `buildPayload()`（`report.mjs` 只负责调用）。
> 消费方：`lib/report-client.js`（浏览器侧）。

## 铁律

1. 记录行（`recs[i]`）只许**追加**，已有序号的语义**永不改**；客户端读新字段前先判长度。
2. `songs[sid]` 的键顺序固定 `t, g, c?`；没有缩略图时**不要写 `c`**（不写空串）。
3. 整个 payload 会被 `JSON.stringify` 后拼进 `<script>`，`<` 一律转义成 `\u003c`；
   数据里不要塞未转义的 HTML，更不要塞原图（缩略图单张 ≤ 32 KB，见 `lib/covers.mjs`）。

## `recs[i]` —— 19 元组

| idx | 含义 | 来自 `normalize()` 的行字段 | 类型 / 取值 |
| --- | --- | --- | --- |
| 0 | 时刻 | `t` | Unix 秒 |
| 1 | 曲目 id | `sid` | string |
| 2 | 难度 | `d` | 1 BASIC / 2 ADVANCED / 3 EXTREME |
| 3 | 定数 | `lv` | number（可能带小数） |
| 4 | 达成率 | `rate` | number，百分数（93.08 表示 93.08%） |
| 5 | 分数 | `sc` | number |
| 6 | 世代 | `g` | string，缺省 `''` |
| 7 | 单曲 jubility | `rating` | number，优先服务端值 |
| 8 | 榜池 | `scope === 'pick'` | 0 COMMON / 1 PICK UP |
| 9 | FC | `fc` | 0/1 |
| 10 | 判定延迟 | `delay` | number 毫秒或 `null` |
| 11 | HARD | `hard` | 0/1 |
| 12 | EXC | `exc` | 0/1 |
| 13 | 最大连击 | `combo` | number |
| 14 | EASY | `easy` | 0/1 |
| 15 | SLOW | `slow` | number |
| 16 | FAST | `fast` | number |
| 17 | 明细对象 | 见下 | object |
| 18 | **分类来源** | `scopeSrc` | `'tag'` / `'guess'` / `'default'`（v1.2 追加，缺省按 `'guess'`） |

`recs[i][17]` 的键：
`{jud:{p,g,gd,po,ms}, notes, duration, off, miss, comboRate, nps, ex, pb}`
—— `jud` 是五类判定计数，`duration` 是曲长秒数，`off`/`miss` 是占比（0–1），
`comboRate` = 最大连击 ÷ 物量，`nps` 是密度，`ex` 是 EX 分，`pb` = 这一局是不是该谱面的个人最佳。

## `songs[sid]`

| 键 | 含义 |
| --- | --- |
| `t` | 曲名（原文，已按需要由客户端转义） |
| `g` | 世代，可能为 `''` |
| `c` | 可选，缩略图的 data URI，如 `data:image/jpeg;base64,…`；**只有真的有图时才出现** |

只包含快照里**被打过**的曲目（当前 309 首），不是全曲库。

## `charts[i]`（对象，不是数组）

`sid, d, lv, scope` + `br` 最佳达成率 / `bR` 最佳单曲值 / `bS` 最高分 / `gr` 成绩段 /
`p` 局数 / `vp` 有效局数 / `in` 是否在榜 / `cut` 入榜门槛 / `gap` 差入榜 /
`rte` 需要达成率 / `sens` 每 +1% 收益 / `bench` 基准达成率 / `bg` 基准差 /
`pot` 潜力 / `f` 首打日期 / `l` 最近日期 / `ids` 在榜天数 / `rk` 排名。

## 其它顶层键

`meta`（含 `generatedAt` / `fetchedAt` / `records` / `charts` / `days` / `first` / `last` /
`total` / `poolSize` / `gens`）、`churn`、`habits`、`breakdowns`、`weakness`、
`check`（客户端自检用的三个数）、`daily`。

## 与契约 §4.1 旧表的差异

契约 §4.1 的示意表（6=rating、7=title、8=scope、9=gen…）与代码历史不一致，**以本文件为准**：
当前实现是 6=`g`、7=`rating`、9=`fc`、10=`delay`、11=`hard`、12=`exc`、13=`combo`、
14=`easy`、15=`slow`、16=`fast`、17=明细对象。

契约里提到的 `[N+1] = cover ('1'|'')` **没有实现**：客户端直接从 `songs[sid].c` 判断有没有图，
行上再放一个冗余标记没有消费者（report-client 已确认不读 `r[18]`，更不读 `r[19]`）。
如果以后有第三方消费者需要，按「追加」规则加在 `[19]` 即可，不影响现有客户端。
