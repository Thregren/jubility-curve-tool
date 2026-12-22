package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"time"
)

func validRoleid(s string) bool {
	if len(s) < 1 || len(s) > 20 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func (a *App) profilesRoot() string {
	return filepath.Join(a.stateDir, "profiles", "wahlap")
}

func (a *App) bundlePathFor(roleid string) string {
	if !validRoleid(roleid) {
		return ""
	}
	return filepath.Join(a.profilesRoot(), roleid, "yyj-jubeat-"+roleid+".json")
}

func (a *App) activeRoleid() string {
	root := a.profilesRoot()
	try := func(roleid string) string {
		if validRoleid(roleid) && fileExists(a.bundlePathFor(roleid)) {
			return roleid
		}
		return ""
	}
	if b, err := os.ReadFile(filepath.Join(root, "active.json")); err == nil {
		var j struct {
			Source string `json:"source"`
			Roleid string `json:"roleid"`
		}
		if json.Unmarshal(b, &j) == nil && j.Source == "wahlap" {
			if r := try(j.Roleid); r != "" {
				return r
			}
		}
	}
	// active.json 缺失/失效时，只有一个角色就自动用它
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	found := ""
	for _, e := range entries {
		if !e.IsDir() || !validRoleid(e.Name()) {
			continue
		}
		if try(e.Name()) == "" {
			continue
		}
		if found != "" {
			return "" // 多个角色又没 active：不猜，交给界面选择
		}
		found = e.Name()
	}
	return found
}

func (a *App) activeBundlePath() string {
	r := a.activeRoleid()
	if r == "" {
		return ""
	}
	p := a.bundlePathFor(r)
	if fileExists(p) {
		return p
	}
	return ""
}

func (a *App) profileChoices() []ProfileChoice {
	entries, err := os.ReadDir(a.profilesRoot())
	if err != nil {
		return nil
	}
	out := make([]ProfileChoice, 0, len(entries))
	for _, e := range entries {
		roleid := e.Name()
		if !e.IsDir() || !validRoleid(roleid) || !fileExists(a.bundlePathFor(roleid)) {
			continue
		}
		item := ProfileChoice{Roleid: roleid}
		if b, err := os.ReadFile(filepath.Join(a.profilesRoot(), roleid, "state.json")); err == nil {
			var st map[string]any
			if json.Unmarshal(b, &st) == nil {
				item.Name = str(st["playerName"])
				item.Records = integer(st["records"])
				item.EPlays = integer(st["ePlays"])
				item.ZeroPlays = integer(st["zeroPlays"])
				item.UpdatedAt = str(st["updatedAt"])
				if item.UpdatedAt == "" {
					item.UpdatedAt = str(st["fetchedAt"])
				}
			}
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out
}

func (a *App) selectProfile(roleid string) error {
	if !validRoleid(roleid) || !fileExists(a.bundlePathFor(roleid)) {
		return errors.New("找不到这个玩家的数据包")
	}
	if err := os.MkdirAll(a.profilesRoot(), 0o755); err != nil {
		return err
	}
	payload := map[string]any{"source": "wahlap", "roleid": roleid, "updatedAt": time.Now().UTC().Format(time.RFC3339)}
	b, _ := json.MarshalIndent(payload, "", " ")
	tmp := filepath.Join(a.profilesRoot(), ".active."+strconv.Itoa(os.Getpid())+".tmp")
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(a.profilesRoot(), "active.json"))
}

// refreshLocalUploadInfo 只读检查本地是否已有可上传的数据包（不抓取、不联网），并扫描本机所有角色。
func (a *App) refreshLocalUploadInfo() {
	choices := a.profileChoices()
	active := a.activeRoleid()
	bundle := a.activeBundlePath()
	activeName := ""
	for _, c := range choices {
		if c.Roleid == active {
			activeName = c.Name
			break
		}
	}
	hasData := bundle != ""
	hasPlayer := bundle != ""
	hasAvatar := bundle != ""
	if !hasData {
		// 兼容旧版未分角色的 data/records.json（只读上传/展示仍可用）
		stateDir := a.stateDir
		hasData = stateDir != "" && fileExists(filepath.Join(stateDir, "records.json"))
		hasPlayer = stateDir != "" && fileExists(filepath.Join(stateDir, "player.json"))
		if stateDir != "" {
			for _, name := range []string{"avatar.png", "avatar.jpg", "avatar.jpeg", "avatar.webp", "avatar.gif"} {
				if fileExists(filepath.Join(stateDir, name)) {
					hasAvatar = true
					break
				}
			}
		}
	}
	a.setState(func(s *State) {
		s.Upload.HasData = hasData
		s.Upload.HasPlayer = hasPlayer
		s.Upload.HasAvatar = hasAvatar
		s.Upload.Profiles = choices
		s.Upload.ActiveRoleid = active
		s.Upload.ActiveName = activeName
	})
}
