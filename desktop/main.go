package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

//go:embed web web-qr
var webFS embed.FS

var (
	buildVersion = "dev"
	buildStamp   = ""
	appMode      = "standard" // 构建时用 -X main.appMode=qr 打「一打开就是二维码」的版本
)

func uiAsset(name string) string {
	if appMode == "qr" && name == "index.html" {
		return "web-qr/" + name
	}
	return "web/" + name
}

type options struct {
	outputDir  string
	noOpen     bool
	serverOnly bool
	keepAlive  bool
	port       int
}

func main() {
	var opt options
	flag.StringVar(&opt.outputDir, "output-dir", "", "数据归档目录（默认在文稿/音游街抓取/归档）")
	flag.BoolVar(&opt.noOpen, "no-open", false, "不自动打开界面窗口")
	flag.BoolVar(&opt.serverOnly, "server-only", false, "只起本地服务，不打开窗口")
	flag.BoolVar(&opt.keepAlive, "keep-alive", false, "界面关掉也不退出（调试用）")
	flag.IntVar(&opt.port, "port", 0, "本地端口（默认随机）")
	flag.Parse()

	a, err := newApp(opt)
	if err != nil {
		fatalBox(err)
		return
	}
	if err := a.run(opt); err != nil {
		fatalBox(err)
	}
}

// newApp 负责解开内嵌 payload、准备目录、装载会话状态。
func newApp(opt options) (*App, error) {
	dataRoot, err := dataRootDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataRoot, 0o755); err != nil {
		return nil, fmt.Errorf("无法创建数据目录 %s：%w", dataRoot, err)
	}
	if len(payloadZip) == 0 {
		return nil, errors.New("这个构建没有内嵌运行时；请用 node desktop/build.mjs 重新打包")
	}

	// 已经有一个窗口在跑：直接把那个窗口叫到前台，别开第二份。
	if url := liveSessionURL(dataRoot); url != "" {
		openURL(url)
		return nil, errAlreadyRunning
	}

	appDir, err := ensurePayload(dataRoot)
	if err != nil {
		return nil, fmt.Errorf("无法展开内置组件：%w", err)
	}
	nodePath := filepath.Join(appDir, "runtime", nodeFileName())
	if st, err := os.Stat(nodePath); err != nil || st.IsDir() {
		return nil, fmt.Errorf("内置运行时缺失：%s", nodePath)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(nodePath, 0o755)
	}

	outRoot := opt.outputDir
	if outRoot == "" {
		outRoot = chooseOutputRoot()
	}
	if err := os.MkdirAll(outRoot, 0o755); err != nil {
		return nil, fmt.Errorf("无法创建产物目录 %s：%w", outRoot, err)
	}

	token, err := randomToken()
	if err != nil {
		return nil, err
	}

	a := &App{
		dataRoot:   dataRoot,
		appDir:     appDir,
		nodePath:   nodePath,
		stateDir:   filepath.Join(dataRoot, "state"),
		outputRoot: outRoot,
		session:    token,
		started:    time.Now(),
		lastSeen:   time.Now(),
		quitCh:     make(chan struct{}),
		logFile:    openLogFile(dataRoot),
	}
	a.state = State{
		Version:    buildVersion,
		Stage:      "welcome",
		Phase:      "checking",
		Substage:   "正在检查本机环境",
		ServerTime: time.Now().UnixMilli(),
		Logs:       []LogLine{},
	}
	if appMode == "qr" {
		a.state.Stage = "qr"
		a.state.Phase = "qr"
		a.state.Substage = "正在启动本地扫码服务"
		a.state.QR.Status = "starting"
		a.state.QR.Message = "正在生成二维码…"
	}
	if err := os.MkdirAll(a.stateDir, 0o755); err != nil {
		return nil, fmt.Errorf("无法创建运行数据目录 %s：%w", a.stateDir, err)
	}
	a.logf("info", "音游街抓取 %s（%s/%s）", buildVersion, runtime.GOOS, runtime.GOARCH)
	if buildStamp != "" {
		a.logf("info", "构建时间 %s", buildStamp)
	}
	a.logf("info", "程序目录 %s", appDir)
	a.logf("info", "运行数据 %s", a.stateDir)
	a.logf("info", "产物根目录 %s", outRoot)
	return a, nil
}

var errAlreadyRunning = errors.New("already-running")

func (a *App) run(opt options) error {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", opt.port))
	if err != nil {
		return fmt.Errorf("本地端口起不来：%w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	url := fmt.Sprintf("http://127.0.0.1:%d/?t=%s", port, a.session)

	a.writeSession(port, url)
	defer a.removeSession()

	srv := &http.Server{
		Handler:           a.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	a.server = srv
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			a.logf("err", "本地服务退出：%v", err)
		}
	}()
	a.logf("info", "界面地址 %s", url)

	// 标准版：先清扫上次被强杀留下的代理，再做环境检查；扫码版：启动 YYB sidecar 并显示首个二维码。
	if appMode == "qr" {
		go func() {
			time.Sleep(200 * time.Millisecond)
			a.startQRMode()
		}()
	} else {
		go func() {
			time.Sleep(250 * time.Millisecond)
			a.initialCheck()
		}()
	}

	if !opt.noOpen && !opt.serverOnly {
		go func() {
			time.Sleep(500 * time.Millisecond)
			if cmd, ok := openAppWindow(url, filepath.Join(a.dataRoot, "browser-profile")); ok {
				a.mu.Lock()
				a.browserCmd = cmd
				a.mu.Unlock()
				a.logf("info", "界面窗口已启动（PID %d）", cmd.Process.Pid)
				go a.watchBrowserWindow(cmd)
			} else if !openURL(url) {
				a.logf("warn", "没能自动打开浏览器，请手动访问：%s", url)
			} else {
				a.logf("info", "已用系统默认浏览器打开界面（关闭页面后后台会自动退出）")
			}
		}()
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)

	idleTicker := time.NewTicker(2 * time.Second)
	defer idleTicker.Stop()
	everSeen := false
	// 页面可见时每 0.55–1.4 秒轮询一次，隐藏/最小化时 2.5 秒一次。
	// 关窗后若 sendBeacon 丢失（浏览器崩溃/被强杀），15 秒没有心跳也判定窗口已关闭并退出。
	const heartbeatTimeout = 15 * time.Second

	for {
		select {
		case <-a.quitCh:
			a.shutdown(srv)
			return nil
		case <-sig:
			a.logf("info", "收到退出信号，正在还原系统设置并关闭后台进程")
			a.shutdown(srv)
			return nil
		case <-idleTicker.C:
			a.mu.Lock()
			fresh := time.Since(a.lastSeen)
			seen := a.lastSeen.After(a.started)
			a.mu.Unlock()
			if seen {
				everSeen = true
			}
			if opt.keepAlive || opt.serverOnly {
				continue
			}
			// 从没打开过界面：给 8 分钟；打开过又断开：15 秒内没有心跳就退出（不论是否正在抓取）。
			if !everSeen && time.Since(a.started) > 8*time.Minute {
				a.logf("info", "界面一直没有打开，退出")
				a.shutdown(srv)
				return nil
			}
			if everSeen && fresh > heartbeatTimeout {
				a.logf("info", "界面已关闭（超过 %d 秒没有页面心跳），正在退出并关闭后台进程", int(heartbeatTimeout.Seconds()))
				a.shutdown(srv)
				return nil
			}
		}
	}
}

// watchBrowserWindow 看管由本程序启动的 Chromium app 窗口进程。
// 关闭窗口后 Chromium 主进程通常随之退出；若它被移交给已有浏览器进程而立即退出，
// 页面心跳仍在，后续由 /api/bye 或心跳超时负责退出，不会误杀。
func (a *App) watchBrowserWindow(cmd *exec.Cmd) {
	_ = cmd.Wait()
	a.mu.Lock()
	wasCurrent := a.browserCmd == cmd
	if wasCurrent {
		a.browserCmd = nil
	}
	quitting := a.quitting || a.quitSignaled
	a.mu.Unlock()
	if !wasCurrent || quitting {
		return
	}
	time.Sleep(2 * time.Second)
	a.mu.Lock()
	seen := a.lastSeen.After(a.started)
	fresh := seen && time.Since(a.lastSeen) < 2500*time.Millisecond
	quitting = a.quitting || a.quitSignaled
	a.mu.Unlock()
	if fresh || quitting {
		return
	}
	a.requestQuitSoon(0, "界面窗口已关闭")
}

func (a *App) killBrowser() {
	a.mu.Lock()
	cmd := a.browserCmd
	a.browserCmd = nil
	a.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		killTree(cmd)
	}
}

func (a *App) shutdown(srv *http.Server) {
	a.mu.Lock()
	if a.quitting {
		a.mu.Unlock()
		return
	}
	a.quitting = true
	cancelJob := context.CancelFunc(nil)
	var jobDone <-chan struct{}
	if a.job != nil {
		cancelJob = a.job.cancel
		jobDone = a.job.done
	}
	browser := a.browserCmd
	a.browserCmd = nil
	a.mu.Unlock()

	// 1) 取消当前任务（fetch/上传/渲染等 Node 子进程），等它退出；超时则直接杀进程树
	if cancelJob != nil {
		cancelJob()
	}
	if jobDone != nil {
		select {
		case <-jobDone:
		case <-time.After(4 * time.Second):
			a.killChildren()
			select {
			case <-jobDone:
			case <-time.After(2 * time.Second):
			}
		}
	}
	a.killChildren()

	// 2) 结束本程序启动的界面窗口进程树（即使窗口已关，后台常驻的浏览器子进程也一并清掉）
	if browser != nil && browser.Process != nil {
		killTree(browser)
	}

	// 3) 还原系统代理（单独起一个短命的 --restore 子进程，最多等 8 秒；超时会被 killTree）
	a.restoreProxy(8 * time.Second)
	a.killChildren()

	// 4) 关闭本地服务、清理会话与日志
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	a.removeSession()
	a.logMu.Lock()
	if a.logFile != nil {
		_ = a.logFile.Close()
		a.logFile = nil
	}
	a.logMu.Unlock()
}

func (a *App) initialCheck() {
	a.checkEnv(true)
}

// dataRootDir：macOS 放 Application Support，Windows 放 LOCALAPPDATA。
func dataRootDir() (string, error) {
	if v := strings.TrimSpace(os.Getenv("YYJ_HOME")); v != "" {
		return filepath.Abs(v)
	}
	if runtime.GOOS == "windows" {
		if v := os.Getenv("LOCALAPPDATA"); v != "" {
			return filepath.Join(v, "YYJCurve"), nil
		}
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = os.TempDir()
	}
	return filepath.Join(base, "YYJCurve"), nil
}

func openLogFile(dataRoot string) *os.File {
	dir := filepath.Join(dataRoot, "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil
	}
	name := filepath.Join(dir, "app-"+time.Now().Format("20060102-150405")+".log")
	f, err := os.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil
	}
	return f
}

// chooseOutputRoot：归档独立于安装目录，更新程序不会覆盖已导出的数据。
func chooseOutputRoot() string {
	if v := strings.TrimSpace(os.Getenv("YYJ_OUTPUT_DIR")); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			return abs
		}
	}
	return filepath.Join(homeDir(), "Documents", "音游街抓取", "归档")
}

func homeDir() string {
	if h, err := os.UserHomeDir(); err == nil && h != "" {
		return h
	}
	return "."
}

func nodeFileName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

// ensurePayload 解包到 app-<内容摘要>，升级后自动换目录；证书在独立目录，不受影响。
func ensurePayload(dataRoot string) (string, error) {
	sum := sha256.Sum256(payloadZip)
	dir := filepath.Join(dataRoot, "app-"+hex.EncodeToString(sum[:6]))
	if fileExists(filepath.Join(dir, ".ready")) {
		return dir, nil
	}
	tmp := dir + ".tmp"
	_ = os.RemoveAll(tmp)
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		return "", err
	}
	if err := unzipPayload(payloadZip, tmp); err != nil {
		_ = os.RemoveAll(tmp)
		return "", err
	}
	if err := os.WriteFile(filepath.Join(tmp, ".ready"), []byte(time.Now().UTC().Format(time.RFC3339)), 0o644); err != nil {
		_ = os.RemoveAll(tmp)
		return "", err
	}
	_ = os.RemoveAll(dir)
	if err := os.Rename(tmp, dir); err != nil {
		return "", err
	}
	// 清理旧版本解包目录
	entries, _ := os.ReadDir(dataRoot)
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "app-") && filepath.Join(dataRoot, e.Name()) != dir {
			_ = os.RemoveAll(filepath.Join(dataRoot, e.Name()))
		}
	}
	return dir, nil
}

func unzipPayload(data []byte, dst string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		name := filepath.Clean(filepath.FromSlash(f.Name))
		if name == "." || strings.HasPrefix(name, "..") || filepath.IsAbs(name) {
			continue
		}
		if strings.HasPrefix(name, "__MACOSX") || filepath.Base(name) == ".DS_Store" {
			continue
		}
		target := filepath.Join(dst, name)
		if !strings.HasPrefix(target, dst+string(os.PathSeparator)) && target != dst {
			return fmt.Errorf("压缩包里有非法路径：%s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if f.Mode()&0o111 != 0 {
			mode = 0o755
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			rc.Close()
			return err
		}
		_, err = io.Copy(out, rc)
		rc.Close()
		out.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

func randomToken() (string, error) {
	b := make([]byte, 18)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

type sessionFile struct {
	URL     string `json:"url"`
	PID     int    `json:"pid"`
	Started string `json:"started"`
}

func (a *App) writeSession(port int, url string) {
	f := sessionFile{URL: url, PID: os.Getpid(), Started: time.Now().Format(time.RFC3339)}
	b, _ := json.MarshalIndent(f, "", " ")
	_ = os.WriteFile(filepath.Join(a.dataRoot, "session.json"), b, 0o644)
	a.sessionURL = url
}

func (a *App) removeSession() {
	a.mu.Lock()
	url := a.sessionURL
	a.sessionURL = ""
	a.mu.Unlock()
	if url == "" {
		return
	}
	_ = os.Remove(filepath.Join(a.dataRoot, "session.json"))
}

// liveSessionURL 检查上一次的界面是否还活着（防止开两份互相抢代理端口）。
func liveSessionURL(dataRoot string) string {
	b, err := os.ReadFile(filepath.Join(dataRoot, "session.json"))
	if err != nil {
		return ""
	}
	var f sessionFile
	if json.Unmarshal(b, &f) != nil || f.URL == "" {
		return ""
	}
	i := strings.Index(f.URL, "/?")
	if i < 0 {
		return ""
	}
	health := f.URL[:i] + "/health"
	client := &http.Client{Timeout: 700 * time.Millisecond}
	resp, err := client.Get(health)
	if err != nil {
		_ = os.Remove(filepath.Join(dataRoot, "session.json"))
		return ""
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16))
	if resp.StatusCode == 200 && strings.TrimSpace(string(body)) == "ok" {
		return f.URL
	}
	return ""
}

func fatalBox(err error) {
	if errors.Is(err, errAlreadyRunning) {
		return
	}
	// 双击 .app / .exe 时都没有可看的控制台：错误同时写日志文件并弹窗。
	root, _ := dataRootDir()
	_ = os.MkdirAll(filepath.Join(root, "logs"), 0o755)
	p := filepath.Join(root, "logs", "fatal-"+time.Now().Format("20060102-150405")+".log")
	_ = os.WriteFile(p, []byte(err.Error()+"\n"), 0o644)
	fmt.Fprintln(os.Stderr, "启动失败："+err.Error())
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		messageBox("音游街抓取", err.Error()+"\n\n日志：\n"+p)
	}
}
