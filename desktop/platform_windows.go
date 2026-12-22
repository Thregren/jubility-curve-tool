//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"unsafe"
)

const createNoWindow = 0x08000000

func configureProc(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

func killTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	kill := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid))
	configureProc(kill)
	_ = kill.Run()
	_ = cmd.Process.Kill()
}

func openURL(raw string) bool {
	if err := exec.Command("rundll32", "url.dll,FileProtocolHandler", raw).Start(); err == nil {
		return true
	}
	return exec.Command("cmd", "/c", "start", "", raw).Run() == nil
}

func openPath(p string) bool {
	if _, err := os.Stat(p); err != nil {
		return false
	}
	if err := exec.Command("explorer.exe", p).Start(); err == nil {
		return true
	}
	return exec.Command("cmd", "/c", "start", "", p).Run() == nil
}

func openAppWindow(raw, profile string) (*exec.Cmd, bool) {
	_ = os.MkdirAll(profile, 0o755)
	var candidates []string
	if v := os.Getenv("ProgramFiles(x86)"); v != "" {
		candidates = append(candidates,
			filepath.Join(v, `Microsoft\Edge\Application\msedge.exe`),
			filepath.Join(v, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(v, `BraveSoftware\Brave-Browser\Application\brave.exe`),
		)
	}
	if v := os.Getenv("ProgramFiles"); v != "" {
		candidates = append(candidates,
			filepath.Join(v, `Microsoft\Edge\Application\msedge.exe`),
			filepath.Join(v, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(v, `BraveSoftware\Brave-Browser\Application\brave.exe`),
		)
	}
	if v := os.Getenv("LOCALAPPDATA"); v != "" {
		candidates = append(candidates,
			filepath.Join(v, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(v, `Microsoft\Edge\Application\msedge.exe`),
		)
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
			"--disable-background-mode",
			"--disable-sync",
			"--window-size=1000,560",
			"--disable-features=Translate,MediaRouter",
		)
		configureProc(cmd)
		if err := cmd.Start(); err == nil {
			return cmd, true
		}
	}
	return nil, false
}

var (
	user32      = syscall.NewLazyDLL("user32.dll")
	messageBoxW = user32.NewProc("MessageBoxW")
)

func messageBox(title, text string) {
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	// MB_OK | MB_ICONERROR | MB_SETFOREGROUND
	_, _, _ = messageBoxW.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), uintptr(0x00010010))
}
