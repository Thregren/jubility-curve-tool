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

func TestCollectOutputFilesCountsCSVOnly(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "pivot"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"report.html", "plays.csv"} {   // SUMMARY.md 已不再生成（v1.2：只出 8 个 CSV）
		p := filepath.Join(dir, name)
		if name != "report.html" {
			p = filepath.Join(dir, "pivot", name)
		}
		if err := os.WriteFile(p, []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	files := collectOutputFiles(dir)
	if len(files) != 2 || files[0].Kind != "html" || files[1].Kind != "csv" || files[1].Count != 1 {
		t.Fatalf("unexpected output files: %+v", files)
	}
}

func TestArchiveReadmeIncludesVersion(t *testing.T) {
	dir := t.TempDir()
	app := &App{dataRoot: dir, stateDir: dir}
	if text := readmeText(app, nil, time.Time{}); !strings.Contains(text, "工具版本：v"+buildVersion) {
		t.Fatal("version missing from archive readme")
	}
}
