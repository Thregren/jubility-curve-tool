package main

import (
	"context"
	"errors"
)

func (a *App) beginJob(name string) (context.Context, *job, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.job != nil {
		return nil, nil, errors.New("已有任务在运行，请稍候")
	}
	ctx, cancel := context.WithCancel(context.Background())
	j := &job{name: name, cancel: cancel, done: make(chan struct{})}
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
	if j != nil && j.done != nil {
		select {
		case <-j.done:
		default:
			close(j.done)
		}
	}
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
