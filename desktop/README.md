# 桌面单文件版（GUI）

`desktop/` 是给「不装 Node、只想双击跟着步骤走」的人用的宿主：

- **一个可执行文件**：Go 宿主 + 内嵌 Node 22 运行时 + 完整抓取/报告脚本 + 字体。
- **引导式窗口**：本地起一个 HTTP 服务，用 Chrome/Edge 的 app 模式打开无地址栏窗口；
  依次带你「检查环境 → 装证书 → 打开小程序（冷启动一次）→ 抓取 → 生成 HTML 报告」。
- **产物按时间和版本归档**：每次运行创建 `YYYY-MM-DD_HH-MM-SS-v<版本>/`，里面是 `report.html`、CSV、原始快照和玩家资料。
- **玩家昵称与头像**：抓取开始时额外请求 `player_info`，头像下载到 `state/avatar.*`，直接嵌进 `report.html` 顶部。

## 构建

```bash
# 两个平台（macOS arm64 + Windows x64）
node desktop/build.mjs

# 只打一个，或一次构建三个平台
node desktop/build.mjs --plat darwin-arm64
node desktop/build.mjs --plat darwin-arm64 --plat darwin-x64 --plat win32-x64

# 覆盖默认版本号（默认取根目录 VERSION）或指定输出目录
node desktop/build.mjs --version 1.0.1 --out dist
```

前置条件：

- Go ≥ 1.22、Node ≥ 20.11；
- `runtime/<平台>/node[.exe]`，缺了会自动跑 `scripts/fetch-runtime.mjs`；
- Python 3（只用 `zipfile` 把 payload 压成 zip；用 `YYJ_PYTHON` 可指定解释器）；
- 打 macOS 包需要在 macOS 上运行，并有 `codesign`（ad-hoc 签名）、`ditto` 和 `vtool`（读取宿主与内嵌 Node 要求的最低系统版本，取较高者）。

产物：

```
dist/<时间戳>-v<版本>/
  macOS-arm64/yyj-v<版本>-macos-arm64.zip
  macOS-arm64/音游街抓取-v<版本>.app
  macOS-x64/yyj-v<版本>-macos-x64.zip
  Windows-x64/yyj-v<版本>-windows-x64.zip  # exe + 使用说明
  Windows-x64/yyj-v<版本>-windows-x64.exe
  使用说明.txt                          # 各平台文件索引
  SHA256SUMS.txt                        # 相对于本目录
```

## 结构

| 文件 | 作用 |
| --- | --- |
| `main.go` | 入口：解包 payload、起本地服务、打开窗口、空闲退出 |
| `app.go` | 状态机、子进程、进度事件、产物归档 |
| `server.go` | 本地 HTTP 路由和会话鉴权 |
| `platform_darwin.go` / `platform_windows.go` | 进程组、打开窗口/文件夹、证书手动命令、错误弹窗 |
| `payload_real.go` / `payload_stub.go` | 构建带 `-tags yyjpayload` 时才 embed 真正的 payload.zip |
| `web/` | 引导界面（原生 HTML/CSS/JS，无外部依赖） |
| `build.mjs` | 打 payload.zip、逐平台隔离编译、组装 .app/zip |

`desktop/build.mjs` 会把源码和**本平台的** `payload.zip` 复制到独立的系统临时目录再编译，
各平台和各次构建都不会共用同一个 `desktop/payload.zip`。临时目录在构建结束后清理。
普通 `go build` 会用 `payload_stub.go`，只用于 IDE 补全/编译检查，不能分发。

## 运行时目录

| 路径 | 内容 | 升级时 |
| --- | --- | --- |
| `~/Library/Application Support/YYJCurve/`（macOS） / `%LOCALAPPDATA%\YYJCurve\`（Windows） | 数据根目录 | 保留 |
| `…/app-<payload hash>/` | 解包出来的 Node 运行时和 JS | 换新版本时删旧目录 |
| `…/certs/` | MITM 根证书和叶子证书（私钥 0600） | **保留**，否则要重新装信任 |
| `…/state/` | `records.json`、`fetch-meta.json`、代理快照、raw 归档 | **保留** |
| `…/browser-profile/` | Chrome/Edge app 窗口的独立 profile | 保留 |
| `…/logs/` | 宿主的运行日志 | 保留 |

程序旁边（`.app` 则是 `.app` 所在目录）是产物根目录；不可写时退回 `~/Documents/音游街抓取/`。
可用 `YYJ_OUTPUT_DIR` 覆盖，或启动参数 `--output-dir`。

## 进度协议

`fetch.mjs` 在 `YYJ_PROGRESS=1` 时把事件按行写到 stdout：

```
@@YYJ@@{"type":"login","phase":"waiting","seconds":240}
@@YYJ@@{"type":"crawl","index":3,"months":12,"cumulative":420}
@@YYJ@@{"type":"details","done":320,"total":1145}
@@YYJ@@{"type":"done","records":1145,"charts":608,"days":...}
```

宿主解析后更新界面；普通日志照常显示在「运行日志」抽屉里。
`fetch.mjs --status-json` 用同样的前缀输出一行环境状态（证书/代理/VPN 覆盖/端口/浏览器）。

## 几个必须知道的坑

1. **VPN 会盖掉系统代理**。界面会在「打开小程序」步骤用 `scutil --proxy` 检查实际生效的代理；
   如果发现 Shadowrocket/Tailscale/Clash 仍在接管，会直接拦住，避免用户白等 4 分钟。
2. **证书有效期**。macOS 对 TLS 叶子证书有 825 天上限（含 notBefore 回拨），超过会被判成
   `CSSMERR_TP_CERT_SUSPENDED`，微信握手失败。`generateLeaf` 默认 820 天。
3. **证书撤销**。macOS 用户域按 SHA-1 精确删，避免误删同名旧 CA；系统域用 osascript 弹管理员授权。
   撤销后会重新查一遍信任区，确认真的没了才报成功。
4. **父进程看护**。宿主给 Node 子进程一个 stdin 管道；宿主被强杀/崩溃时管道 EOF，Node 会先还原系统代理再退出。
5. **Windows 未签名**。首启会释放约 87 MB `node.exe` 到 `%LOCALAPPDATA%`，SmartScreen/杀软可能拦；
   介意的用户可以自己签名。
6. **macOS 未公证**。ad-hoc 签名；从网上下载后如果提示「无法验证开发者」或「已损坏」，
   请先核对下载来源和校验和；使用对应平台压缩包附带的说明。

## 验证清单

- [ ] `--server-only --no-open` 起服务，`/health` 返回 `ok`；无 token 的 `/api/*` 返回 403
- [ ] `--status-json` 能读到 Node 22 和证书/代理状态
- [ ] `fetch.mjs --ca-only` 装完证书，`--status-json` 的 `cert.installed` 为 true
- [ ] `fetch.mjs --ca-uninstall` 后 `cert.installed` 为 false
- [ ] 用一份合成 `state/records.json` + `player.json`/头像点「重新生成」：`report.html` 顶部带昵称和头像，且不再生成 PNG/SVG
- [ ] 产物 `data/` 里有 `player.json` 和 `avatar.*`
- [ ] 产物按 `YYYY-MM-DD_HH-MM-SS-v<版本>` 命名，且不会混入上一轮的旧文件
- [ ] 抓取取消/退出后 `networksetup -getautoproxyurl Wi-Fi` 回到 `Enabled: No`
