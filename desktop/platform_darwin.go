//go:build darwin

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func configureProc(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pgid, err := syscall.Getpgid(pid); err == nil {
		_ = syscall.Kill(-pgid, syscall.SIGTERM)
		time.Sleep(250 * time.Millisecond)
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		return
	}
	_ = cmd.Process.Kill()
}

func openURL(raw string) bool {
	return exec.Command("/usr/bin/open", raw).Run() == nil
}

func openPath(p string) bool {
	if _, err := os.Stat(p); err != nil {
		return false
	}
	return exec.Command("/usr/bin/open", p).Run() == nil
}

func openAppWindow(raw, profile string) bool {
	_ = os.MkdirAll(profile, 0o755)
	candidates := []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		filepath.Join(homeDir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
	}
	for _, exe := range candidates {
		if _, err := os.Stat(exe); err != nil {
			continue
		}
		cmd := exec.Command(exe,
			"--app="+raw,
			"--user-data-dir="+profile,
			"--no-first-run",
			"--no-default-browser-check",
			"--window-size=1240,920",
			"--disable-features=Translate,MediaRouter",
		)
		cmd.Stdout = nil
		cmd.Stderr = nil
		if err := cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
			return true
		}
	}
	return false
}

// 启动阶段的致命错误：用系统弹窗提示，双击 .app 时也看得见。
func messageBox(title, text string) {
	script := `display dialog ` + appleQuote(text) + ` with title ` + appleQuote(title) + ` buttons {"好"} default button 1 with icon stop`
	_ = exec.Command("/usr/bin/osascript", "-e", script).Run()
}

func appleQuote(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}
