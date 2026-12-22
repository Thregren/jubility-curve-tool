package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReserveArchiveDir(t *testing.T) {
	root := t.TempDir()
	stamp := time.Date(2026, 12, 8, 11, 22, 33, 0, time.UTC)
	for _, want := range []string{"2026-12-08_11-22-33-v1.0.1", "2026-12-08_11-22-33-v1.0.1-2"} {
		dir, err := reserveArchiveDir(root, stamp, "1.0.1")
		if err != nil || dir != filepath.Join(root, want) {
			t.Fatalf("reserveArchiveDir = %q, %v; want %q", dir, err, want)
		}
	}
	if _, err := reserveArchiveDir(filepath.Join(root, "missing"), stamp, "1.0.1"); err == nil {
		t.Fatal("missing archive root should return an error")
	}
}

func TestArchiveBundle(t *testing.T) {
	root := t.TempDir()
	app := &App{stateDir: root, outputRoot: root}
	if _, err := app.archiveOutput(time.Now(), "123", nil); err == nil {
		t.Fatal("missing bundle accepted")
	}
	file := app.bundlePathFor("123")
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	other := app.bundlePathFor("456")
	if err := os.MkdirAll(filepath.Dir(other), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := app.selectProfile("456"); err != nil {
		t.Fatal(err)
	}
	app.applyFetchEvent(map[string]any{"type": "done", "roleid": "123", "records": 1})
	out, err := app.archiveOutput(time.Now(), app.snapshot().Run.BundleRole, nil)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(out.Dir)
	if err != nil || len(entries) != 3 || len(out.Files) != 3 {
		t.Fatalf("unexpected archive: %v %v", entries, err)
	}
	for _, name := range []string{"yyj-jubeat-123.json", "运行日志.txt", "说明.txt"} {
		if !fileExists(filepath.Join(out.Dir, name)) {
			t.Fatal(name)
		}
	}
}

func TestArchiveReadmeIncludesVersion(t *testing.T) {
	if text := readmeText(nil, time.Time{}); !strings.Contains(text, "工具版本：v"+buildVersion) {
		t.Fatal("version missing from archive readme")
	}
}

func TestTruncatedEventDoesNotLogRecords(t *testing.T) {
	a := &App{}
	a.handleNodeLine(`@@YYJ@@{"type":"done","merged":{"records":[{"id":"private"`, a.applyFetchEvent)
	if strings.Contains(formatLogs(a.snapshot().Logs), "private") {
		t.Fatal("raw records in logs")
	}
}
