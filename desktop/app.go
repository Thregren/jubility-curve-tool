package main

import (
	"bufio"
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
	Count int    `json:"count,omitempty"`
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
type UploadInfo struct {
	Configured   bool   `json:"configured"`
	HasData      bool   `json:"hasData"`
	HasPlayer    bool   `json:"hasPlayer"`
	HasAvatar    bool   `json:"hasAvatar"`
	TokenInvalid bool   `json:"tokenInvalid,omitempty"`
	Phase        string `json:"phase,omitempty"`
	Message      string `json:"message,omitempty"`
}

type State struct {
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
}

type App struct {
	mu       sync.Mutex
	logMu    sync.Mutex // 保护 logFile：日志写入与退出关闭不能互相踩
	dataRoot string
	appDir   string
	nodePath string
	stateDir string
	// 产物根目录：程序旁边（.app 则是 .app 所在目录）。
	outputRoot  string
	session     string
	sessionURL  string
	started     time.Time
	lastSeen    time.Time
	state       State
	job         *job
	logFile     *os.File
	server      *http.Server
	quitting    bool
	quitCh      chan struct{}
	fetchFatal  string
	uploadFatal string
	archiveNote string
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
	a.mu.Unlock()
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

func (a *App) beginJob(name string) (context.Context, *job, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.job != nil {
		return nil, nil, errors.New("已有任务在运行，请稍候")
	}
	ctx, cancel := context.WithCancel(context.Background())
	j := &job{name: name, cancel: cancel}
	a.job = j
	a.state.Busy = true
	a.state.Rev++
	return ctx, j, nil
}

func (a *App) endJob(j *job) {
	a.mu.Lock()
	if a.job == j {
		a.job = nil
	}
	a.state.Busy = false
	a.state.Rev++
	a.mu.Unlock()
}

func (a *App) cancelCurrent() {
	a.mu.Lock()
	j := a.job
	a.mu.Unlock()
	if j == nil {
		return
	}
	a.logf("warn", "正在取消当前任务…")
	j.cancel()
}

func (a *App) fail(retry, message, hint string) {
	a.logf("err", "%s", message)
	a.setState(func(s *State) {
		s.Stage = "error"
		s.Phase = "idle"
		s.Substage = ""
		s.Error = &ErrorInfo{Message: message, Hint: hint, Retry: retry}
	})
}

// ---------- 子进程 ----------

func (a *App) nodeCommand(ctx context.Context, script string, args []string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, a.nodePath, append([]string{script}, args...)...)
	cmd.Dir = a.appDir
	env := childEnv()
	env = append(env,
		"YYJ_PROGRESS=1",
		"YYJ_PARENT_WATCH=1",
		"YYJ_CERT_DIR="+filepath.Join(a.dataRoot, "certs"),
		"YYJ_STATE_DIR="+a.stateDir,
	)
	cmd.Env = env
	configureProc(cmd)
	return cmd
}

func childEnv() []string {
	out := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(key) {
		case "NODE_OPTIONS", "NODE_PATH", "YYJ_RENDERER", "YYJ_BROWSER", "ELECTRON_RUN_AS_NODE":
			continue
		}
		out = append(out, kv)
	}
	return out
}

func (a *App) runNode(ctx context.Context, script string, args []string, onEvent func(map[string]any)) error {
	return a.runNodeWithInput(ctx, script, args, "", onEvent)
}

// runNodeWithInput 允许给子进程 stdin 写一小段数据后立即关闭（上传令牌经管道传入，不落 argv）。
// 普通抓取/渲染不传 input，stdin 写端保持打开到进程结束（Node 用它感知宿主是否还活着）。
func (a *App) runNodeWithInput(ctx context.Context, script string, args []string, input string, onEvent func(map[string]any)) error {
	cmd := a.nodeCommand(ctx, script, args)
	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return err
	}
	cmd.Stdin = stdinR
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdinR.Close()
		stdinW.Close()
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdinR.Close()
		stdinW.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		stdinR.Close()
		stdinW.Close()
		return err
	}
	// 父进程活着时保持写端；进程被强杀时 OS 会关掉它，Node 侧收到 EOF 会还原代理。
	_ = stdinR.Close()
	defer stdinW.Close()
	if input != "" {
		// 写入后马上关掉写端，子进程的 stdin 读到 EOF；upload.mjs --save-token 就等这个
		if _, werr := io.WriteString(stdinW, input); werr == nil {
			_ = stdinW.Close()
		}
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		scanLines(stdout, func(line string) { a.handleNodeLine(line, onEvent) })
	}()
	go func() {
		defer wg.Done()
		scanLines(stderr, func(line string) { a.logf("warn", "%s", line) })
	}()
	done := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		wg.Wait()
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		killTree(cmd)
		<-done
		return ctx.Err()
	}
}

func scanLines(r io.Reader, fn func(string)) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if strings.TrimSpace(line) != "" {
			fn(line)
		}
	}
}

func (a *App) handleNodeLine(line string, onEvent func(map[string]any)) {
	if strings.HasPrefix(line, "@@YYJ@@") {
		var ev map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "@@YYJ@@")), &ev); err == nil {
			if onEvent != nil {
				onEvent(ev)
			}
			return
		}
	}
	level := "info"
	if strings.Contains(line, "!!") || strings.Contains(line, "警告") {
		level = "warn"
	}
	a.logf(level, "%s", line)
}

// refreshLocalUploadInfo 只读检查本地是否已有可上传的快照（不抓取、不联网）。
// 这样用户装好工具/上次抓过数据后，可以直接从首页上传已有数据。
func (a *App) refreshLocalUploadInfo() {
	stateDir := a.stateDir
	hasData := stateDir != "" && fileExists(filepath.Join(stateDir, "records.json"))
	hasPlayer := stateDir != "" && fileExists(filepath.Join(stateDir, "player.json"))
	hasAvatar := false
	if stateDir != "" {
		for _, name := range []string{"avatar.png", "avatar.jpg", "avatar.jpeg", "avatar.webp", "avatar.gif"} {
			if fileExists(filepath.Join(stateDir, name)) {
				hasAvatar = true
				break
			}
		}
	}
	a.setState(func(s *State) {
		s.Upload.HasData = hasData
		s.Upload.HasPlayer = hasPlayer
		s.Upload.HasAvatar = hasAvatar
	})
}

// ---------- 环境检查 ----------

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
			Records: integer(d["records"]), EPlays: integer(d["ePlays"]), ZeroPlays: integer(d["zeroPlays"]), Charts: integer(d["charts"]), Days: integer(d["days"]),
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

func (a *App) fetchUploadStatus(ctx context.Context) (bool, error) {
	var st map[string]any
	err := a.runNode(ctx, "upload.mjs", []string{"--status-json"}, func(ev map[string]any) {
		if str(ev["type"]) == "upload-status" {
			if m, ok := ev["status"].(map[string]any); ok {
				st = m
			}
		}
	})
	if err != nil {
		return false, err
	}
	if st == nil {
		return false, errors.New("没有拿到上传令牌状态")
	}
	return boolean(st["configured"]), nil
}

// ---------- 上传到谱面查看器 ----------

// applyUploadEvent 更新界面的上传状态；令牌内容不会出现在事件里。
func (a *App) applyUploadEvent(ev map[string]any) {
	if str(ev["type"]) != "upload" {
		return
	}
	switch str(ev["event"]) {
	case "start":
		files := make([]string, 0, 3)
		if arr, ok := ev["files"].([]any); ok {
			for _, x := range arr {
				if name := str(x); name != "" {
					files = append(files, name)
				}
			}
		}
		msg := "正在上传：" + strings.Join(files, "、")
		a.setState(func(s *State) {
			s.Upload.Phase = "uploading"
			s.Upload.Message = msg
		})
	case "file":
		file := str(ev["file"])
		state := str(ev["state"])
		switch state {
		case "attempt":
			a.setState(func(s *State) {
				s.Upload.Phase = "uploading"
				s.Upload.Message = "正在上传 " + file + "…"
			})
		case "retry":
			wait := integer(ev["waitMs"])
			secs := (wait + 999) / 1000
			if secs < 0 {
				secs = 0
			}
			a.setState(func(s *State) {
				s.Upload.Phase = "uploading"
				s.Upload.Message = fmt.Sprintf("%s 暂时失败，%d 秒后重试…", file, secs)
			})
		}
	case "error":
		msg := str(ev["message"])
		status := integer(ev["status"])
		invalid := boolean(ev["tokenInvalid"]) || status == 401 || status == 403
		a.mu.Lock()
		a.uploadFatal = msg
		a.mu.Unlock()
		if msg != "" {
			a.setState(func(s *State) {
				s.Upload.Phase = "error"
				s.Upload.Message = msg
				if invalid {
					s.Upload.TokenInvalid = true
				}
			})
		}
	case "done":
		summary := str(ev["summary"])
		a.setState(func(s *State) {
			s.Upload.Phase = "done"
			s.Upload.Message = summary
			s.Upload.TokenInvalid = false
		})
	}
}

func (a *App) uploadTokenJob(save bool, token string) {
	ctx, j, err := a.beginJob("upload-token")
	if err != nil {
		a.logf("warn", "上传令牌操作没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	action := "清除上传令牌"
	args := []string{"--clear-token"}
	input := ""
	if save {
		action = "保存上传令牌"
		args = []string{"--save-token"}
		input = token + "\n"
	}
	a.mu.Lock()
	a.uploadFatal = ""
	a.mu.Unlock()
	a.setState(func(s *State) {
		s.Upload.Phase = "saving"
		s.Upload.Message = "正在" + action + "…"
	})
	a.logf("info", "开始%s", action)
	err = a.runNodeWithInput(ctx, "upload.mjs", args, input, a.applyUploadEvent)
	if ctx.Err() != nil {
		a.setState(func(s *State) {
			s.Upload.Phase = "idle"
			s.Upload.Message = "操作已取消"
		})
		return
	}
	if err != nil {
		a.mu.Lock()
		msg := a.uploadFatal
		a.mu.Unlock()
		if msg == "" {
			msg = action + "失败：" + shortError(err)
		}
		a.setState(func(s *State) {
			s.Upload.Phase = "error"
			s.Upload.Message = msg
		})
		a.logf("err", "%s", msg)
		return
	}
	configured, serr := a.fetchUploadStatus(ctx)
	if serr != nil {
		configured = save
	}
	doneMsg := action + "成功"
	if save {
		doneMsg = "上传令牌已保存到系统凭据库"
	} else {
		doneMsg = "已清除上传令牌"
	}
	a.setState(func(s *State) {
		s.Upload.Configured = configured
		s.Upload.TokenInvalid = false
		s.Upload.Phase = "idle"
		s.Upload.Message = doneMsg
	})
	a.logf("info", "%s", doneMsg)
}

func (a *App) uploadJob() {
	ctx, j, err := a.beginJob("upload")
	if err != nil {
		a.logf("warn", "上传没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	// 不抓取也能上传：每次点上传时重新看一眼本地状态目录里有没有上次留下的快照
	a.refreshLocalUploadInfo()
	a.mu.Lock()
	configured := a.state.Upload.Configured
	hasData := a.state.Upload.HasData
	a.uploadFatal = ""
	a.mu.Unlock()
	if !configured {
		a.setState(func(s *State) {
			s.Upload.Phase = "error"
			s.Upload.Message = "还没有配置上传令牌：请登录谱面查看器，在「我的账号 → 外部工具上传」生成令牌，再粘贴到下方保存。"
		})
		return
	}
	if !hasData {
		a.setState(func(s *State) {
			s.Upload.Phase = "error"
			s.Upload.Message = "本机还没有可上传的游戏数据（找不到 records.json）。可以先完成一次抓取，或把已有的数据目录放到本机后点「重新检查」。"
		})
		return
	}
	a.setState(func(s *State) {
		s.Upload.Phase = "uploading"
		s.Upload.Message = "正在准备上传…"
	})
	a.logf("info", "开始上传游戏数据到 ub.thregren.world")
	err = a.runNode(ctx, "upload.mjs", nil, a.applyUploadEvent)
	if ctx.Err() != nil {
		a.setState(func(s *State) {
			s.Upload.Phase = "idle"
			s.Upload.Message = "上传已取消"
		})
		return
	}
	if err != nil {
		a.mu.Lock()
		msg := a.uploadFatal
		a.mu.Unlock()
		if msg == "" {
			msg = "上传失败：" + shortError(err)
		}
		a.setState(func(s *State) {
			s.Upload.Phase = "error"
			s.Upload.Message = msg
		})
		a.logf("err", "上传失败：%s", msg)
		return
	}
	a.setState(func(s *State) {
		s.Upload.TokenInvalid = false
		if s.Upload.Phase != "done" {
			s.Upload.Phase = "done"
			s.Upload.Message = "上传完成"
		}
	})
}

// ---------- 证书 ----------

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

// ---------- 抓取 ----------

func (a *App) captureJob() {
	ctx, j, err := a.beginJob("capture")
	if err != nil {
		a.logf("warn", "抓取没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)

	a.mu.Lock()
	certOK := a.state.Env.Cert.Installed
	a.fetchFatal = ""
	a.mu.Unlock()
	if !certOK {
		a.fail("cert", "还没有安装根证书，抓取请求会被微信丢掉", "先回到上一步安装证书。")
		return
	}

	// 开抓前再确认一次「系统实际生效的代理」不是 VPN。networksetup 改的是网络服务，
	// VPN 的 Network Extension 会盖掉它；这一步能把「等 4 分钟一条连接都没有」提前变成一句人话。
	if status, serr := a.fetchStatus(ctx); serr == nil {
		a.applyStatus(status)
	}
	a.mu.Lock()
	foreign := a.state.Env.Proxy.Foreign
	foreignText := a.state.Env.Proxy.ForeignText
	a.mu.Unlock()
	if foreign {
		a.fail("capture", "系统代理现在被别的软件接管："+foreignText,
			"先在 Shadowrocket / Tailscale / Clash / Surge 里点「停止」（不用退出 App），再点重试。\n"+
				"VPN 会覆盖程序设置的代理，不停止的话一个请求都收不到。")
		return
	}

	start := time.Now()
	a.setState(func(s *State) {
		s.Stage = "capture"
		s.Error = nil
		s.Output = nil
		s.Progress = 2
		s.Phase = "capturing"
		s.Substage = "正在启动本地代理"
		s.Run = RunInfo{StartedAt: start.UnixMilli()}
	})
	a.logf("info", "开始抓取：等你在微信里打开小程序")

	defer a.restoreProxy(25 * time.Second)

	err = a.runNode(ctx, "fetch.mjs", []string{"--wait", "240"}, a.applyFetchEvent)
	if ctx.Err() != nil {
		a.fail("capture", "已取消抓取", "系统代理已经还原。可以重新开始，或者先检查环境。")
		return
	}
	if err == nil {
		a.refreshLocalUploadInfo()
	}
	if err != nil {
		a.mu.Lock()
		fatal := a.fetchFatal
		a.mu.Unlock()
		msg := fatal
		if msg == "" {
			msg = err.Error()
		}
		friendly, hint := explainFetchError(msg)
		a.fail("capture", friendly, hint)
		return
	}

	a.renderOutputs(ctx)
}

func (a *App) applyFetchEvent(ev map[string]any) {
	t := str(ev["type"])
	switch t {
	case "start":
		a.logf("info", "抓取进程已启动（Node %s）", str(ev["node"]))
	case "phase":
		switch str(ev["name"]) {
		case "login":
			a.setSubstage("系统代理已接管，等待小程序发请求")
			a.setProgress(3)
		case "player":
			a.setSubstage("正在获取玩家昵称和头像")
			a.setProgress(9)
		case "crawl":
			a.setSubstage("正在抓取月度游玩记录")
			a.setProgress(10)
		case "details":
			a.setSubstage("正在补全每局详情")
			a.setProgress(32)
		case "repair":
			a.setSubstage("正在补抓没拿到详情的记录")
			a.setProgress(61)
		}
	case "proxy":
		if str(ev["phase"]) == "on" {
			targets := "本机"
			if ts, ok := ev["targets"].([]any); ok && len(ts) > 0 {
				parts := make([]string, 0, len(ts))
				for _, x := range ts {
					parts = append(parts, str(x))
				}
				targets = strings.Join(parts, "、")
			}
			a.setState(func(s *State) {
				s.Env.Proxy.On = true
				s.Env.Proxy.Mode = str(ev["mode"])
				s.Env.Proxy.Target = targets
				s.Env.Proxy.Foreign = boolean(ev["foreign"])
				if t := str(ev["foreignText"]); t != "" {
					s.Env.Proxy.ForeignText = t
				}
			})
			a.logf("info", "系统代理已临时接管：%s", targets)
			if boolean(ev["foreign"]) {
				a.logf("warn", "系统生效的代理不是本工具：%s", str(ev["foreignText"]))
			}
		} else {
			a.setState(func(s *State) { s.Env.Proxy.On = false })
			a.logf("info", "系统代理已还原")
		}
	case "login":
		switch str(ev["phase"]) {
		case "attempt":
			attempt := integer(ev["attempt"])
			a.setState(func(s *State) {
				s.Run.Attempts = attempt
				s.Run.Deadline = 0
			})
			if attempt > 1 {
				a.logf("warn", "第 %d 轮等待登录态", attempt)
			}
		case "waiting":
			seconds := integer(ev["seconds"])
			left := integer(ev["left"])
			deadline := time.Now().Add(time.Duration(seconds) * time.Second)
			if left > 0 {
				deadline = time.Now().Add(time.Duration(left) * time.Second)
			}
			a.setState(func(s *State) { s.Run.Deadline = deadline.UnixMilli() })
			a.setSubstage("等你点开曲目详情")
			a.setProgress(4)
		case "timeout":
			a.setState(func(s *State) { s.Run.Deadline = 0 })
			a.setSubstage("这一轮没等到，正在重新等")
			a.logf("warn", "这一轮没等到登录态，脚本会继续等")
		case "no-roleid":
			a.setState(func(s *State) { s.Run.Deadline = 0 })
			a.logf("warn", "截到了 token，但没截到 roleid，正在重试")
		case "captured":
			a.setState(func(s *State) {
				s.Run.TokenCaptured = true
				s.Run.Deadline = 0
			})
			a.setSubstage("已截到登录态，微信可以退出了")
			a.setProgress(8)
			a.logf("info", "已截到登录态，开始抓取")
		}
	case "connect":
		a.setState(func(s *State) { s.Run.Connections++ })
		a.setSubstage("检测到小程序连接，请点开一首曲目的详情")
		a.setProgress(6)
	case "roleid":
		a.logf("info", "已取到 roleid")
	case "player":
		name := str(ev["name"])
		hasAvatar := boolean(ev["hasAvatar"])
		a.setState(func(s *State) { s.Run.PlayerName = name })
		if hasAvatar {
			a.logf("info", "玩家资料：%s（含头像）", name)
		} else {
			a.logf("info", "玩家资料：%s", name)
		}
	case "crawl-start":
		months := integer(ev["months"])
		a.setState(func(s *State) {
			s.Run.MonthTotal = months
			s.Run.Months = 0
		})
		a.logf("info", "开始抓取 %d 个月的记录", months)
	case "crawl":
		idx := integer(ev["index"])
		months := integer(ev["months"])
		cum := integer(ev["cumulative"])
		a.setState(func(s *State) {
			s.Run.MonthTotal = months
			s.Run.Months = idx
			s.Run.Records = cum
		})
		if months > 0 {
			a.setProgress(10 + 22*idx/months)
		}
		a.setSubstage(fmt.Sprintf("抓取月度记录 %d/%d，已拿到 %d 条", idx, months, cum))
		a.logf("info", "月份 %s：%d 条（累计 %d 条）", str(ev["month"]), integer(ev["records"]), cum)
	case "details-start":
		total := integer(ev["total"])
		a.setState(func(s *State) {
			s.Run.DetailTotal = total
			s.Run.Details = 0
		})
		a.setProgress(32)
		a.logf("info", "开始补全 %d 条详情", total)
	case "details":
		done := integer(ev["done"])
		total := integer(ev["total"])
		if total <= 0 {
			total = 1
		}
		a.setState(func(s *State) {
			s.Run.Details = done
			s.Run.DetailTotal = total
			if done > 0 && s.Run.StartedAt > 0 {
				el := time.Since(time.UnixMilli(s.Run.StartedAt))
				s.Run.ETA = int64((el * time.Duration(total-done) / time.Duration(done)).Seconds())
			}
		})
		a.setProgress(32 + 30*done/total)
		a.setSubstage(fmt.Sprintf("补全详情 %d/%d", done, total))
	case "repair":
		remaining := integer(ev["remaining"])
		round := integer(ev["round"])
		a.setState(func(s *State) { s.Run.Repair = remaining })
		a.setProgress(61)
		a.setSubstage(fmt.Sprintf("第 %d 轮补抓，还剩 %d 条", round, remaining))
		a.logf("warn", "有 %d 条详情没拿到，正在第 %d 轮补抓", remaining, round)
	case "save":
		a.setProgress(65)
		a.setSubstage("正在写入游玩快照")
	case "done":
		stats := DataInfo{
			Records: integer(ev["records"]), EPlays: integer(ev["ePlays"]), ZeroPlays: integer(ev["zeroPlays"]), Charts: integer(ev["charts"]), Days: integer(ev["days"]),
			DetailFailed: integer(ev["detailFailed"]),
		}
		a.setState(func(s *State) {
			s.Run.Records = stats.Records
			s.Run.TokenRecoveries = integer(ev["tokenRecoveries"])
			s.Run.ETA = 0
			s.Env.Data = &stats
		})
		a.setProgress(67)
		a.setSubstage(fmt.Sprintf("抓完了：%d 条记录 / %d 张谱面", stats.Records, stats.Charts))
		a.logf("info", "抓取完成：%d 条记录，%d 张谱面，%d 个游玩日，E %d 局 / 0 分 %d 局另计", stats.Records, stats.Charts, stats.Days, stats.EPlays, stats.ZeroPlays)
		if stats.DetailFailed > 0 {
			a.logf("warn", "有 %d 条详情最终没拿到，已跳过（不影响其它记录）", stats.DetailFailed)
		}
	case "fatal":
		a.mu.Lock()
		a.fetchFatal = str(ev["message"])
		a.mu.Unlock()
	case "token":
		if str(ev["phase"]) == "expired" {
			a.setSubstage("登录态过期，正在重新截取")
			a.setState(func(s *State) { s.Run.TokenRecoveries++ })
			a.logf("warn", "登录态过期，脚本会重新等你点一次曲目详情")
		}
	}
}

func explainFetchError(msg string) (string, string) {
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(msg, "TIMEOUT") || strings.Contains(msg, "没等到 token"):
		return "没等到微信的登录请求", "确认微信已经登录、小程序是重新打开的、VPN 已经停掉；然后重试。"
	case strings.Contains(msg, "roleid"):
		return "截到了登录态，但没拿到账号信息", "回到小程序，再点开一首曲目的详情页，然后重试。"
	case strings.Contains(msg, "没抓到任何记录") || strings.Contains(msg, "没有任何记录"):
		return "登录成功，但账号里没有游玩记录", "确认这个微信号在小程序里能看到成绩，再重试。"
	case strings.Contains(msg, "连续失败"):
		return "服务器一直没有正常响应", "稍等一两分钟再试；也可以先点「还原系统代理」。"
	case strings.Contains(msg, "上一轮还在跑"):
		return "上一轮抓取还没有结束", "等十几秒再试；如果一直这样，退出程序后重新打开。"
	case strings.Contains(low, "econnrefused") || strings.Contains(low, "network"):
		return "连不上服务器", "检查网络，或者先关掉 VPN / 代理再试。"
	}
	txt := strings.TrimSpace(msg)
	if len(txt) > 220 {
		txt = txt[:220] + "…"
	}
	if txt == "" {
		txt = "抓取没有完成"
	}
	return txt, "点「重试」再走一次；如果反复失败，展开运行日志把最后几行发出来。"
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

// ---------- 出图 / 报告 ----------

func (a *App) renderOutputs(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	a.mu.Lock()
	started := time.Now()
	if a.state.Run.StartedAt > 0 {
		started = time.UnixMilli(a.state.Run.StartedAt)
	}
	a.mu.Unlock()
	a.setState(func(s *State) {
		s.Phase = "rendering"
		s.Substage = "正在生成透视报告"
	})
	a.setProgress(68)
	a.logf("info", "开始生成透视报告")

	// 清掉上一轮的 out/，避免旧图/旧报告混进这次归档。
	outDir := filepath.Join(a.appDir, "out")
	if err := os.RemoveAll(outDir); err != nil {
		a.fail("render", "无法清理上一次的临时输出："+shortError(err), "检查程序数据目录是否可写。")
		return
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		a.fail("render", "无法准备输出目录："+shortError(err), "检查程序目录是否可写。")
		return
	}

	if ctx.Err() != nil {
		a.fail("capture", "已取消生成", "可以点「重新生成」继续。")
		return
	}

	stats := a.statsFromMeta()
	if err := a.runNode(ctx, "report.mjs", []string{"--no-open"}, func(ev map[string]any) {
		if str(ev["type"]) != "report-stats" {
			return
		}
		if stats == nil {
			stats = &DataInfo{}
		}
		stats.Records = integer(ev["records"])
		stats.EPlays = integer(ev["ePlays"])
		stats.ZeroPlays = integer(ev["zeroPlays"])
		stats.Charts = integer(ev["charts"])
		stats.Days = integer(ev["days"])
		stats.First = str(ev["first"])
		stats.Last = str(ev["last"])
	}); err != nil {
		a.fail("render", "透视报告没有生成成功", "报告失败通常是有记录字段异常，请把日志发出来。")
		return
	}
	a.setProgress(92)

	a.setState(func(s *State) { s.Substage = "正在保存报告和数据到归档目录" })
	out, err := a.archiveOutput(started, stats)
	if err != nil {
		a.fail("render", "产物已生成，但归档失败："+shortError(err), "确认程序所在目录可写，或者用启动参数 --output-dir 指定一个目录。")
		return
	}
	a.setState(func(s *State) {
		s.Output = out
		s.Progress = 100
		s.Phase = "idle"
		s.Substage = "完成"
		s.Stage = "done"
	})
	a.logf("info", "产物已保存到 %s", out.Dir)
}

func (a *App) renderAgain() {
	ctx, j, err := a.beginJob("render")
	if err != nil {
		a.logf("warn", "生成没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	a.setState(func(s *State) {
		s.Stage = "capture"
		s.Error = nil
		s.Progress = 66
		s.Phase = "rendering"
		s.Substage = "正在重新生成产物"
		s.Run.StartedAt = time.Now().UnixMilli()
	})
	// 重新生成之前先把本机历史记录的游玩分析补上：老快照没有 segments/timing/exJud 时，
	// 从 data/raw 的详情归档补，纯本地、不联网。没有 records.json 就跳过。
	if fileExists(filepath.Join(a.stateDir, "records.json")) {
		if err := a.runNode(ctx, "fetch.mjs", []string{"--backfill-analysis"}, nil); err != nil {
			a.fail("render", "补齐本机历史记录失败", "确认没有其他抓取正在运行，再试一次。")
			return
		}
	}
	a.renderOutputs(ctx)
}

// ---------- 归档 ----------

func (a *App) archiveOutput(started time.Time, stats *DataInfo) (*OutputInfo, error) {
	src := filepath.Join(a.appDir, "out")
	if !fileExists(filepath.Join(src, "report.html")) {
		return nil, errors.New("没有找到 out/report.html")
	}
	dir, err := reserveArchiveDir(a.outputRoot, started, buildVersion)
	if err != nil {
		return nil, err
	}
	rollback := func(err error) (*OutputInfo, error) {
		_ = os.RemoveAll(dir)
		return nil, err
	}
	if err := copyTree(src, dir); err != nil {
		return rollback(err)
	}
	dataDir := filepath.Join(dir, "data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return rollback(err)
	}
	for _, name := range []string{"records.json", "fetch-meta.json", "player.json"} {
		s := filepath.Join(a.stateDir, name)
		if !fileExists(s) {
			s = filepath.Join(a.appDir, "data", name)
		}
		if fileExists(s) {
			if err := copyFile(s, filepath.Join(dataDir, name)); err != nil {
				return rollback(err)
			}
		}
	}
	if entries, err := os.ReadDir(a.stateDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || !strings.HasPrefix(e.Name(), "avatar.") {
				continue
			}
			if err := copyFile(filepath.Join(a.stateDir, e.Name()), filepath.Join(dataDir, e.Name())); err != nil {
				return rollback(err)
			}
		}
	}
	logs := a.snapshot().Logs
	if err := os.WriteFile(filepath.Join(dir, "运行日志.txt"), []byte(formatLogs(logs)), 0o644); err != nil {
		return rollback(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "说明.txt"), []byte(readmeText(a, stats, started)), 0o644); err != nil {
		return rollback(err)
	}
	info := &OutputInfo{Dir: dir, CreatedAt: started.Format("2006-01-02 15:04:05"), Stats: stats}
	info.Files = collectOutputFiles(dir)
	return info, nil
}

// 原子占用目录名：同秒的两次运行不能覆盖彼此，无法写入时立即返回错误。
func reserveArchiveDir(root string, started time.Time, version string) (string, error) {
	base := started.Format("2006-01-02_15-04-05") + "-v" + version
	name := base
	for n := 2; ; n++ {
		dir := filepath.Join(root, name)
		err := os.Mkdir(dir, 0o755)
		if err == nil {
			return dir, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", err
		}
		name = fmt.Sprintf("%s-%d", base, n)
	}
}

func (a *App) statsFromMeta() *DataInfo {
	b, err := os.ReadFile(filepath.Join(a.stateDir, "fetch-meta.json"))
	if err != nil {
		b, err = os.ReadFile(filepath.Join(a.appDir, "data", "fetch-meta.json"))
	}
	if err != nil {
		return nil
	}
	var m DataInfo
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return &m
}

func collectOutputFiles(dir string) []OutputFile {
	var files []OutputFile
	add := func(name, label, kind string) {
		p := filepath.Join(dir, name)
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			return
		}
		files = append(files, OutputFile{Name: name, Label: label, Kind: kind, Size: st.Size()})
	}
	add("report.html", "透视报告", "html")
	pivot := filepath.Join(dir, "pivot")
	if entries, err := os.ReadDir(pivot); err == nil {
		n := 0
		var size int64
		for _, e := range entries {
			if e.Type().IsRegular() && filepath.Ext(e.Name()) == ".csv" {
				n++
				if st, err := e.Info(); err == nil {
					size += st.Size()
				}
			}
		}
		if n > 0 {
			files = append(files, OutputFile{Name: "pivot", Label: fmt.Sprintf("数据表（%d 个 CSV）", n), Kind: "csv", Count: n, Size: size})
		}
	}
	add("data/records.json", "原始快照", "json")
	return files
}

func formatLogs(logs []LogLine) string {
	var b strings.Builder
	for _, l := range logs {
		fmt.Fprintf(&b, "%s [%s] %s\n", l.At, l.Level, l.Text)
	}
	return b.String()
}

func readmeText(a *App, stats *DataInfo, started time.Time) string {
	var b strings.Builder
	b.WriteString("\uFEFF")
	b.WriteString("音游街 · 游玩 & jubility 透视\n")
	b.WriteString("========================================\n\n")
	b.WriteString("工具版本：v" + buildVersion + "\n")
	b.WriteString("生成时间：" + started.Format("2006-01-02 15:04:05") + "\n")
	if p := playerNameOf(a.stateDir); p != "" {
		b.WriteString("玩家：" + p + "\n")
	}
	if stats != nil {
		fmt.Fprintf(&b, "记录：%d 条 / 谱面 %d 张 / 游玩日 %d 个", stats.Records, stats.Charts, stats.Days)
		if stats.First != "" && stats.Last != "" {
			fmt.Fprintf(&b, "（%s ~ %s）", stats.First, stats.Last)
		}
		b.WriteString("\n")
		if stats.EPlays > 0 {
			fmt.Fprintf(&b, "E 成绩另计：%d 局\n", stats.EPlays)
		}
		if stats.DetailFailed > 0 {
			fmt.Fprintf(&b, "详情失败：%d 条（已跳过）\n", stats.DetailFailed)
		}
	}
	b.WriteString(`
文件说明
----------------------------------------
report.html          透视报告，双击用浏览器打开；数据、样式、字体都在里面，断网也能看
pivot/               明细、谱面库、best60 和常用交叉表，Excel / Numbers 直接开
data/records.json    这次抓取的原始快照，以后想重算可以用
data/player.json     玩家资料（昵称/roleid/原始响应）
data/avatar.*        玩家头像

关于系统改动
----------------------------------------
- 抓取时程序临时接管了系统代理，结束/取消时已经自动还原。
- 根证书（YYJ Extractor Root CA）还装在当前用户的信任区里，方便下次抓取。
  不想留：打开程序，在完成页点「撤销根证书」。
  也可以手动删除 ` + filepath.Join(a.dataRoot, "certs", "ca.crt") + ` 后重新安装。
- 这些记录只存在这台电脑上，程序不会上传任何数据。
`)
	return b.String()
}

func playerNameOf(stateDir string) string {
	b, err := os.ReadFile(filepath.Join(stateDir, "player.json"))
	if err != nil {
		return ""
	}
	var p struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(b, &p) != nil {
		return ""
	}
	return strings.TrimSpace(p.Name)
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
	case "render-again":
		if err := a.ensureIdle(); err != nil {
			return err
		}
		go a.renderAgain()
	case "open-report":
		return a.openReport()
	case "open-folder":
		return a.openFolder()
	case "open-output":
		return a.openFolder()
	case "quit":
		go func() {
			time.Sleep(150 * time.Millisecond)
			a.shutdown(a.server)
			select {
			case <-a.quitCh:
			default:
				close(a.quitCh)
			}
		}()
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
	case "render":
		go a.renderAgain()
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

func (a *App) openReport() error {
	a.mu.Lock()
	out := a.state.Output
	a.mu.Unlock()
	target := filepath.Join(a.appDir, "out", "report.html")
	if out != nil && fileExists(filepath.Join(out.Dir, "report.html")) {
		target = filepath.Join(out.Dir, "report.html")
	}
	if !fileExists(target) {
		return errors.New("报告还没生成")
	}
	if !openPath(target) {
		return errors.New("没能调用系统默认浏览器")
	}
	return nil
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
