//go:build !yyjpayload

package main

// 普通 `go build` / IDE 用的占位；真正分发必须走 desktop/build.mjs（会带 -tags yyjpayload）。
var payloadZip []byte
