package main

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"path/filepath"
	"strings"
)

const sessionCookie = "yyj_session"

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", a.handleIndex)
	mux.HandleFunc("/app.js", a.handleStatic("app.js", "text/javascript; charset=utf-8"))
	mux.HandleFunc("/style.css", a.handleStatic("style.css", "text/css; charset=utf-8"))
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/api/state", a.handleState)
	mux.HandleFunc("/api/action", a.handleActionHTTP)
	mux.Handle("/asset/", a.auth(http.StripPrefix("/asset/", http.FileServer(http.Dir(filepath.Join(a.appDir, "out"))))))
	return a.recoverer(mux)
}

func (a *App) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if err := recover(); err != nil {
				a.logf("err", "界面请求出错：%v", err)
				http.Error(w, "internal error", http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (a *App) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			http.Error(w, "链接已失效，请重新打开程序", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *App) authorized(r *http.Request) bool {
	if c, err := r.Cookie(sessionCookie); err == nil && c.Value == a.session {
		return true
	}
	return r.URL.Query().Get("t") == a.session
}

func (a *App) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	if !a.authorized(r) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><title>音游街抓取</title>
<body style="font:15px/1.7 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:48px;color:#17233d;background:#f7f4ed">
<h2>链接已经失效</h2><p>请关掉这个页面，重新双击「音游街抓取」启动程序。</p></body>`))
		return
	}
	a.touch()
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    a.session,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   86400,
	})
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	body, err := fs.ReadFile(webFS, "web/index.html")
	if err != nil {
		http.Error(w, "界面文件缺失", http.StatusInternalServerError)
		return
	}
	_, _ = w.Write(body)
}

func (a *App) handleStatic(name, ctype string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		body, err := fs.ReadFile(webFS, "web/"+name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(body)
	}
}

func (a *App) handleState(w http.ResponseWriter, r *http.Request) {
	if !a.authorized(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	a.touch()
	writeJSON(w, a.snapshot())
}

func (a *App) handleActionHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !a.authorized(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	var req struct {
		Action string `json:"action"`
		Token  string `json:"token"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求格式不对")
		return
	}
	if req.Action == "save-upload-token" {
		// 令牌只经本地回环请求体进来，立刻交给系统凭据库；不写日志、不进 State
		if err := a.ensureIdle(); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if strings.TrimSpace(req.Token) == "" {
			writeError(w, http.StatusBadRequest, "请先粘贴上传令牌")
			return
		}
		go a.uploadTokenJob(true, req.Token)
		a.touch()
		writeJSON(w, map[string]any{"ok": true, "state": a.snapshot()})
		return
	}
	if err := a.handleAction(req.Action); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	a.touch()
	writeJSON(w, map[string]any{"ok": true, "state": a.snapshot()})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	enc := json.NewEncoder(w)
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": msg})
}
