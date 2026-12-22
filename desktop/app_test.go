package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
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

func TestProfileIsolationHelpers(t *testing.T) {
	root := t.TempDir()
	app := &App{stateDir: root}
	for _, id := range []string{"1001", "2002"} {
		dir := filepath.Join(root, "profiles", "wahlap", id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "yyj-jubeat-"+id+".json"), []byte(`{"format":"yyj-jubeat-bundle"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		name := "Alice"
		if id == "2002" {
			name = "Bob"
		}
		st := `{"playerName":"` + name + `","records":` + id + `,"updatedAt":"2026-12-22T00:00:00Z"}`
		if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(st), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// 没有 active.json 且有多个角色：不猜
	if got := app.activeRoleid(); got != "" {
		t.Fatalf("multiple profiles without active pointer should not guess, got %q", got)
	}
	if err := app.selectProfile("2002"); err != nil {
		t.Fatal(err)
	}
	if got := app.activeRoleid(); got != "2002" {
		t.Fatalf("activeRoleid=%q want 2002", got)
	}
	if got := app.activeBundlePath(); !strings.HasSuffix(got, filepath.Join("2002", "yyj-jubeat-2002.json")) {
		t.Fatalf("activeBundlePath=%q", got)
	}
	choices := app.profileChoices()
	if len(choices) != 2 || choices[0].Records+choices[1].Records != 3003 {
		t.Fatalf("choices=%+v", choices)
	}
	if err := app.selectProfile("../1001"); err == nil {
		t.Fatal("invalid roleid should be rejected")
	}
	if err := app.selectProfile("9999"); err == nil {
		t.Fatal("missing bundle should be rejected")
	}
}

func TestWindowCloseQuitTimerCanBeCancelledByHeartbeat(t *testing.T) {
	app := &App{quitCh: make(chan struct{})}
	app.requestQuitSoon(80*time.Millisecond, "测试关窗")
	time.Sleep(20 * time.Millisecond)
	app.touch() // 模拟刷新页面后的新心跳：应取消退出计时
	select {
	case <-app.quitCh:
		t.Fatal("touch() did not cancel pending quit")
	case <-time.After(150 * time.Millisecond):
	}
	app.requestQuitSoon(30*time.Millisecond, "测试关窗")
	select {
	case <-app.quitCh:
	case <-time.After(time.Second):
		t.Fatal("quit was not signaled after window close")
	}
	// 再次触发不会重复关闭 channel/阻塞
	app.requestQuitSoon(10*time.Millisecond, "重复")
	app.signalQuit()
}

func TestByeEndpointAuthAndJobDone(t *testing.T) {
	app := &App{session: "sess-test", quitCh: make(chan struct{})}
	req := httptest.NewRequest(http.MethodPost, "/api/bye", nil)
	rec := httptest.NewRecorder()
	app.handleBye(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("unauthorized bye status=%d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/bye", nil)
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: "sess-test"})
	rec = httptest.NewRecorder()
	app.handleBye(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("authorized bye status=%d", rec.Code)
	}
	app.touch() // 取消 3 秒退出计时，避免影响测试进程
	// endJob 必须关闭 done，shutdown 才能等到子进程清理完成
	ctx, j, err := app.beginJob("x")
	if err != nil || ctx == nil {
		t.Fatalf("beginJob: %v", err)
	}
	app.endJob(j)
	select {
	case <-j.done:
	case <-time.After(time.Second):
		t.Fatal("endJob did not close job.done")
	}
}

func TestQRAssetSelectionAndEnvFile(t *testing.T) {
	old := appMode
	defer func() { appMode = old }()
	appMode = "standard"
	if uiAsset("app.js") != "web/app.js" {
		t.Fatalf("standard uiAsset=%q", uiAsset("app.js"))
	}
	appMode = "qr"
	for _, name := range []string{"app.js", "style.css"} {
		if uiAsset(name) != "web/"+name {
			t.Fatalf("missing shared asset %s", name)
		}
	}
	if uiAsset("index.html") != "web-qr/index.html" {
		t.Fatalf("qr uiAsset=%q", uiAsset("index.html"))
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "x.env")
	if err := os.WriteFile(p, []byte("# c\nA=1\nB = hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m := readEnvFile(p)
	if m["A"] != "1" || m["B"] != "hello" {
		t.Fatalf("env=%v", m)
	}
	port, err := freeTCPPort()
	if err != nil || port <= 0 || port > 65535 {
		t.Fatalf("port=%d err=%v", port, err)
	}
}
