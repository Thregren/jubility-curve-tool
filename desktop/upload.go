package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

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
