package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type LogLine struct {
	At    string `json:"at"`
	Level string `json:"level"`
	Text  string `json:"text"`
}

type CertInfo struct {
	Present   bool   `json:"present"`
	Installed bool   `json:"installed"`
	Desc      string `json:"desc"`
	Manual    string `json:"manual"`
	Error     string `json:"error,omitempty"`
}

type ProxyInfo struct {
	Text        string `json:"text"`
	Stale       bool   `json:"stale"`
	Error       string `json:"error,omitempty"`
	On          bool   `json:"on"`
	Mode        string `json:"mode,omitempty"`
	Target      string `json:"target,omitempty"`
	Foreign     bool   `json:"foreign"`
	ForeignText string `json:"foreignText,omitempty"`
}

type PortsInfo struct {
	MitmBusy bool `json:"mitmBusy"`
	PacBusy  bool `json:"pacBusy"`
}

type DataInfo struct {
	Records      int    `json:"records"`
	TotalRecords int    `json:"totalRecords,omitempty"`
	EPlays       int    `json:"ePlays"`
	ZeroPlays    int    `json:"zeroPlays"`
	Charts       int    `json:"charts"`
	Days         int    `json:"days"`
	First        string `json:"first"`
	Last         string `json:"last"`
	FetchedAt    string `json:"fetchedAt"`
	DetailFailed int    `json:"detailFailed"`
	PlayerName   string `json:"playerName,omitempty"`
	PlayerAvatar string `json:"playerAvatar,omitempty"`
}

type EnvInfo struct {
	Checked      bool      `json:"checked"`
	Node         string    `json:"node"`
	Platform     string    `json:"platform"`
	Arch         string    `json:"arch"`
	PlatformText string    `json:"platformText"`
	Browser      string    `json:"browser"`
	WeChat       bool      `json:"wechat"`
	Cert         CertInfo  `json:"cert"`
	Proxy        ProxyInfo `json:"proxy"`
	Ports        PortsInfo `json:"ports"`
	Data         *DataInfo `json:"data,omitempty"`
	CheckedAt    string    `json:"checkedAt"`
	Error        string    `json:"error,omitempty"`
}

type RunInfo struct {
	BundleRole      string `json:"-"`
	StartedAt       int64  `json:"startedAt"`
	Deadline        int64  `json:"deadline"`
	Elapsed         int64  `json:"elapsed"`
	ETA             int64  `json:"eta"`
	Records         int    `json:"records"`
	Details         int    `json:"details"`
	DetailTotal     int    `json:"detailTotal"`
	Months          int    `json:"months"`
	MonthTotal      int    `json:"monthTotal"`
	Connections     int    `json:"connections"`
	TokenCaptured   bool   `json:"tokenCaptured"`
	PlayerName      string `json:"playerName"`
	Attempts        int    `json:"attempts"`
	Repair          int    `json:"repair"`
	TokenRecoveries int    `json:"tokenRecoveries"`
}

type OutputFile struct {
	Name  string `json:"name"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Size  int64  `json:"size"`
}

type OutputInfo struct {
	Dir       string       `json:"dir"`
	Files     []OutputFile `json:"files"`
	Partial   bool         `json:"partial"`
	CreatedAt string       `json:"createdAt"`
	Stats     *DataInfo    `json:"stats,omitempty"`
}

type ErrorInfo struct {
	Message string `json:"message"`
	Hint    string `json:"hint"`
	Retry   string `json:"retry"`
	Detail  string `json:"detail,omitempty"`
}

// UploadInfo 是「上传到谱面查看器」的界面状态：Configured 只表示系统凭据库里有没有令牌，
// 令牌本身从不进 State / 日志 / 导出文件。
type ProfileChoice struct {
	Roleid    string `json:"roleid"`
	Name      string `json:"name"`
	Records   int    `json:"records"`
	EPlays    int    `json:"ePlays"`
	ZeroPlays int    `json:"zeroPlays"`
	UpdatedAt string `json:"updatedAt"`
}

type UploadInfo struct {
	Configured   bool            `json:"configured"`
	HasData      bool            `json:"hasData"`
	HasPlayer    bool            `json:"hasPlayer"`
	HasAvatar    bool            `json:"hasAvatar"`
	TokenInvalid bool            `json:"tokenInvalid,omitempty"`
	Phase        string          `json:"phase,omitempty"`
	Message      string          `json:"message,omitempty"`
	Profiles     []ProfileChoice `json:"profiles,omitempty"`
	ActiveRoleid string          `json:"activeRoleid,omitempty"`
	ActiveName   string          `json:"activeName,omitempty"`
}

type QRInfo struct {
	SessionID  string `json:"sessionId,omitempty"`
	Image      string `json:"image,omitempty"`
	Status     string `json:"status,omitempty"`
	Message    string `json:"message,omitempty"`
	Roleid     string `json:"roleid,omitempty"`
	PlayerName string `json:"playerName,omitempty"`
	YYBAccount string `json:"yybAccount,omitempty"`
	YYBAlive   bool   `json:"yybAlive,omitempty"`
	YYBError   string `json:"yybError,omitempty"`
	Attempt    int    `json:"attempt,omitempty"`
}

type State struct {
	QR         QRInfo      `json:"qr"`
	Rev        int64       `json:"rev"`
	Version    string      `json:"version"`
	Stage      string      `json:"stage"`
	Busy       bool        `json:"busy"`
	Phase      string      `json:"phase"`
	Substage   string      `json:"substage"`
	Progress   int         `json:"progress"`
	Run        RunInfo     `json:"run"`
	Env        EnvInfo     `json:"env"`
	Output     *OutputInfo `json:"output,omitempty"`
	Upload     UploadInfo  `json:"upload"`
	Error      *ErrorInfo  `json:"error,omitempty"`
	Logs       []LogLine   `json:"logs"`
	ServerTime int64       `json:"serverTime"`
}

type job struct {
	name   string
	cancel context.CancelFunc
	done   chan struct{}
}

type App struct {
	mu       sync.Mutex
	logMu    sync.Mutex // 保护 logFile：日志写入与退出关闭不能互相踩
	dataRoot string
	appDir   string
	nodePath string
	stateDir string
	// 产物根目录：程序旁边（.app 则是 .app 所在目录）。
	outputRoot   string
	session      string
	sessionURL   string
	started      time.Time
	lastSeen     time.Time
	state        State
	job          *job
	logFile      *os.File
	server       *http.Server
	quitting     bool
	quitCh       chan struct{}
	quitSignaled bool
	closeTimer   *time.Timer
	browserCmd   *exec.Cmd
	children     map[*exec.Cmd]struct{}
	yybCmd       *exec.Cmd
	yybURL       string
	yybToken     string
	yybUser      string
	yybPass      string
	yybClient    *http.Client
	qrGen        int
	fetchFatal   string
	uploadFatal  string
	archiveNote  string
}

const maxLogs = 600

func (a *App) logf(level, format string, args ...any) {
	text := fmt.Sprintf(format, args...)
	now := time.Now()
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	a.mu.Lock()
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		a.state.Logs = append(a.state.Logs, LogLine{At: now.Format("15:04:05"), Level: level, Text: line})
	}
	if len(a.state.Logs) > maxLogs {
		a.state.Logs = append([]LogLine(nil), a.state.Logs[len(a.state.Logs)-maxLogs:]...)
	}
	a.state.Rev++
	a.mu.Unlock()
	a.logMu.Lock()
	if a.logFile != nil {
		for _, line := range lines {
			fmt.Fprintf(a.logFile, "%s [%s] %s\n", now.Format("2006-01-02 15:04:05"), level, line)
		}
	}
	a.logMu.Unlock()
}

func (a *App) setState(fn func(*State)) {
	a.mu.Lock()
	fn(&a.state)
	a.state.Rev++
	a.mu.Unlock()
}

func (a *App) setStage(stage string) {
	a.setState(func(s *State) { s.Stage = stage })
}

func (a *App) setPhase(phase, substage string) {
	a.setState(func(s *State) {
		s.Phase = phase
		if substage != "" {
			s.Substage = substage
		}
	})
}

func (a *App) setSubstage(substage string) {
	a.setState(func(s *State) { s.Substage = substage })
}

func (a *App) setProgress(p int) {
	if p < 0 {
		p = 0
	}
	if p > 100 {
		p = 100
	}
	a.setState(func(s *State) {
		if p > s.Progress {
			s.Progress = p
		}
	})
}

func (a *App) touch() {
	a.mu.Lock()
	a.lastSeen = time.Now()
	if a.closeTimer != nil {
		a.closeTimer.Stop()
		a.closeTimer = nil
	}
	a.mu.Unlock()
}

// signalQuit 只关闭一次 quitCh；主循环收到后执行完整清理。
func (a *App) signalQuit() {
	a.mu.Lock()
	if !a.quitSignaled && a.quitCh != nil {
		a.quitSignaled = true
		close(a.quitCh)
	}
	a.mu.Unlock()
}

// requestQuitSoon 在收到窗口关闭信号后延迟退出；延迟期间页面若重新加载并恢复轮询，touch() 会取消它。
func (a *App) requestQuitSoon(delay time.Duration, reason string) {
	a.mu.Lock()
	if a.quitting || a.quitSignaled || a.closeTimer != nil {
		a.mu.Unlock()
		return
	}
	a.closeTimer = time.AfterFunc(delay, func() {
		a.mu.Lock()
		a.closeTimer = nil
		a.mu.Unlock()
		a.logf("info", "%s，正在关闭后台进程", reason)
		a.signalQuit()
	})
	a.mu.Unlock()
}

func (a *App) trackChild(cmd *exec.Cmd, add bool) {
	a.mu.Lock()
	if add {
		if a.children == nil {
			a.children = make(map[*exec.Cmd]struct{})
		}
		a.children[cmd] = struct{}{}
	} else {
		delete(a.children, cmd)
	}
	a.mu.Unlock()
}

func (a *App) killChildren() {
	a.mu.Lock()
	list := make([]*exec.Cmd, 0, len(a.children))
	for c := range a.children {
		list = append(list, c)
	}
	a.mu.Unlock()
	for _, c := range list {
		killTree(c)
	}
}

func (a *App) snapshot() State {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	s.Logs = append([]LogLine(nil), a.state.Logs...)
	if len(s.Logs) > 220 {
		s.Logs = s.Logs[len(s.Logs)-220:]
	}
	s.ServerTime = time.Now().UnixMilli()
	if s.Run.StartedAt > 0 && s.Busy {
		s.Run.Elapsed = int64(time.Since(time.UnixMilli(s.Run.StartedAt)).Seconds())
	}
	return s
}

func (a *App) checkEnv(auto bool) {
	ctx, j, err := a.beginJob("check")
	if err != nil {
		// 并发请求下可能晚一步才跑到这里：另一个任务已经占住 job，不能把它的状态改成 error
		a.logf("warn", "环境检查没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	a.setState(func(s *State) {
		s.Error = nil
		s.Phase = "checking"
		s.Substage = "正在检查本机环境"
		s.Progress = 2
	})
	a.logf("info", "开始检查环境")

	// 上次被强杀时系统代理可能还指着本机端口，先还原再检查。
	a.restoreProxy(25 * time.Second)

	status, err := a.fetchStatus(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		a.setState(func(s *State) {
			s.Env.Checked = true
			s.Env.Error = err.Error()
			s.Phase = "idle"
			s.Substage = ""
			s.Progress = 0
			s.Stage = "error"
			s.Error = &ErrorInfo{
				Message: "环境检查没有跑通",
				Hint:    "点「重新检查」再试一次；如果一直失败，安装包可能没解压完整，请把日志发出来。",
				Retry:   "check",
			}
		})
		return
	}
	if ctx.Err() != nil {
		return
	}
	a.applyStatus(status)
	a.refreshLocalUploadInfo()
	if configured, uerr := a.fetchUploadStatus(ctx); uerr == nil {
		a.setState(func(s *State) { s.Upload.Configured = configured })
	} else if ctx.Err() == nil {
		a.logf("warn", "上传令牌状态读取失败：%s", shortError(uerr))
	}
	a.setState(func(s *State) {
		s.Phase = "idle"
		s.Substage = ""
		s.Progress = 0
		s.Error = nil
	})
	a.mu.Lock()
	stage := a.state.Stage
	installed := a.state.Env.Cert.Installed
	a.mu.Unlock()
	if stage == "welcome" || stage == "cert" || stage == "error" || (stage == "wechat" && !installed) {
		if installed {
			a.setStage("wechat")
		} else {
			a.setStage("cert")
		}
	}
	if auto {
		a.logf("info", "环境检查完成")
	}
}

func (a *App) fetchStatus(ctx context.Context) (map[string]any, error) {
	var status map[string]any
	err := a.runNode(ctx, "fetch.mjs", []string{"--status-json"}, func(ev map[string]any) {
		if str(ev["type"]) == "status" {
			if m, ok := ev["status"].(map[string]any); ok {
				status = m
			}
		}
	})
	if err != nil {
		return nil, err
	}
	if status == nil {
		return nil, errors.New("没有拿到环境状态")
	}
	return status, nil
}

func (a *App) applyStatus(st map[string]any) {
	env := EnvInfo{
		Checked:      true,
		Node:         str(st["node"]),
		Platform:     str(st["platform"]),
		Arch:         str(st["arch"]),
		PlatformText: str(st["platformText"]),
		Browser:      str(st["browser"]),
		WeChat:       boolean(st["wechat"]),
		CheckedAt:    time.Now().Format("15:04:05"),
	}
	if env.Browser != "" {
		env.Browser = filepath.Base(env.Browser)
	}
	if c, ok := st["cert"].(map[string]any); ok {
		env.Cert = CertInfo{
			Present:   boolean(c["present"]),
			Installed: boolean(c["installed"]),
			Desc:      str(c["desc"]),
			Manual:    a.manualCertCommand(),
			Error:     str(c["error"]),
		}
	}
	if p, ok := st["proxy"].(map[string]any); ok {
		env.Proxy = ProxyInfo{
			Text: str(p["text"]), Stale: boolean(p["staleBackup"]), Error: str(p["error"]),
			Foreign: boolean(p["foreign"]), ForeignText: str(p["foreignText"]),
		}
	}
	if p, ok := st["ports"].(map[string]any); ok {
		env.Ports = PortsInfo{MitmBusy: boolean(p["mitmBusy"]), PacBusy: boolean(p["pacBusy"])}
	}
	if d, ok := st["data"].(map[string]any); ok {
		env.Data = &DataInfo{
			Records: integer(d["records"]), TotalRecords: integer(d["totalRecords"]), EPlays: integer(d["ePlays"]), ZeroPlays: integer(d["zeroPlays"]), Charts: integer(d["charts"]), Days: integer(d["days"]), PlayerName: str(d["playerName"]),
			First: str(d["first"]), Last: str(d["last"]), FetchedAt: str(d["fetchedAt"]),
			DetailFailed: integer(d["detailFailed"]),
		}
	}
	a.setState(func(s *State) {
		s.Env = env
	})
	if env.Cert.Installed {
		a.logf("info", "根证书：已信任（%s）", env.Cert.Desc)
	} else if env.Cert.Present {
		a.logf("warn", "根证书：已生成，但还没装进信任区")
	} else {
		a.logf("info", "根证书：还没生成（安装时会自动生成）")
	}
}

func (a *App) certJob(uninstall bool) {
	ctx, j, err := a.beginJob("cert")
	if err != nil {
		a.logf("warn", "证书操作没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	action := "安装"
	args := []string{"--ca-only"}
	stage := "cert"
	if uninstall {
		action = "撤销"
		args = []string{"--ca-uninstall"}
	}
	a.setState(func(s *State) {
		s.Stage = stage
		s.Error = nil
		s.Phase = "installing"
		s.Substage = "正在" + action + "根证书"
		s.Progress = 5
	})
	a.logf("info", "开始%s根证书", action)
	limit := 5 * time.Minute
	if uninstall {
		limit = 2 * time.Minute
	}
	runCtx, cancelRun := context.WithTimeout(ctx, limit)
	defer cancelRun()
	err = a.runNode(runCtx, "fetch.mjs", args, nil)
	if ctx.Err() != nil {
		a.setPhase("idle", "操作已取消")
		return
	}
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		a.fail("cert", action+"根证书超时了", "系统授权窗口可能一直没有响应。可以点重试，或按下面命令手动执行。")
		return
	}
	status, serr := a.fetchStatus(ctx)
	if serr == nil {
		a.applyStatus(status)
	}
	installed := false
	if serr == nil {
		if c, ok := status["cert"].(map[string]any); ok {
			installed = boolean(c["installed"])
		}
	}
	if err != nil {
		hint := "如果系统没有弹出授权窗口，可以打开「终端」手动执行：\n" +
			"  " + a.manualCertCommand()
		if uninstall {
			hint = "可以用「钥匙串访问」或 certutil 手动删除 YYJ Extractor Root CA。"
		}
		a.fail("cert", action+"根证书没有成功："+shortError(err), hint)
		return
	}
	if !uninstall && !installed {
		a.fail("cert", "证书命令跑完了，但系统里还是查不到信任记录",
			"请在弹出的系统窗口里选择「始终信任」/「是」；然后点重试。也可以手动执行：\n  "+a.manualCertCommand())
		return
	}
	if uninstall && installed {
		a.fail("cert", "撤销命令跑完了，但信任区里还能查到这张根证书",
			"打开「钥匙串访问」搜索 YYJ Extractor Root CA，把本工具的证书删掉；或按日志里的 removeHint 手动执行。")
		return
	}
	a.setProgress(100)
	a.setState(func(s *State) {
		s.Phase = "idle"
		s.Substage = ""
		s.Stage = "wechat"
		if uninstall {
			s.Stage = "cert"
		}
	})
	if uninstall {
		a.logf("info", "根证书已撤销")
	} else {
		a.logf("info", "根证书已装好，可以开始抓取了")
	}
}

func (a *App) manualCertCommand() string {
	ca := filepath.Join(a.dataRoot, "certs", "ca.crt")
	if runtimeIsWindows() {
		return "certutil -addstore -user Root " + cmdQuote(ca)
	}
	return "security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db " + shellQuote(ca)
}

// 给用户复制到 shell 的路径做引号处理。APFS 允许文件名里出现引号/反斜杠，
// 直接拼 "..." 会拼出一条能被注入的命令。
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func cmdQuote(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

func shortError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.TrimSpace(err.Error())
	if len(msg) > 200 {
		msg = msg[:200] + "…"
	}
	return msg
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if name == "." {
			return nil
		}
		if d.IsDir() {
			return os.MkdirAll(filepath.Join(dst, name), 0o755)
		}
		if d.Name() == ".DS_Store" {
			return nil
		}
		return copyFile(p, filepath.Join(dst, name))
	})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	cerr := out.Close()
	if err != nil {
		return err
	}
	return cerr
}

// ---------- 用户动作 ----------

func (a *App) handleAction(name string) error {
	switch name {
	case "check":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.checkEnv(false)
	case "install-cert":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.certJob(false)
	case "uninstall-cert":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.certJob(true)
	case "wechat-ready", "start":
		// 简化流程：确认微信后直接开始抓取（token 抓取只需冷启动小程序，不再单列「重开小程序」一步）
		if err := a.ensureIdle(); err != nil {
			return err
		}
		a.setState(func(s *State) {
			s.Stage = "capture"
			s.Error = nil
			s.Phase = "capturing"
			s.Substage = "正在启动本地代理"
			s.Progress = 1
			s.Upload.Phase = ""
			s.Upload.Message = ""
		})
		go a.captureJob()
	case "cancel":
		a.cancelCurrent()
	case "restore":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.restoreJob()
	case "retry":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		a.retry()
	case "open-folder":
		return a.openFolder()
	case "open-output":
		return a.openFolder()
	case "quit":
		a.requestQuitSoon(400*time.Millisecond, "用户点击退出")
	case "again":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		a.setState(func(s *State) {
			s.Stage = "wechat"
			s.Error = nil
			s.Output = nil
			s.Progress = 0
			s.Substage = ""
			s.Upload.Phase = ""
			s.Upload.Message = ""
			s.Run = RunInfo{}
		})
		go a.checkEnv(false)
	case "upload":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.uploadJob()
	case "clear-upload-token":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.uploadTokenJob(false, "")
	case "refresh":
		// 界面轮询本身就会 touch，这里只用来保持连接
	default:
		return fmt.Errorf("不认识的操作：%s", name)
	}
	return nil
}

func (a *App) ensureIdle() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.job != nil {
		return errors.New("上一个操作还在跑，请稍等一秒再点")
	}
	return nil
}

func (a *App) retry() {
	if err := a.ensureIdle(); err != nil {
		return
	}
	a.mu.Lock()
	e := a.state.Error
	a.mu.Unlock()
	retry := "check"
	if e != nil && e.Retry != "" {
		retry = e.Retry
	}
	switch retry {
	case "cert":
		go a.certJob(false)
	case "capture":
		go a.captureJob()
	default:
		go a.checkEnv(false)
	}
}

func (a *App) restoreJob() {
	ctx, j, err := a.beginJob("restore")
	if err != nil {
		a.logf("warn", "还原没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	a.setState(func(s *State) {
		s.Phase = "restoring"
		s.Substage = "正在还原系统代理"
	})
	a.restoreProxy(25 * time.Second)
	if ctx.Err() == nil {
		if status, err := a.fetchStatus(ctx); err == nil {
			a.applyStatus(status)
		}
	}
	a.setState(func(s *State) {
		s.Phase = "idle"
		s.Substage = ""
	})
	a.logf("info", "代理还原操作结束")
}

func (a *App) restoreProxy(timeout time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	a.logf("info", "检查并还原系统代理")
	if err := a.runNode(ctx, "fetch.mjs", []string{"--restore"}, nil); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		a.logf("warn", "还原代理时出错：%s", shortError(err))
	}
	a.setState(func(s *State) { s.Env.Proxy.On = false })
}

func (a *App) openFolder() error {
	a.mu.Lock()
	out := a.state.Output
	a.mu.Unlock()
	dir := a.outputRoot
	if out != nil && out.Dir != "" {
		dir = out.Dir
	}
	if !openPath(dir) {
		return errors.New("没能打开文件夹")
	}
	return nil
}

// ---------- 小工具 ----------

func str(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return x.String()
	case nil:
		return ""
	default:
		return fmt.Sprintf("%v", x)
	}
}

func boolean(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return x == "true" || x == "1"
	case float64:
		return x != 0
	case json.Number:
		i, _ := x.Int64()
		return i != 0
	}
	return false
}

func integer(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case json.Number:
		i, _ := x.Int64()
		return int(i)
	case string:
		i, _ := strconv.Atoi(x)
		return i
	}
	return 0
}

func runtimeIsWindows() bool {
	return os.PathSeparator == '\\'
}
