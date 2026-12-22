package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

func (a *App) nodeCommandEnv(ctx context.Context, script string, args []string, extraEnv []string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, a.nodePath, append([]string{script}, args...)...)
	cmd.Dir = a.appDir
	env := childEnv()
	env = append(env,
		"YYJ_PROGRESS=1",
		"YYJ_PARENT_WATCH=1",
		"YYJ_CERT_DIR="+filepath.Join(a.dataRoot, "certs"),
		"YYJ_STATE_DIR="+a.stateDir,
	)
	env = append(env, extraEnv...)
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
// 普通抓取不传 input，stdin 写端保持打开到进程结束（Node 用它感知宿主是否还活着）。
func (a *App) runNodeWithInput(ctx context.Context, script string, args []string, input string, onEvent func(map[string]any)) error {
	return a.runNodeWithInputEnv(ctx, script, args, input, nil, onEvent)
}

func (a *App) runNodeWithInputEnv(ctx context.Context, script string, args []string, input string, extraEnv []string, onEvent func(map[string]any)) error {
	cmd := a.nodeCommandEnv(ctx, script, args, extraEnv)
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
	a.trackChild(cmd, true)
	defer a.trackChild(cmd, false)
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
		// 先读完管道，避免 Wait 关闭 stdout 时丢失最后的 done 事件。
		wg.Wait()
		err := cmd.Wait()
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
		a.logf("warn", "进度事件不完整，已忽略")
		return
	}
	level := "info"
	if strings.Contains(line, "!!") || strings.Contains(line, "警告") {
		level = "warn"
	}
	a.logf(level, "%s", line)
}
