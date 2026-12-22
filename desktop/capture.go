package main

import (
	"fmt"
	"strings"
	"time"
)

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

	a.finishCapture(ctx)
}

func (a *App) applyFetchEvent(ev map[string]any) {
	t := str(ev["type"])
	switch t {
	case "qr-bind":
		roleid := str(ev["roleid"])
		name := str(ev["name"])
		a.setState(func(s *State) {
			s.QR.Roleid = roleid
			s.QR.PlayerName = name
			s.QR.Message = "已发现绑定角色，正在换取访问令牌"
			s.Run.PlayerName = name
		})
		a.logf("info", "首次绑定：自动发现 roleid %s（%s）", roleid, name)
	case "qr-token":
		a.logf("info", "新 access_token 已验证并保存（tokenId %s，玩家 %s）", str(ev["tokenId"]), str(ev["player"]))
		a.setSubstage("访问令牌已验证，开始抓取游戏记录")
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
			a.setProgress(88)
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
		a.setProgress(32 + 55*done/total)
		a.setSubstage(fmt.Sprintf("补全详情 %d/%d", done, total))
	case "repair":
		remaining := integer(ev["remaining"])
		round := integer(ev["round"])
		a.setState(func(s *State) { s.Run.Repair = remaining })
		a.setProgress(88)
		a.setSubstage(fmt.Sprintf("第 %d 轮补抓，还剩 %d 条", round, remaining))
		a.logf("warn", "有 %d 条详情没拿到，正在第 %d 轮补抓", remaining, round)
	case "save":
		a.setProgress(93)
		a.setSubstage("正在写入游玩快照")
	case "done":
		stats := DataInfo{
			Records: integer(ev["records"]), TotalRecords: integer(ev["totalRecords"]), EPlays: integer(ev["ePlays"]), ZeroPlays: integer(ev["zeroPlays"]),
			First: str(ev["first"]), Last: str(ev["last"]), Charts: integer(ev["charts"]), Days: integer(ev["days"]), DetailFailed: integer(ev["detailFailed"]), PlayerName: str(ev["playerName"]),
		}
		a.setState(func(s *State) {
			s.Run.BundleRole = str(ev["roleid"])
			s.Run.Records = stats.Records
			s.Run.TokenRecoveries = integer(ev["tokenRecoveries"])
			s.Run.ETA = 0
			s.Env.Data = &stats
		})
		a.setProgress(95)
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
