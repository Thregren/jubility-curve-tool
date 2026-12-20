package main

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRetryRejectedWhileJobRunning(t *testing.T) {
	app := &App{}
	_, cancel := context.WithCancel(context.Background())
	defer cancel()
	j := &job{name: "capture", cancel: cancel}
	app.job = j
	app.state.Busy = true
	app.state.Stage = "capture"

	if err := app.handleAction("retry"); err == nil {
		t.Fatal("retry while busy should be rejected")
	}
	app.retry() // 直接调用也不能起第二个任务或把正在跑的状态改成 error

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.job != j || !app.state.Busy || app.state.Stage != "capture" || app.state.Error != nil {
		t.Fatalf("busy job state was modified: job=%v busy=%v stage=%q err=%v", app.job, app.state.Busy, app.state.Stage, app.state.Error)
	}
}

func TestUploadTokenJobPassesTokenOnlyViaStdin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake node script uses /bin/sh")
	}
	out := t.TempDir()
	appDir := t.TempDir()
	fakeNode := filepath.Join(t.TempDir(), "fake-node")
	script := `#!/bin/sh
case "$*" in
  *--save-token*)
    printf '%s\n' "$@" > "$YYJ_TEST_OUT/args.txt"
    cat > "$YYJ_TEST_OUT/stdin.txt"
    printf '%s\n' '@@YYJ@@{"type":"upload","event":"done","summary":"测试保存"}'
    ;;
  *--status-json*)
    printf '%s\n' '@@YYJ@@{"type":"upload-status","status":{"configured":true}}'
    ;;
esac
exit 0
`
	if err := os.WriteFile(fakeNode, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("YYJ_TEST_OUT", out)
	app := &App{
		dataRoot: t.TempDir(), appDir: appDir, stateDir: t.TempDir(),
		nodePath: fakeNode, quitCh: make(chan struct{}),
	}
	app.uploadTokenJob(true, "tok-go-only-stdin")

	args, err := os.ReadFile(filepath.Join(out, "args.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--save-token") || !strings.Contains(string(args), "upload.mjs") {
		t.Fatalf("unexpected args: %q", args)
	}
	if strings.Contains(string(args), "tok-go-only-stdin") {
		t.Fatalf("token leaked into argv: %q", args)
	}
	stdin, err := os.ReadFile(filepath.Join(out, "stdin.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(stdin) != "tok-go-only-stdin\n" {
		t.Fatalf("stdin = %q", stdin)
	}
	app.mu.Lock()
	st := app.state.Upload
	app.mu.Unlock()
	if !st.Configured || st.Phase != "idle" || !strings.Contains(st.Message, "已保存") {
		t.Fatalf("unexpected upload state: %+v", st)
	}
}

func TestApplyUploadEventUpdatesUploadState(t *testing.T) {
	app := &App{}
	app.applyUploadEvent(map[string]any{
		"type": "upload", "event": "start", "files": []any{"records.json", "player.json", "avatar.png"},
	})
	app.mu.Lock()
	if app.state.Upload.Phase != "uploading" || !strings.Contains(app.state.Upload.Message, "avatar.png") {
		t.Fatalf("after start: %+v", app.state.Upload)
	}
	app.mu.Unlock()

	app.applyUploadEvent(map[string]any{
		"type": "upload", "event": "error", "status": 401, "message": "上传令牌无效或已失效（401）",
	})
	app.mu.Lock()
	if app.state.Upload.Phase != "error" || !strings.Contains(app.state.Upload.Message, "401") || app.uploadFatal == "" || !app.state.Upload.TokenInvalid {
		t.Fatalf("after error: %+v fatal=%q", app.state.Upload, app.uploadFatal)
	}
	app.mu.Unlock()

	app.applyUploadEvent(map[string]any{
		"type": "upload", "event": "done", "summary": "records.json：新增 3 条，重复 1 条",
	})
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.state.Upload.Phase != "done" || !strings.Contains(app.state.Upload.Message, "新增 3 条") || app.state.Upload.TokenInvalid {
		t.Fatalf("after done: %+v", app.state.Upload)
	}
	if app.state.Stage == "error" {
		t.Fatal("upload events must not put the whole app into the error stage")
	}
}

func TestRefreshLocalUploadInfoDetectsExistingSnapshot(t *testing.T) {
	dir := t.TempDir()
	app := &App{stateDir: dir}
	app.refreshLocalUploadInfo()
	app.mu.Lock()
	if app.state.Upload.HasData || app.state.Upload.HasPlayer || app.state.Upload.HasAvatar {
		t.Fatalf("empty state dir should have no upload data: %+v", app.state.Upload)
	}
	app.mu.Unlock()

	if err := os.WriteFile(filepath.Join(dir, "records.json"), []byte("[]"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "avatar.jpg"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	app.refreshLocalUploadInfo()
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.state.Upload.HasData || app.state.Upload.HasPlayer || !app.state.Upload.HasAvatar {
		t.Fatalf("existing snapshot not detected: %+v", app.state.Upload)
	}
}
