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
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

//go:embed web
var webFS embed.FS

var (
	buildVersion = "dev"
	buildStamp   = ""
)

type options struct {
	outputDir  string
	noOpen     bool
	serverOnly bool
	keepAlive  bool
	port       int
}

func main() {
	var opt options
	flag.StringVar(&opt.outputDir, "output-dir", "", "产物根目录（默认在程序旁边）")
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

	// 先清扫上次被强杀留下的代理，再做环境检查。界面这时已经在转圈了。
	go func() {
		time.Sleep(250 * time.Millisecond)
		a.initialCheck()
	}()

	if !opt.noOpen && !opt.serverOnly {
		go func() {
			time.Sleep(500 * time.Millisecond)
			if !openAppWindow(url, filepath.Join(a.dataRoot, "browser-profile")) {
				if !openURL(url) {
					a.logf("warn", "没能自动打开浏览器，请手动访问：%s", url)
				}
			}
		}()
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)

	idleTicker := time.NewTicker(30 * time.Second)
	defer idleTicker.Stop()
	everSeen := false

	for {
		select {
		case <-a.quitCh:
			a.shutdown(srv)
			return nil
		case <-sig:
			a.logf("info", "收到退出信号，正在还原系统设置")
			a.shutdown(srv)
			return nil
		case <-idleTicker.C:
			a.mu.Lock()
			fresh := time.Since(a.lastSeen)
			busy := a.state.Busy
			seen := a.lastSeen.After(a.started)
			a.mu.Unlock()
			if seen {
				everSeen = true
			}
			if opt.keepAlive {
				continue
			}
			// 从没打开过界面：给 8 分钟；打开过又关掉：空闲 20 分钟退出。
			if !everSeen && time.Since(a.started) > 8*time.Minute {
				a.logf("info", "界面一直没有打开，退出")
				a.shutdown(srv)
				return nil
			}
			if everSeen && !busy && fresh > 20*time.Minute {
				a.logf("info", "界面已关闭且空闲，退出")
				a.shutdown(srv)
				return nil
			}
		}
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
	if a.job != nil {
		cancelJob = a.job.cancel
	}
	a.mu.Unlock()
	if cancelJob != nil {
		cancelJob()
	}
	// fetch.mjs 自己会还原；这里再兜一次，防止子进程被强杀。
	a.restoreProxy(20 * time.Second)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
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

// chooseOutputRoot：程序旁边的「根目录」；.app 则取 .app 所在目录。
func chooseOutputRoot() string {
	if v := strings.TrimSpace(os.Getenv("YYJ_OUTPUT_DIR")); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			return abs
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return filepath.Join(homeDir(), "Documents", "音游街抓取")
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	dir := filepath.Dir(exe)
	// macOS .app：Contents/MacOS/xxx → .app 的上一级
	if runtime.GOOS == "darwin" && filepath.Base(dir) == "MacOS" {
		contents := filepath.Dir(dir)
		bundle := filepath.Dir(contents)
		if filepath.Base(contents) == "Contents" && strings.HasSuffix(bundle, ".app") {
			dir = filepath.Dir(bundle)
		}
	}
	if dir == "/Applications" || strings.HasPrefix(dir, "/Applications/") {
		return filepath.Join(homeDir(), "Documents", "音游街抓取")
	}
	if dirWritable(dir) {
		return dir
	}
	return filepath.Join(homeDir(), "Documents", "音游街抓取")
}

func dirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".yyj-write-*")
	if err != nil {
		return false
	}
	name := f.Name()
	f.Close()
	_ = os.Remove(name)
	return true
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
