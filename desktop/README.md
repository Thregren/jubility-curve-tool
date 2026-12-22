# 桌面抓取器

Go 宿主在本机提供窗口和回环服务，启动内嵌 Node.js 脚本。标准版与扫码版共用 `web/app.js` 和 `web/style.css`，扫码入口为 `web-qr/index.html`。

## 构建

使用仓库根目录的 VERSION。需要 Go（版本见 go.mod）、Node.js 20.11+ 和 Python 3。macOS 构建需要 codesign、vtool 和 ditto。缺少目标平台的 Node 运行时将尝试自动下载。

```bash
node desktop/build.mjs --plat darwin-arm64 --standard-only
node desktop/build.mjs --plat darwin-arm64 --plat darwin-x64 --plat win32-x64
```

第一条命令仅生成标准版，可在未配置扫码依赖的干净检出环境中使用。第二条同时构建两个版本。扫码版需要事先提供与平台匹配的 YYB 组件，路径为 `third_party/yyb/bin/<平台>/yyb-go`（Windows 加 .exe），静态资源放在 `third_party/yyb/resource/`。打包时仅复制 static、templates 和可选的 .web-assets。账号数据库、登录环境与凭据不属于构建输入。GitHub Actions 通过 `bash .github/scripts/prepare-yyb.sh <平台>` 下载并校验 [YYB-Go-Enhanced v0.3.27](https://github.com/525815266/YYB-Go-Enhanced/releases/tag/v0.3.27)，发布两种桌面版和 Windows 命令行版。

构建输出在 `dist/<时间戳>-v<版本>/`。桌面端默认将用户数据归档到 `~/Documents/音游街抓取/归档/`，可通过 `--output-dir` 或 `YYJ_OUTPUT_DIR` 指定其他目录。过去版本可能将归档放在程序旁边，清理 dist 前需检查历史数据。

## 模块

- main.go 和 server.go 管理启动、静态文件和本地接口。
- app.go 和 jobs.go 管理状态、任务互斥及取消。
- node.go 接收子进程的进度事件。capture.go 和 qr.go 分别处理标准抓取与扫码流程。
- profiles.go、archive.go 和 upload.go 分别负责玩家选择、归档和上传。归档使用本次抓取完成事件中的角色编号。
- 在 desktop 目录运行 `go test ./...`。本地端口测试需要允许回环监听。
