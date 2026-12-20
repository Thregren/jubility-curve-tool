# 音游街 游玩 & jubility 透视工具（macOS / Windows）

把你自己账号在「音游街 → 音乐魔方」里的游玩记录抓下来，算成三样东西：

| 产物 | 用途 |
| --- | --- |
| **`out/report.html`** | 离线交互报告：玩家概览（jubility / 全网排名 / 拥有歌曲 / 完成成就）、综合能力图谱、评级次数、歌曲解禁进度、逐日趋势、透视表、best60 榜单、谱面库和单局明细。**曲名旁边带封面**，明细默认平铺，可按歌曲分组。双击打开，字体内嵌 |
| `out/jubility-curve.png` | 横版看板图（电脑上看全貌）：主曲线 / 定数×达成率 / 练琴量 vs 涨幅 / 月度成绩构成 / 时段×星期 / 判定延迟 / 逐日表，另留 `.svg` |
| `out/mobile-poster.png` | **手机长图**（1080 宽竖向瀑布流，约 6268 高）：给手机翻看/分享排版，含 **10 级定数一览**（曲绘 + 达成率，含未游玩谱面） |
| `out/pivot/*.csv` | 明细、谱面库、best60、常用交叉表 —— Excel / Numbers 直接开 |

![曲线](out/jubility-curve.png)

## 单文件桌面版（推荐给不装 Node 的人）

`dist/<时间戳>-v<版本>/` 下是打包好的桌面版：macOS 双击 `音游街抓取-v<版本>.app`，Windows 双击
`yyj-v<版本>-windows-x64.exe`。程序自带 Node 运行时，打开一个引导窗口，带你走
「检查环境 → 装根证书 → 登录微信 → 重开小程序 → 抓取 → 生成 HTML 报告」。
桌面版将报告、CSV 和原始快照归档到 `YYYY-MM-DD_HH-MM-SS-v<版本>/`。可从归档的 `report.html` 按当前主题下载图片，报告页脚标注工具版本。

从源码重打：`node desktop/build.mjs`。桌面和 CLI 打包默认读取仓库根目录的 `VERSION`（详见 [desktop/README.md](desktop/README.md)）。

## 上传到谱面查看器（可选）

本机已有抓取过的快照时，可以直接上传到 **ub.thregren.world**，**不需要重新抓取**，也不用手动导出。桌面工具在首页、证书页、微信步骤页和完成页都提供「上传到谱面查看器」入口（检测到本地已有 `records.json` 就会显示上传按钮）；命令行直接运行 `node upload.mjs` 即可上传 `data/`（或 `YYJ_STATE_DIR`）里的现有数据。

上传前会在本机做格式和内容检查，不合格的文件不会发出去：`records.json` 逐条检查必填字段、时间戳、歌曲编号、难度、定数、分数/达成率/单曲值/评级范围、判定计数合计等；`player.json` 检查 `normalized.name`、快照时间与数值字段；头像检查 PNG 签名/块 CRC/像素数据解压与尺寸限制，JPG/WebP/超限或损坏的头像会先用系统工具转成 512px 静态 PNG，转不了就跳过并在界面说明。

1. 在浏览器打开 [ub.thregren.world](https://ub.thregren.world) 并登录谱面查看器；
2. 进入 **「我的账号 → 外部工具上传 → 生成令牌」**，复制生成的令牌；
3. 回到桌面工具，在完成页的「上传到谱面查看器」里粘贴令牌并点「保存令牌」（CLI 用 `node upload.mjs --save-token`，输入不回显）；
4. 点「上传本地数据到谱面查看器」（或 `node upload.mjs`）。令牌每个账号同时只有一个，90 天有效，重新生成或撤销后旧令牌立即失效；如果服务器返回 401/403（令牌无效），界面会提示并给出链接，需要到网站「我的账号 → 外部工具上传」重新生成令牌，再回工具里粘贴保存。

令牌只存系统凭据库（macOS 登录钥匙串 / Windows 凭据管理器 / Linux libsecret），不写文件、不进 URL 或日志。上传顺序固定为 `records.json` → `player.json` → `avatar.png`，每次只发一个文件的原始字节；JPG/WebP 或超限头像会先转成 512px 静态 PNG，转不了就跳过头像。原始文件会完整传到网站，服务端只保存支持的资料字段；只有你主动点击上传或运行 `upload.mjs` 时才会联网发送。

```bash
node upload.mjs --save-token     # 保存令牌（从 stdin 或隐藏输入读取）
node upload.mjs                  # 上传 data/（或 YYJ_STATE_DIR）下的当前快照
node upload.mjs --status-json    # 是否已配置令牌（不打印令牌）
node upload.mjs --clear-token    # 清除令牌
```

网络超时与 502/503/504 会有限次数退避重试（优先遵循 `Retry-After`），其它错误立即停止；只重试失败的文件。

## 开箱即用：不需要先装任何东西

- **不需要装 Node**：`runtime/<平台>/node` 是随目录带的运行时，启动器优先用它（系统装了 Node 也不会被抢用，除非目录里没有）。
  离线分发时把 `runtime/` 一起拷走即可；在联网机器上补某个平台：

  ```bash
  node scripts/fetch-runtime.mjs                    # 当前平台
  node scripts/fetch-runtime.mjs --plat win32-x64   # 再补一个 Windows
  ```

- **Windows CLI 包**：`node scripts/package.mjs` 会打出 `dist/<时间戳>-v<版本>/yyj-v<版本>-windows-x64-cli.zip`（含运行时、代码、字体和说明，不含证书或私钥）。解压后双击 **`run.bat`**。
- **内嵌中英日无衬线字体**。使用 Noto Sans CJK 可变字体，授权为 SIL OFL 1.1。HTML 和两张 SVG 会嵌入核心字形及当前内容用到的扩展字形。含假名的曲名会使用日文字形。本地查看和出图可离线运行。 [Noto Sans CJK](https://github.com/notofonts/noto-cjk/tree/main/Sans)
- **证书不需要 openssl**：`lib/x509.mjs` 是纯 Node 写的 X.509 v3 生成器（RSA-2048 + SHA-256、CA/叶子、SAN、
  basicConstraints、keyUsage、EKU、SKI/AKI 都齐），Windows 上直接可用；`certs/` 里没有证书时 `fetch.mjs` 会自己生成。

- **不需要装浏览器出图**：有 Chrome / Edge / Brave / Arc 就用无头模式截图；没有的话 macOS 退回系统自带的 Quick Look 渲染，Windows 一定自带 Edge。
- **使用时不需要 openssl / Python / npm**：运行时使用 Node 自带的 `https`/`tls`，证书在首次使用时本机生成。
- **不需要联网看数据**：透视板是单个自包含 HTML（数据内嵌、样式内联、零外部请求），断网、拷到别的机器上都一样看。

## 一分钟版

```bash
# macOS：双击 run.command；Windows：双击 run.bat
./run.command
```

它会依次做三件事，中途只有一步需要你配合：

1. **抓数据** —— 窗口里提示后，在**微信**里把「音游街」**完全关掉再打开**（冷启动，进首页即可，
   **不用点歌曲**）。看到「已截到登录态」就可以离开小程序了，剩下 1–3 分钟它自己跑（别关窗口）。
   10 分钟内抓过的话连这一步都不用：程序会直接复用 `data/token-store.json` 里的登录态。
2. **出图** —— `out/jubility-curve.png`（2400 逻辑像素宽，@2x 输出 4800 像素宽，高度随数据变化）。
3. **出长图 + 透视板** —— `out/mobile-poster.png`（手机长图）和 `out/report.html`，跑完自动打开网页。

> 抓那几分钟**别把小程序留在前台**：它会和抓取抢每秒 7~8 次的接口配额。token 过期会自动热加载，不用重启。

## 几个视图看什么

### 玩家概览
首屏是账号档案：**jubility 5300.9（VIOLET）· 全网排名 #708 · 拥有歌曲 464 · 完成成就 145 · 等级 54 · 徽章 128**，
下面三块并排：**综合能力图谱**（六维雷达，我的 vs 全服平均，含差值表与达标谱面数）、**评级次数**（EXC 至 D 的谱面分布，另列游玩记录中的 E 级局数；0 分 / 未完成记录单独计数，不算 E 级）、
**歌曲解禁进度**（RAINBOW / CHERRY / KUMQUAT / LIME / BLUEBERRY 五条跑图路线，带进度条和水果图标）。
玩家资料来自 `player_info`、`rank_role` 和 `music_map`。九档评级的星标随程序发布。E 级成绩（1–499,999 分）与 0 分 / 未完成记录都保留在原始快照中，分别单独计数（`ePlays` / `zeroPlays`）；0 分不算 E 级，也不参与统计。

### 概览
网页首屏显示 best60 趋势、两个榜池的合计与槽位、关键数据及近期个人最佳。点击曲线上的日期可查看当天的记录，横版看板和手机长图可从页首下载。

### 手机长图
`out/mobile-poster.png` 是给手机看的竖版：当前 best60 的大字、曲线、六个关键指标、每日游玩量、best60 前十、
jubility 构成、逐日判定延迟（有数据时）、最近刷新的个人最佳。1080 宽、@2x 输出，微信里翻看或存相册都清楚。

### 游玩透视
交叉统计可从常用视图直接查看每月游玩、时段分布或定数表现。展开「自定义与筛选」可交换行列、选择指标或缩小记录范围。

- 行 / 列维度：月份、周、日期、难度、定数、定数段、世代、分类（COMMON / PICK UP）、成绩段、时段、星期、曲目、谱面
- 度量：游玩次数、谱面数、曲目数、平均/最佳达成率、平均/最佳单曲值、单曲值合计、平均/最高分、EXC 次数、SSS 及以上
- 筛选：日期区间、难度、分类、世代、关键词（曲名 / 难度 / 世代）。关键词可在两个视图修改，筛选同步应用到「游玩透视」和「明细记录」
- 点击曲名可查看整首歌的全难度记录，再通过明细页的难度按钮筛选。
- 游玩统计使用 D 及以上成绩。平均 FAST、SLOW 和判定延迟使用有值的记录，缺少数据时显示「—」
- 单元格颜色深浅表示数值高低，右侧合计条方便比较游玩量。点击单元格或汇总值可查看对应记录和详细统计。
- 预置视图：月×难度、定数段×成绩段、世代×难度、时段×星期、难度×成绩段
- **逐日一览**：每个游玩日一行 —— 局数、有效局、新谱面、刷新 PB、入榜门槛、best60 合计与增量、平均达成率、
  以及（有数据时）**当天所有局的平均判定延迟**
- 底下还有时段/星期/成绩段/重复度分布，以及上机习惯（会话数、单次最长、日均、重复谱面）

### jubility 透视
- **历史曲线**：可看生涯、近 30 天或近 7 天的 best60 总量和增量。最近时段以快照内最后一个游玩日为截止。
- **best60 逐槽拆解**：COMMON 前 30 / PICK UP 前 30，每张的定数、达成率、单曲值、占比、**每 +1% 达成率值多少**
- **结构分解**：60 个槽位按难度 / 定数段 / 世代 / 池子的合力
- **离入榜最近**：还差多少单曲值，以及「达成率要打到多少才够」
- **边际收益**：定数越高，同样多的达成率越值钱 —— 练琴优先级照这个排
- **目标规划**：输入目标合计，给出「打哪几张、各提多少」。两种模型：*同定数基准*（拉到你自己该定数的中位水平，乐观上限）与 *每首 +N%*（保守）
- **进出榜历史**：最近 12 个游玩日 best60 的成员变动和对应曲绘

### 抢拍检查（判定延迟）
透视板里有一整块「抢拍检查」：把 −3 ms 以下算明显抢拍、+3 ms 以上算明显拖拍，给出每天的
**BASIC / ADVANCED / EXTREME 三档平均延迟**（括号里是当天有数据的局数），外加三条结论：

- 难度越高越抢拍（实测 BASIC −1.1 / ADVANCED −9.0 / EXTREME −15.0 ms）
- 抢拍与准确率负相关（延迟 vs 非 PERFECT 率 r ≈ −0.40：越早按，判定越脏）
- 前后半段趋势（实测 −10.0 → −6.1 ms，在收窄）

看板图第 06 面板和手机长图里也各有一张三难度曲线。

### 进步与对比

- 纵向比较两个不重叠的时段，默认看最近两段 30 日，记录稀疏时按游玩日分成前后两组。只比较同曲目 ID、同难度、同模式且两边都有有效成绩的谱面。
- 最佳达成率看突破，中位达成率看日常发挥。波动用达成率的四分位距，每侧至少 5 局。判定延迟与 MISS 率差按双方各至少 3 局有对应字段的谱面计算。分档与逐谱面表都可以下钻。
- 「我与好友」中下载自己的对比摘要 JSON，导入好友用同一入口导出的摘要。导入在本机完成。摘要包含采样日期范围和各谱面各模式的汇总，不包含账号、逐局时间或单局记录。对比页显示双方各自的采样范围、共同谱面数量及双方有效局数。

### 谱面库 / 明细记录
- 谱面库：每张打过谱面的个人最佳、次数、首打/最近、在榜、与同定数基准的差、按基准估的潜力。点曲名查看该曲该难度的游玩历史
- 明细默认平铺，每页 60 条。上下两组分页可跳到任意页。点击曲名查看整首歌，点击单局的展开按钮查看判定明细。`plays.csv` 也包含这些判定明细

## 数据口径（改算法只改 `lib/model.mjs`）

| 概念 | 口径 |
| --- | --- |
| 游玩日 | UTC+8 的 00:00 为界（实测所有记录都落在 13:00–21:59，没有跨零点的局） |
| 单曲 jubility | 直接取服务端 `rating`；缺了才按 `round(定数×12.5×达成率/99, 0.1)` 复算（**round 不是 floor**：floor 会差 512/1145 条，round 逐条全等） |
| best60 | **COMMON 前 30 + PICK UP 前 30** 的单曲值合计（服务端就这么切） |
| PICK UP | 三级取值：① `data/song-tags.json` 里服务器 `rating_info` 给的榜单标签；② 99 号段 / `音乐魔方` / `Ave.`；③ 当期解禁路线（2026-06-30 前是 `解禁Ⅰ`、之后是 `解禁Ⅱ`）。其余一律 COMMON |
| 口径生效日 | **按"被评估的那一天"生效**，不是按游玩日期：2026-06-30 换代后 57 首解禁Ⅰ 曲目从 PICK UP 转 COMMON、19 首解禁Ⅱ 转入 PICK UP，服务器当天重算过 jubility，所以曲线在这一天有一次 −212.9 的真实回落 |
| 分类来源 | 每条记录带 `scopeSrc`：`tag`（服务器榜单，最准）/ `guess`（号段+标签推断）/ `default`（曲库查不到，只能按 COMMON）。报告首屏会写「小程序抓取 N 张 / 本地推断 M 张」 |
| 服务器对账 | 抓取时顺带取 `rating_info.rating_value`（服务器算的 TOTAL jubility），与本地 best60 合计比对：**5301.0 vs 5300.9，差 0.1**（服务端用未舍入值求和）。`|差| ≤ 0.2` 视为完全一致 |
| 成绩段 | 由分数反推：E<50万 / D / C 70–79万 / B 80–84万 / A 85–89万 / S 90–94万 / SS 95–97万 / SSS 98万+ / EXC＝满点 |
| E 级成绩 | 1–499,999 分（含 g=1 且正分），单独统计为 `ePlays`；`score=0` 的未完成/秒退记录单独统计为 `zeroPlays`，不算 E 级。其他计算使用 D 及以上成绩 |
| 基准线 | 优先「同 `定数` + 同 `难度`」下你最佳达成率的中位数（至少 3 张谱面）；样本不足退回同定数中位（不分难度） |
| 潜力 | `(基准线 − 现在的最佳达成率) × 定数 × 12.5 / 99`，为正是「还有得挖」 |
| 判定延迟 | `song_score.judgeErrors` 是**数组**（每个音符的判定偏差，毫秒），取平均才是界面上那个数。**负值＝判定偏早（抢拍）**，正值＝偏晚。实测 1145 局里 394 局有值，而且只有 2026-09-01 之后的局才有（版本更新后才记录） |
| 分段表现 | `song_score.musicGraph` 的 120 段游玩表现，原值 1/2/3/100 → 偏低/中/较高/状态未知；抓取时每四段压进一个字节（第一段在最高两位），存成 40 字符 Base64URL 的 `segments`。长度或原值不符就整条省略。实测 1145 局全有 |
| 判定偏差分布 | 完整 `judgeErrors` 数组另存成 `timing` = `[样本数, P10, P50, P90, 桶0…桶10]`：桶边界 `-60/-40/-25/-12/-4/4/12/25/40/60`（首桶 `< -60`，中间左闭右开，末桶 `>= 60`），百分位按 `(n-1)×p` 插值到 0.1 ms。空数组或畸形值省略。实测 1145 局里 394 局有 |
| 完整 EX 判定 | `exJPerfect/exPerfect/exGreat/exGood/exPoor/exMiss` → `exJud` 的 `jp/p/g/gd/po/ms`；六项齐全且合计 > 0 才写（全零是接口占位），`jp: 0` 在合计 > 0 时是真 0。J-PERFECT 占比 = `jp / 六项和`，**分母含 MISS**。实测 664 局有；普通判定 `jud` 与 EX 分 `ex` 各记各的 |
| 模式 | `musicDetail.isHard`（HARD）／`song_score.easyMode`（EASY），其余算 NORMAL。实测 14 局 HARD |
| 判定质量 | 由 `perfect/great/good/poor/miss` 算：非 PERFECT 率（越低越准）、MISS 率（断谱）、连击率（最大连击÷物量）、密度（物量÷曲长） |
| FAST/SLOW | `song_score.fastCount` / `slowCount`：判定偏早/偏晚的音符数。实测 FAST 46118 : SLOW 18711 |
| 会话 | 相邻两条记录间隔 > 30 分钟算新的一次上机 |

`data/fetch-meta.json` 记着这一轮的条数、谱面数、日期跨度、详情失败数、token 重截次数、roleid，抓完可以据此核对。

## 命令行

`run.command` / `run.bat` 的开关（其余参数原样转给 `fetch.mjs`）：

    ./run.command                 抓数据 + 出图 + 透视板
    ./run.command --report-only   不抓数据，用现有快照重出图和透视板
    ./run.command --chart-only    只出图
    ./run.command --fetch-only    只抓数据
    ./run.command --restore       还原上次没还原完的系统代理
    ./run.command --ca-only       只检查/安装根证书
    ./run.command --doctor        体检：node/证书/代理/上游/浏览器/数据
    ./run.command --no-open       出完不自动打开
    ./run.command --token <t>     用现成 token 抓（跳过截包）
    ./run.command --concurrency 50  详情抓取并发（**默认 50**，硬顶 64；连续空详情/限流会自动降半）
    ./run.command --rate 7          每秒最多发几个详情请求（**默认 7**；实测持续 10/s 就回「请求太快了」，收到会自动再降）
    ./run.command --fresh         忽略本地缓存重抓（缓存文件不删）
    ./run.command --no-covers     跳过封面与图标同步
    ./run.command --covers-only   只同步封面/图标，不抓记录
    ./run.command --backfill-analysis  用 data/raw 的详情归档给旧快照补 segments/timing/exJud（不联网）
    ./run.command --since 202601  只抓指定月份往后的记录
    ./run.command --library       把全曲库补进 data/songs-meta.auto.json（**v1.2 起默认开**，约 150 次请求 / 20 秒）
    ./run.command --no-library    关掉曲库补全，只抓游玩记录（省 20 秒）

各脚本：

    node chart.mjs  [--data 快照] [--svg-only] [--theme <id>|--all-themes] [--out 目录]   横版看板图
    node poster.mjs [--data 快照] [--svg-only] [--theme <id>|--all-themes] [--out 目录]   手机长图
    node report.mjs [--data 快照] [--no-open] [--csv-only]   透视板 + CSV
    node scripts/package.mjs [--plat win32-x64]  打一个「解压即用」的整包到 dist/
    node scripts/gen-certs.mjs [--force]         纯 Node 生成 MITM 证书（不用 openssl）
    node scripts/fetch-font.mjs [--force]         从上游重建字体分包（需要 Python、fonttools、brotli）
    node covers.mjs [--list|--force|--harvest 秒数|--thumbs-only]   曲绘封面下载（--thumbs-only 只补 96px 缩略图）
    node capture.mjs [--seconds 300]                        截包：把小程序所有接口响应落盘，用来找分类/新字段
    node capture.mjs --analyze [--from-pools --write]       分析抓包，生成 data/song-tags.json（COMMON/PICK UP 真实分类）
    node lib/model.mjs                                     口径自检：best60 / 服务器对账 / 逐张核对服务器榜单
    node scripts/verify.mjs                                交付自检：快照·口径·封面·图标·报告·缓存一次查完
    node radar.mjs  [--no-svg] [--csv] [--fetch --token t]   六维雷达导出
    node scripts/fetch-runtime.mjs                            补/换内置 Node 运行时

出图主题：14 套主题（`jubeat` 初代 / `default` 黑黄 / `ripples` / `knit` / `copious` / `saucer` /
`fulfill` / `prop` / `qubell` / `clan` / `festo` / `ave` / `beyond` / `jubeat2020` 音乐魔方）。
`--theme <id>` 出单套（文件名带后缀，如 `out/jubility-curve-jubeat.png`），`--all-themes` 一次出 14 套；
不带参数仍生成原来的浅色图。报告右上角的「导出」可下载横版看板、手机长图和七列排版的 10 级定数总表，均为 JPG。看板和长图包含玩家信息卡、综合能力图谱、评级次数、歌曲解禁进度、best60 与 10 级定数表。图片使用页面当前主题。

从报告下载的 JPG、CSV 和对比摘要 JSON 统一使用「玩家昵称-导出时间-材料类型」作为文件名。时间使用 UTC+8，精确到秒。

程序内置 10 级曲库和曲绘。未解锁或未游玩的谱面也会出现在「定数一览」和导出图中，成绩显示为「—」。
网页定数一览默认显示所有等级，10 级按精确定数分组，10 级以下按整数等级分组。

环境变量：`YYJ_NODE`（强制指定 node）、`YYJ_BROWSER`（指定 Chromium 系浏览器）、`YYJ_RENDERER=chrome|quicklook`（强制渲染器）、`YYJ_ROLEID`（radar 抓全曲库时的 roleid）。

## 首次运行会动什么

抓 token 需要本机做一次 MITM，两处系统改动**都是临时的、跑完自动还原**：

| 改动 | 内容 | 怎么撤 |
| --- | --- | --- |
| 根证书 | `certs/ca.crt` 装进**当前用户**信任区（login.keychain-db，一般不弹密码框） | `node fetch.mjs --ca-uninstall` |
| 系统代理 | 主用网络服务的 PAC 临时指到 `http://127.0.0.1:45931/commands/pac`（只把 wahlap 域名导进来） | 自动还原；异常退出后 `./run.command --restore` |

**先停掉 Shadowrocket / Tailscale / Clash 这类 VPN**：它们的隧道会盖掉系统代理，症状是「一条连接都收不到」。

## 换数据 / 换机器

- 抓取会整份覆盖 `data/records.json`（失败时不动原文件）；也可以手动把记录按同样字段写进去，再跑 `node report.mjs`。
- v1.5.1 及以前的快照没有 `segments` / `timing` / `exJud`：只要 `data/raw/` 的详情归档还在，`node fetch.mjs --backfill-analysis` 就能就地补齐（按 id+playTime+songId+难度低三位+普通分认同一局，重复跑不改数据），不用重抓。
- v1.5.2 起详情缓存带口径版本（`DETAIL_CACHE_VERSION`）：**缓存里缺这三个字段的条目会被自动当成未命中重抓**，日志里会写「N 条缺游玩分析字段，按未命中重抓」。所以升级后直接跑一次抓取就够，不用手动 `--fresh`。
- 换机器：把整个目录拷过去（含 `runtime/`、`certs/`、`data/`）就能直接双击跑；只拷代码不拷 `runtime/` 的话，目标机器需要 Node ≥ 20.11。
- 曲名/世代来自 `data/songs-meta.json`（本地曲库导的），缺的用 `covers/pics.json` 兜底。大批换记录后才需要 `node meta.mjs --db /path/to/jubeat.db`。

## 排错

**一直等不到 token（窗口里连 `连接 wamusic.wahlap.net` 都没有）**

1. 确认小程序是**在微信里**打开的，不是浏览器；
2. `./run.command --proxy http` 换手动代理模式（有些版本不认 PAC）；
3. 停 VPN（见上），并用 `scutil --proxy` 确认 `ProxyAutoConfigEnable` 不是 0；
4. `./run.command --all-services` 把所有网络服务的代理都指过来（多网卡/有线优先）；
5. 根证书没被信任会表现为「连上了但握手就断」：`./run.command --ca-only`；
6. 兜底：`./run.command --doctor` 把各环节状态一次打全。

**抓完系统代理没还原** → `./run.command --restore`。Ctrl-C、关窗口、SIGTERM 都会走还原，只有 `kill -9` 或断电会留快照，下次开跑会先还原再接管。

**出图失败** → 没有浏览器时 macOS 用 Quick Look 兜底；实在不行 `node chart.mjs --svg-only` 只出 SVG（预览/Safari 都能开）。

**Node 太旧** → 启动器会跳过太旧的那份；目录里有 `runtime/` 时根本不会用到系统的 Node。

## 目录

    run.command / run.bat   双击入口（挑 node → 抓 → 出图 → 出透视板 → 打开）
    fetch.mjs               抓取：截 token、抓记录、抓详情、写快照
    chart.mjs               横版看板图（SVG → 无头浏览器/Quick Look → PNG）
    poster.mjs              手机长图（1080 宽竖向）
    report.mjs              透视板 HTML + CSV
    covers.mjs              曲绘下载 / 边浏览边收集
    radar.mjs               六维雷达导出
    meta.mjs                从本地曲库导出曲名/世代
    lib/model.mjs           ★ 所有口径都在这（日序列、best60、谱面表、透视引擎、基准、规划）
    lib/report.css          透视板样式（与图共用一套设计令牌）
    lib/report-client.js    透视板前端逻辑（零依赖）
    lib/proxy.mjs           截 token 用的本机 MITM
    lib/sysproxy*.mjs       系统代理接管/还原（按平台）
    lib/cacert*.mjs         根证书检查/安装/撤销（按平台）
    lib/pac.mjs             本机 PAC 服务
    lib/render.mjs          出图后端（浏览器 2x → Quick Look 兜底，图/长图共用）
    lib/x509.mjs            纯 Node 的 X.509 生成器（不依赖 openssl）
    lib/certgen.mjs         证书落盘/自检（fetch.mjs 首次运行会调它）
    lib/fonts.mjs           内嵌字体（@font-face CSS / FONT_STACK / 诊断）
    assets/fonts/           字体子集（woff2 + 清单 + OFL 许可证）
    scripts/fetch-font.mjs  下载并子集化字体（换曲库后重建）
    lib/browser.mjs         找本机 Chromium 系浏览器
    scripts/fetch-runtime.mjs  下载/更新内嵌 Node 运行时
    scripts/gen-certs.mjs   生成证书的 CLI
    scripts/package.mjs     打带版本号的命令行整包（含运行时，不含证书）
    runtime/<平台>/node     内嵌运行时（离线可用）
    certs/                  MITM 用的自签证书
    data/records.json       游玩记录快照
    out/report.html         透视板（单文件）
    out/jubility-curve.png  看板图（+ .svg）
    out/pivot/*.csv         数据表

## 版式与配色

报告右上角的「主题」有谱面查看器的 14 套配色，选择后会在本机记住。主题应用到网页的趋势图、热力表、对比、明细和导出的图片。

## 注意

- 抓取是把**你自己**的微信登录态导到本机脚本里直连服务器，token 只在本机内存里用，不上传任何地方；代理只在等 token 的那几分钟开着。
- `certs/ca.key` 是这张 MITM CA 的私钥，别传公开仓库；不用了可以 `node fetch.mjs --ca-uninstall` 从信任区撤掉。
- 抓到的数据是用户自己的，曲绘是游戏资源，只自己看。
