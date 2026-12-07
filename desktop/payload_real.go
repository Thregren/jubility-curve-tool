//go:build yyjpayload

package main

import _ "embed"

// 由 desktop/build.mjs 把目标平台的 payload.zip 放进临时构建目录后编译。
//
//go:embed payload.zip
var payloadZip []byte
