package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func randomHexBytes(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func (a *App) yybBinPath() string {
	name := "yyb-go"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(a.appDir, "yyb", name)
}

func readEnvFile(path string) map[string]string {
	out := map[string]string{}
	b, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out
}

func freeTCPPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func (a *App) syncYYBResources(src, dst string) error {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	for _, sub := range []string{"static", "templates", ".web-assets"} {
		s := filepath.Join(src, sub)
		if st, err := os.Stat(s); err == nil && st.IsDir() {
			_ = os.RemoveAll(filepath.Join(dst, sub))
			if err := copyTree(s, filepath.Join(dst, sub)); err != nil {
				return err
			}
		}
	}
	for _, sub := range []string{"db", "avatars", "qr"} {
		if err := os.MkdirAll(filepath.Join(dst, sub), 0o755); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) yybHealth(base string) bool {
	c := &http.Client{Timeout: 1200 * time.Millisecond}
	resp, err := c.Get(base + "/health")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return false
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	return strings.Contains(string(body), `"ok":true`)
}

// ensureYYBSidecar 启动或复用本地 YYB 服务；只监听 127.0.0.1 的随机端口。
func (a *App) ensureYYBSidecar() error {
	a.mu.Lock()
	base := a.yybURL
	a.mu.Unlock()
	if base != "" && a.yybHealth(base) {
		return nil
	}
	bin := a.yybBinPath()
	if !fileExists(bin) {
		return errors.New("扫码组件缺失：" + bin)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(bin, 0o755)
	}
	resDir := filepath.Join(a.dataRoot, "yyb-resource")
	payloadRes := filepath.Join(a.appDir, "yyb", "resource")
	if err := a.syncYYBResources(payloadRes, resDir); err != nil {
		return fmt.Errorf("准备扫码组件资源失败：%w", err)
	}
	envPath := filepath.Join(a.dataRoot, "yyb.env")
	env := readEnvFile(envPath)
	if env["YYB_ADMIN_USER"] == "" {
		env["YYB_ADMIN_USER"] = "admin"
	}
	if env["YYB_ADMIN_PASSWORD"] == "" {
		env["YYB_ADMIN_PASSWORD"] = randomHexBytes(16)
	}
	if env["YYB_PROTOCOL_TOKEN"] == "" {
		env["YYB_PROTOCOL_TOKEN"] = randomHexBytes(24)
	}
	if env["YYB_ACCOUNT_LINK_KEY"] == "" {
		env["YYB_ACCOUNT_LINK_KEY"] = randomHexBytes(24)
	}
	port, err := freeTCPPort()
	if err != nil {
		return fmt.Errorf("分配本地扫码端口失败：%w", err)
	}
	ordered := []struct{ k, v string }{
		{"YYB_AUTH_DRIVER", "sqlite"},
		{"YYB_AUTH_DSN", ""},
		{"YYB_ADMIN_USER", env["YYB_ADMIN_USER"]},
		{"YYB_ADMIN_PASSWORD", env["YYB_ADMIN_PASSWORD"]},
		{"YYB_ACCOUNT_LINK_KEY", env["YYB_ACCOUNT_LINK_KEY"]},
		{"YYB_PROTOCOL_TOKEN", env["YYB_PROTOCOL_TOKEN"]},
		{"YYB_COOKIE_SECURE", "false"},
		{"YYB_BIND_ADDRESS", "127.0.0.1"},
		{"YYB_PORT", strconv.Itoa(port)},
		{"YYB_ENABLE_PC_LOGIN", "false"},
		{"YYB_CIRCUIT_BREAKER", "on"},
		{"YYB_DEVICE_IDENTITY", "stable"},
	}
	var sb strings.Builder
	for _, kv := range ordered {
		sb.WriteString(kv.k + "=" + kv.v + "\n")
	}
	if err := os.WriteFile(envPath, []byte(sb.String()), 0o600); err != nil {
		return fmt.Errorf("写入扫码组件配置失败：%w", err)
	}
	logDir := filepath.Join(a.dataRoot, "logs")
	_ = os.MkdirAll(logDir, 0o755)
	logFile, _ := os.OpenFile(filepath.Join(logDir, "yyb-sidecar.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	cmd := exec.Command(bin, "-env-file", envPath, "-resource-root", resDir)
	cmd.Dir = a.dataRoot
	if logFile != nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
	}
	configureProc(cmd)
	if err := cmd.Start(); err != nil {
		if logFile != nil {
			logFile.Close()
		}
		return fmt.Errorf("启动扫码组件失败：%w", err)
	}
	a.trackChild(cmd, true)
	a.mu.Lock()
	a.yybCmd = cmd
	a.mu.Unlock()
	go func() {
		_ = cmd.Wait()
		a.trackChild(cmd, false)
		if logFile != nil {
			logFile.Close()
		}
	}()
	newBase := fmt.Sprintf("http://127.0.0.1:%d", port)
	ready := false
	for i := 0; i < 100; i++ {
		if a.yybHealth(newBase) {
			ready = true
			break
		}
		time.Sleep(120 * time.Millisecond)
	}
	if !ready {
		killTree(cmd)
		return errors.New("扫码组件启动超时")
	}
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 45 * time.Second}
	// 登录到本地 YYB 管理接口（Cookie 只在本进程内存中）
	loginBody, _ := json.Marshal(map[string]any{"username": env["YYB_ADMIN_USER"], "password": env["YYB_ADMIN_PASSWORD"], "next": "/"})
	req, _ := http.NewRequest("POST", newBase+"/login", bytes.NewReader(loginBody))
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		killTree(cmd)
		return fmt.Errorf("连接本地扫码组件失败：%w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"code":0`) {
		killTree(cmd)
		return fmt.Errorf("登录本地扫码组件失败（HTTP %d）", resp.StatusCode)
	}
	a.mu.Lock()
	a.yybURL = newBase
	a.yybClient = client
	a.yybToken = env["YYB_PROTOCOL_TOKEN"]
	a.yybUser = env["YYB_ADMIN_USER"]
	a.yybPass = env["YYB_ADMIN_PASSWORD"]
	a.mu.Unlock()
	return nil
}

type yybResponseError struct {
	status  int
	message string
}

func (e *yybResponseError) Error() string { return e.message }

func (a *App) yybRequest(method, path string, body any, out any) error {
	a.mu.Lock()
	base := a.yybURL
	client := a.yybClient
	a.mu.Unlock()
	if base == "" || client == nil {
		return errors.New("本地扫码组件未启动")
	}
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, base+path, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	var env struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("扫码组件返回格式异常（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || env.Code != 0 {
		msg := env.Msg
		if msg == "" {
			msg = "HTTP " + strconv.Itoa(resp.StatusCode)
		}
		return &yybResponseError{status: resp.StatusCode, message: msg}
	}
	if out != nil && len(env.Data) > 0 {
		if err := json.Unmarshal(env.Data, out); err != nil {
			return fmt.Errorf("解析扫码组件响应失败：%w", err)
		}
	}
	return nil
}

type qrSessionResp struct {
	SessionID   string `json:"session_id"`
	ImageBase64 string `json:"image_base64"`
	Status      string `json:"status"`
}

func (a *App) newQRSession(gen int) (string, error) {
	var r qrSessionResp
	if err := a.yybRequest("POST", "/qr?as_base64=true", map[string]any{"product": "appstore", "mode": "direct"}, &r); err != nil {
		return "", err
	}
	if r.SessionID == "" || r.ImageBase64 == "" {
		return "", errors.New("没有拿到二维码图片")
	}
	img := r.ImageBase64
	if !strings.HasPrefix(img, "data:") {
		img = "data:image/jpeg;base64," + img
	}
	a.setState(func(s *State) {
		if a.qrGen != gen || a.quitting {
			return
		}
		s.Stage = "qr"
		s.Error = nil
		s.Busy = false
		s.Phase = "qr"
		s.Progress = 0
		s.Substage = "等待扫码"
		s.QR = QRInfo{
			SessionID: r.SessionID, Image: img, Status: "pending",
			Message: "请用手机微信扫码并确认授权，扫码后会自动开始抓取", YYBAlive: true, Attempt: gen,
		}
	})
	a.logf("info", "已生成登录二维码，等待手机微信扫码确认")
	return r.SessionID, nil
}

func (a *App) qrGeneration() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.qrGen
}

func (a *App) isQuitting() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.quitting
}

// startQRMode 在后台运行：确保 sidecar → 刷新上传状态 → 显示二维码 → 轮询直到扫码并抓取。
func (a *App) startQRMode() {
	if a.isQuitting() {
		return
	}
	a.mu.Lock()
	a.qrGen++
	gen := a.qrGen
	a.mu.Unlock()
	a.refreshLocalUploadInfo()
	if err := a.ensureYYBSidecar(); err != nil {
		a.qrFail(err)
		return
	}
	// 读取上传令牌是否已保存在系统凭据库（不阻塞二维码太久）
	uctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	if configured, err := a.fetchUploadStatus(uctx); err == nil {
		a.setState(func(s *State) { s.Upload.Configured = configured })
	}
	cancel()

	sid, err := a.newQRSession(gen)
	if err != nil {
		a.qrFail(err)
		return
	}
	a.pollQR(gen, sid, 1500*time.Millisecond)
}

// YYB 可以用本地 HTTP 422 包装上游授权回调的 403。拒绝后该会话已不可继续。
func (a *App) failQRSession(gen int, message, hint string) {
	a.mu.Lock()
	if a.qrGen != gen || a.quitting {
		a.mu.Unlock()
		return
	}
	a.state.QR = QRInfo{Status: "error", Message: message, Attempt: gen}
	a.state.Stage = "error"
	a.state.Phase = "idle"
	a.state.Substage = ""
	a.state.Error = &ErrorInfo{Message: message, Hint: hint, Retry: "qr-restart"}
	a.state.Rev++
	a.mu.Unlock()
	a.logf("err", "%s", message)
}

func (a *App) pollQR(gen int, sid string, interval time.Duration) {
	failures := 0
	for !a.isQuitting() {
		select {
		case <-a.quitCh:
			return
		case <-time.After(interval):
		}
		if a.qrGeneration() != gen {
			return
		}
		var p struct {
			Status string `json:"status"`
		}
		if err := a.yybRequest("GET", "/qr/"+url.PathEscape(sid)+"/poll", nil, &p); err != nil {
			failures++
			var response *yybResponseError
			terminal := errors.As(err, &response) && response.status >= 400 && response.status < 500 && response.status != 408 && response.status != 429
			if terminal || failures >= 3 {
				a.failQRSession(gen, "扫码会话无法继续", "请点击「重新扫码」获取新的二维码。")
				return
			}
			continue
		}
		if a.qrGeneration() != gen || a.isQuitting() {
			return
		}
		failures = 0
		switch p.Status {
		case "pending":
			// 等待扫码
		case "scanned":
			a.setState(func(s *State) {
				if s.QR.Status != "scanned" {
					s.QR.Status = "scanned"
					s.QR.Message = "已扫码，请在手机上确认授权"
					s.Substage = "已扫码，请在手机上确认授权"
				}
			})
		case "authorized", "confirmed":
			var acct struct {
				ID          int    `json:"id"`
				Openid      string `json:"openid"`
				Nickname    string `json:"nickname"`
				Alias       string `json:"alias"`
				ScanProduct string `json:"scan_product"`
				Status      string `json:"status"`
			}
			if err := a.yybRequest("POST", "/qr/"+url.PathEscape(sid)+"/confirm", map[string]any{}, &acct); err != nil {
				// 确认是一次性操作。即使响应超时，也不能自动重复提交。
				if strings.Contains(err.Error(), "设备标识无效或未登记") {
					a.failQRSession(gen, "应用宝拒绝了设备授权（HTTP 403）", "设备标识无效或未登记，本次账号未保存。请在官方客户端检查设备授权状态，确认后再重新扫码。")
				} else {
					a.failQRSession(gen, "未能确认应用宝授权："+shortError(err), "本次扫码已停止，请检查授权状态后重新扫码。")
				}
				return
			}
			if a.qrGeneration() != gen || a.isQuitting() {
				return
			}
			name := acct.Nickname
			if name == "" {
				name = acct.Alias
			}
			a.setState(func(s *State) {
				s.QR.Status = "confirmed"
				s.QR.YYBAccount = strconv.Itoa(acct.ID)
				s.QR.Message = "已确认授权，正在自动发现绑定角色并抓取…"
				s.QR.YYBAlive = true
				if name != "" {
					s.QR.PlayerName = name
				}
			})
			a.logf("info", "YYB 扫码授权成功（账号 %d，%s），开始自动发现绑定角色并抓取", acct.ID, name)
			a.startQRCapture(gen, acct.ID, acct.Openid, name)
			return
		case "expired", "unknown", "cancelled":
			a.logf("info", "二维码已过期，自动刷新")
			nsid, err := a.newQRSession(gen)
			if err != nil {
				a.failQRSession(gen, "刷新二维码失败", "请检查本地扫码服务后重新扫码。")
				return
			}
			sid = nsid
		default:
			a.failQRSession(gen, "扫码会话状态异常", "请重新扫码。")
			return
		}
	}
}

func (a *App) qrFail(err error) {
	msg := "扫码服务没有启动成功：" + shortError(err)
	a.logf("err", "%s", msg)
	a.fail("qr-restart", msg, "请确认程序目录可写后点「重新扫码」；若仍失败，请查看运行日志。")
}

func (a *App) startQRCapture(gen int, accountID int, openid, nickname string) {
	ctx, j, err := a.beginJob("qr-capture")
	if err != nil {
		a.logf("warn", "抓取没有启动：%s", shortError(err))
		return
	}
	defer a.endJob(j)
	a.setState(func(s *State) {
		s.Stage = "capturing"
		s.Busy = true
		s.Phase = "capturing"
		s.Progress = 3
		s.Substage = "正在通过 YYB 自动发现绑定角色"
		s.Error = nil
		s.Output = nil
		s.Run = RunInfo{StartedAt: time.Now().UnixMilli(), PlayerName: nickname}
		s.QR.Status = "capturing"
		s.QR.Message = "正在自动抓取游戏记录…"
		s.Upload.Message = ""
	})
	_ = gen
	args := []string{"--yyb-url", a.yybURL, "--ref", strconv.Itoa(accountID), "--openid", openid, "--state-dir", a.stateDir}
	env := []string{"YYB_PROTOCOL_TOKEN=" + a.yybToken}
	err = a.runNodeWithInputEnv(ctx, "qr-capture.mjs", args, "", env, a.applyFetchEvent)
	if ctx.Err() != nil {
		a.fail("qr-restart", "已取消抓取", "可以点「重新扫码」再试。")
		return
	}
	if err != nil {
		a.fail("qr-restart", "自动抓取没有完成："+shortError(err), "请点「重新扫码」再试；如果反复失败，请展开运行日志查看详情。")
		return
	}
	a.refreshLocalUploadInfo()
	a.finishCapture(ctx)
}

func (a *App) restartQR() error {
	a.mu.Lock()
	if a.quitting {
		a.mu.Unlock()
		return errors.New("程序正在退出")
	}
	a.qrGen++ // 立即作废正在返回的旧轮询。
	a.mu.Unlock()
	a.setState(func(s *State) {
		s.Stage = "qr"
		s.Phase = "qr"
		s.Busy = false
		s.Progress = 0
		s.Error = nil
		s.Output = nil
		s.Substage = "正在刷新二维码"
		s.QR = QRInfo{Status: "starting", Message: "正在生成二维码…", YYBAlive: true}
		s.Upload.Message = ""
	})
	go func() {
		time.Sleep(100 * time.Millisecond)
		a.startQRMode()
	}()
	return nil
}
