package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestQRRejectionStopsPolling(t *testing.T) {
	for _, tc := range []struct {
		name       string
		rejectPoll bool
		want       string
		requests   int32
	}{
		{"callback403", false, "403", 2},
		{"session422", true, "会话", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			svc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if !tc.rejectPoll && strings.HasSuffix(r.URL.Path, "/poll") {
					fmt.Fprint(w, `{"code":0,"data":{"status":"authorized"}}`)
					return
				}
				w.WriteHeader(422)
				fmt.Fprint(w, `{"code":422,"msg":"应用宝授权回调失败（HTTP 403）：回调请求被拒绝（设备标识无效或未登记），账号未保存"}`)
			}))
			defer svc.Close()
			app := &App{yybURL: svc.URL, yybClient: svc.Client(), qrGen: 1, quitCh: make(chan struct{})}
			app.state.QR = QRInfo{SessionID: "test", Image: "old"}
			done := make(chan struct{})
			go func() { app.pollQR(1, "test", time.Millisecond); close(done) }()
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				close(app.quitCh)
				t.Fatal("polling continued after rejection")
			}
			s := app.snapshot()
			if calls.Load() != tc.requests || s.Stage != "error" || s.Error == nil || s.Error.Retry != "qr-restart" || !strings.Contains(s.Error.Message, tc.want) || s.QR.Image != "" || s.QR.SessionID != "" {
				t.Fatalf("wrong QR state: %s, error=%v calls=%d", s.Stage, s.Error, calls.Load())
			}
		})
	}
}

func TestStaleQRFailureIgnored(t *testing.T) {
	a := &App{qrGen: 2}
	a.state.Stage = "qr"
	a.failQRSession(1, "stale", "")
	if a.snapshot().Stage != "qr" {
		t.Fatal("an old response replaced the active QR session")
	}
}
