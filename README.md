# 音游街抓取

在 macOS 或 Windows 上备份自己账号的游玩记录。抓取完成后可选择上传到[谱面查看器](https://ub.thregren.world)。v1.8.1 起只生成玩家数据包、运行日志和归档说明，不再生成网页报告、图片、CSV 或下载曲绘。已有文件可继续自行保留。

## 桌面版

解压后运行与你的系统和处理器匹配的应用，无需另外安装 Node.js。

- **扫码版** 使用手机微信扫码并确认授权，程序自动识别绑定角色。扫码服务是本地非官方组件，授权可能失效或触发平台风控。只使用自己的账号，确认授权信息后再继续。
- **标准版** 按界面提示检查环境、核对并信任根证书、登录电脑微信。点击开始抓取后，在提示出现时完全关闭并重新打开音游街小程序。标准版会临时修改系统代理；结束后检查代理是否恢复。根证书会保留，完成页可撤销信任。

桌面端默认归档到用户主目录下的 `Documents/音游街抓取/归档/<时间戳>-v<版本>/`。完成后点击「打开归档文件夹」。可通过 `--output-dir` 或 `YYJ_OUTPUT_DIR` 修改根目录，旧版归档不会被搬动。程序缓存与归档分开存放。

## 数据包和多玩家

抓取链路按《Jubeat 游玩数据抓取与导入规范 v1.0》重构：

- **只请求必要的上游动作**：`play_record_list`（按月分页）、`play_record_detail`（只补新局/缺失局，复合键缓存）、`player_info`（每次一次），以及可选的 `rank_role`、`music_map` 各一次。不再在抓取时做全曲库 `music_info` 补全、曲绘/缩略图/解禁图标下载、`rating_info` / `song-tags` 分类计算；`data/raw` 原始详情归档默认关闭（`YYJ_KEEP_RAW=1` 仍可使用旧流程归档）。
- **每次同步把玩家信息和游玩记录写成一个文件**：`<state>/profiles/wahlap/<roleid>/yyj-jubeat-<roleid>.json`。格式 `yyj-jubeat-bundle` v1：`player`（只含规范白名单字段）+ `records`（规范 records 条目）+ 可选 `avatarPngBase64`（内嵌静态 PNG 头像）+ 角色/时间元数据。文件是标准 UTF-8 JSON，适合备份、迁移或上传。
- **多个玩家不冲突**：不同 `roleid` 的数据包、月度/详情缓存、`pending.json` 待补队列、`avatar.png` 全部放在各自 `profiles/wahlap/<roleid>/` 目录下；`profiles/wahlap/active.json` 记住最近抓取/选中的角色。微信换号后实时流量里的 roleid 会更新；一旦本次抓取确定角色就锁定，其他玩家的流量/热加载 token 不会混入当前数据包。
- **规范字段与核对**：`id` 字符串无损解析（>15 位整数不会丢精度）；`d` 允许 `1/2/3/9/10/11`；从详情计算 `density`（120 段物量）与 `segmentTiming`，保留 `exJud/segments/timing/err`；核对列表与详情的 `songId`、基础难度（`d & 7`）、普通分、评级；缺详情或冲突的记录进 `pending.json` 待补队列，不写入本次导出。旧记录按复合键 `(source, roleid, t, id, sid, d&7)` 合并，基本字段冲突保留旧值。
- **旧版快照** 仍可用于上传。迁移时保留原数据，不要直接覆盖另一个玩家的文件。

上传时工具会把单个数据包拆成现有外部接口要求的 `records.json` → `player.json` → `avatar.png` 三个请求（records 超过 50,000 条或 64 MiB 时自动分批）。桌面版上传面板会列出本机所有玩家角色（`profiles`/`activeRoleid`），可以切换后再上传；命令行用 `node upload.mjs --list-profiles` 查看、`--profile <roleid>` 指定角色。

## 上传到谱面查看器（可选）

打开「上传到谱面查看器」，检查当前选中的角色。保存令牌和上传是两个独立操作。已有本机数据时，标准版也可从首页打开上传窗口。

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

## 命令行

双击 `run.command` 或 `run.bat` 启动标准抓取。优先使用包内 Node.js，源码运行需要 Node.js 20.11 及以上。默认状态目录为 `data/`，可用 `YYJ_STATE_DIR` 指定其他位置。桌面版与命令行默认不共用状态目录。

```bash
node fetch.mjs --help
node fetch.mjs --doctor
node fetch.mjs --since 202601
node fetch.mjs --restore
node fetch.mjs --ca-uninstall
node upload.mjs --list-profiles
node scripts/verify.mjs
```

- 如果没有检测到小程序请求，先确认微信已经登录、没有与其他系统代理冲突，再重新打开小程序。
- 抓取异常退出后，可在同一状态目录运行 `--restore` 恢复代理。撤销证书信任使用 `--ca-uninstall`。
- 数据包包含玩家资料和游戏记录。请勿公开分享数据目录、账号数据库、证书私钥、会话文件或完整日志。

## 开发

- `fetch.mjs` 编排抓取，`lib/crawl.mjs` 处理增量列表和详情，`lib/bundle.mjs` 校验并合并记录。
- `lib/profile-store.mjs` 管理玩家目录，`upload.mjs` 和 `lib/uploader.mjs` 负责上传。
- `desktop/` 包含宿主和界面，构建方式见 [桌面版说明](desktop/README.md)。`scripts/package.mjs` 生成命令行包。
- `tools/` 下的辅助脚本和根目录的本机观察脚本不会随应用发布。
- 运行 `node --test tests/*.test.mjs` 和 `(cd desktop && go test ./...)` 执行回归测试。部分测试需要在本机临时监听端口。
