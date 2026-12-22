package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// 抓取脚本已落盘。这里只归档当前玩家的数据包。
func (a *App) finishCapture(ctx context.Context) {
	if ctx.Err() != nil {
		a.fail("capture", "已取消抓取", "可以重新抓取。")
		return
	}
	state := a.snapshot()
	started := time.Now()
	if stamp := state.Run.StartedAt; stamp > 0 {
		started = time.UnixMilli(stamp)
	}
	a.setPhase("archiving", "正在归档玩家数据包")
	a.setProgress(97)
	out, err := a.archiveOutput(started, state.Run.BundleRole, state.Env.Data)
	if err != nil {
		a.fail("capture", "归档失败："+shortError(err), "本地数据仍保留，请检查输出目录权限或使用 --output-dir 指定目录。")
		return
	}
	a.setState(func(s *State) {
		s.Output = out
		s.Progress = 100
		s.Phase = "idle"
		s.Substage = "完成"
		s.Stage = "done"
	})
	a.logf("info", "数据包已保存到 %s", out.Dir)
}

func (a *App) archiveOutput(started time.Time, roleid string, stats *DataInfo) (*OutputInfo, error) {
	bundle := a.bundlePathFor(roleid)
	if bundle == "" || !fileExists(bundle) {
		return nil, errors.New("没有找到当前玩家的数据包")
	}
	dir, err := reserveArchiveDir(a.outputRoot, started, buildVersion)
	if err != nil {
		return nil, err
	}
	rollback := func(err error) (*OutputInfo, error) {
		_ = os.RemoveAll(dir)
		return nil, err
	}
	if err := copyFile(bundle, filepath.Join(dir, filepath.Base(bundle))); err != nil {
		return rollback(err)
	}
	logs := a.snapshot().Logs
	if err := os.WriteFile(filepath.Join(dir, "运行日志.txt"), []byte(formatLogs(logs)), 0o644); err != nil {
		return rollback(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "说明.txt"), []byte(readmeText(stats, started)), 0o644); err != nil {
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

func collectOutputFiles(dir string) []OutputFile {
	var files []OutputFile
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if !e.Type().IsRegular() {
			continue
		}
		label, kind := "", "txt"
		switch name := e.Name(); {
		case strings.HasPrefix(name, "yyj-jubeat-") && strings.HasSuffix(name, ".json"):
			label, kind = "玩家数据包", "json"
		case name == "运行日志.txt":
			label = "运行日志"
		case name == "说明.txt":
			label = "归档说明"
		default:
			continue
		}
		if info, err := e.Info(); err == nil {
			files = append(files, OutputFile{Name: e.Name(), Label: label, Kind: kind, Size: info.Size()})
		}
	}
	return files
}

func formatLogs(logs []LogLine) string {
	var b strings.Builder
	for _, l := range logs {
		fmt.Fprintf(&b, "%s [%s] %s\n", l.At, l.Level, l.Text)
	}
	return b.String()
}

func readmeText(stats *DataInfo, started time.Time) string {
	var b strings.Builder
	b.WriteString("\uFEFF")
	b.WriteString("音游街 · 数据归档\n")
	b.WriteString("========================================\n\n")
	b.WriteString("工具版本：v" + buildVersion + "\n")
	b.WriteString("生成时间：" + started.Format("2006-01-02 15:04:05") + "\n")
	if stats != nil && stats.PlayerName != "" {
		b.WriteString("玩家：" + stats.PlayerName + "\n")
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
yyj-jubeat-<roleid>.json  玩家资料、游玩记录和可选头像。请妥善保管，勿公开分享。
运行日志.txt              本次抓取的运行信息。
只有主动选择上传时才会将所选角色的数据发送到谱面查看器。
`)
	if appMode != "qr" {
		b.WriteString("标准版可在完成页撤销根证书信任。\n")
	}
	return b.String()
}
