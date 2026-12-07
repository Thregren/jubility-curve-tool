#!/bin/bash
# 音游街 jubility 曲线 + 游玩透视 —— macOS 启动器
#
# 双击就能跑：抓数据 → 出多面板图 → 生成透视板网页，然后打开网页。
# Node 运行时优先用目录里自带的 runtime/（不用系统装 Node）；没有才去找系统里的。
#
#   ./run.command                 抓数据 + 出图 + 透视板（一条龙）
#   ./run.command --report-only   只用现有 data/records.json 出图 + 透视板
#   ./run.command --chart-only    只出图（不出透视板）
#   ./run.command --fetch-only    只抓数据
#   ./run.command --restore       还原系统代理（上次被强杀没还原干净时用）
#   ./run.command --ca-only       只检查/安装根证书
#   ./run.command --no-open       出完不自动打开
#   ./run.command --no-pause      跑完不等人按回车
#   ./run.command --token xxx     用现成 token 抓（跳过截包）
# 其余参数原样转给 fetch.mjs（--proxy / --service / --upstream / --all-services ...）
set -u

cd "$(dirname "$0")" || exit 1

NO_OPEN=0
CHART_ONLY=0
REPORT_ONLY=0
FETCH_ONLY=0
NO_PAUSE=0
PREP_ONLY=0   # --restore / --doctor / --ca-only / --ca-uninstall：跑完 fetch 就收工
FETCH_ARGS=()
for a in "$@"; do
  case "$a" in
    --report-only) REPORT_ONLY=1 ;;
    --chart-only) CHART_ONLY=1 ;;
    --fetch-only) FETCH_ONLY=1 ;;
    --no-open) NO_OPEN=1 ;;
    --no-pause) NO_PAUSE=1 ;;
    --restore|--doctor|--ca-only|--ca-uninstall) FETCH_ARGS+=("$a"); PREP_ONLY=1 ;;
    --help|-h)
      cat <<'USAGE'
用法：./run.command [选项]

  （不带参数）        抓数据 + 出图 + 透视板，跑完自动打开透视板
  --report-only      不抓数据，用现有 data/records.json 重出图和透视板
  --chart-only       只出 PNG/SVG，不生成透视板
  --fetch-only       只抓数据
  --restore          按快照还原系统代理（上次被强杀没还原干净时用）
  --ca-only          只检查/安装抓取用的根证书
  --doctor           体检：node/证书/代理/浏览器/数据 各环节状态
  --no-open          出完不自动打开
  --no-pause         跑完不等人按回车
  --token <t>        用现成 token 抓，跳过截包
  --proxy <mode>     pac（默认）或 http
  --service <名字>   只改指定网络服务（默认改主用服务，可重复）
  --all-services     改所有启用的网络服务
  --upstream <hp>    上游代理 host:port（默认自动探测；none=直连）
  其余参数原样转给 fetch.mjs
USAGE
      exit 0
      ;;
    *) FETCH_ARGS+=("$a") ;;
  esac
done

say() { printf '%s\n' "$*"; }
pause_if_tty() {
  [ "$NO_PAUSE" = "1" ] && return 0
  [ "${YYJ_NO_PAUSE:-}" = "1" ] && return 0
  if [ -t 0 ] && [ -t 1 ]; then
    printf '\n按回车关闭窗口...'
    read -r _ || true
  fi
}

say "=========================================="
say "  音游街 jubility 曲线 + 游玩透视"
say "  macOS 版"
say "=========================================="
say ""

# ---- 找 Node：先看目录里自带的 runtime/，再找系统里的 ----
UNAME_S=$(uname -s)
UNAME_M=$(uname -m)
case "$UNAME_S" in
  Darwin) PLAT_OS=darwin ;;
  Linux)  PLAT_OS=linux ;;
  *)      PLAT_OS=unknown ;;
esac
case "$UNAME_M" in
  arm64|aarch64) PLAT_ARCH=arm64 ;;
  x86_64|amd64)  PLAT_ARCH=x64 ;;
  *)             PLAT_ARCH="$UNAME_M" ;;
esac
BUNDLED="runtime/${PLAT_OS}-${PLAT_ARCH}/node"

NODE_EXE=""
NODE_VER=""
NODE_OLD=""
NODE_SRC=""
check_node() {
  # $1=路径 $2=来源说明
  local c=$1 v maj min
  [ -n "$c" ] || return 1
  [ -f "$c" ] || return 1
  [ -x "$c" ] || chmod +x "$c" 2>/dev/null || return 1
  v=$("$c" -v 2>/dev/null) || return 1
  v=${v#v}
  maj=${v%%.*}
  min=$(printf '%s' "$v" | cut -d. -f2); min=${min:-0}
  case "$maj" in [0-9]*) ;; *) return 1 ;; esac
  if [ "$maj" -gt 20 ] || { [ "$maj" -eq 20 ] && [ "$min" -ge 11 ]; }; then
    NODE_EXE=$c; NODE_VER="v$v"; NODE_SRC=$2; return 0
  fi
  [ -z "$NODE_OLD" ] && NODE_OLD="v$v（$2）"
  return 1
}

if [ -n "${YYJ_NODE:-}" ] && check_node "$YYJ_NODE" "YYJ_NODE"; then :; fi
if [ -z "$NODE_EXE" ] && check_node "$BUNDLED" "目录自带 runtime"; then :; fi
# 没有对应架构目录时，退而求其次扫 runtime/*/node
if [ -z "$NODE_EXE" ] && [ -d runtime ]; then
  for c in runtime/*/node; do
    [ -f "$c" ] || continue
    check_node "$c" "目录自带 runtime" && break
  done
fi
if [ -z "$NODE_EXE" ]; then
  for c in \
    "$(command -v node 2>/dev/null || true)" \
    /opt/homebrew/bin/node /usr/local/bin/node /opt/local/bin/node \
    "$HOME/.volta/bin/node" "$HOME/.local/bin/node" "$HOME/n/bin/node" \
    "$HOME/.asdf/shims/node" "$HOME/.nvm/current/bin/node" \
    "$HOME/.fnm/aliases/default/bin/node" \
    "$HOME/Library/Application Support/fnm/aliases/default/bin/node"; do
    check_node "$c" "系统安装" && break
  done
fi
if [ -z "$NODE_EXE" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  while IFS= read -r d; do
    check_node "$HOME/.nvm/versions/node/$d/bin/node" "nvm" && break
  done <<EOF
$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -rV)
EOF
fi

if [ -z "$NODE_EXE" ]; then
  say "[错误] 没找到可用的 Node.js（需要 20.11 或更新版本），目录里的 runtime/ 也是空的。"
  [ -n "$NODE_OLD" ] && say "       找到的版本是 ${NODE_OLD}，太旧了。"
  say "       离线机器上请把 runtime/${PLAT_OS}-${PLAT_ARCH}/ 整个目录拷过来（一次就够）；"
  say "       有网的机器上跑：node scripts/fetch-runtime.mjs"
  pause_if_tty
  exit 1
fi
say "  使用 Node：${NODE_VER}（${NODE_SRC}）"
say ""

if [ ! -f fetch.mjs ] || [ ! -f chart.mjs ] || [ ! -f report.mjs ] || [ ! -f poster.mjs ]; then
  say "[错误] 当前目录里缺 fetch.mjs / chart.mjs / poster.mjs / report.mjs，确认是在项目目录里运行的。"
  pause_if_tty
  exit 1
fi

# ---- [1/3] 抓数据 ----
if [ "$CHART_ONLY" = "0" ] && [ "$REPORT_ONLY" = "0" ]; then
  if [ "$PREP_ONLY" = "1" ]; then
    say "[准备] 只跑这一步，不抓数据也不出图"
  else
    say "[1/4] 抓数据"
    say "  接下来请在微信里打开「音游街 - 音乐魔方」，点开任意曲目详情。"
    say "  这一下会把登录态带出来，截到之后这里会提示「已截到登录态」并开始抓取（约 1-3 分钟）。"
    say "  抓取期间别关这个窗口。"
  fi
  say ""
  "$NODE_EXE" fetch.mjs ${FETCH_ARGS[@]+"${FETCH_ARGS[@]}"}
  RC=$?
  if [ "$RC" -ne 0 ]; then
    say ""
    say "[错误] 抓取没成功，看上面的报错。data/records.json 没被改动。"
    say "       如果系统代理没还原，跑一次：./run.command --restore"
    pause_if_tty
    exit 1
  fi
  say ""
fi

if [ "$FETCH_ONLY" = "1" ] || [ "$PREP_ONLY" = "1" ]; then
  pause_if_tty
  exit 0
fi

# ---- [2/3] 出图 ----
say "[2/4] 计算并出图..."
say ""
"$NODE_EXE" chart.mjs
RC=$?
if [ "$RC" -ne 0 ]; then
  say ""
  say "[错误] 出图失败，看上面的报错信息。"
  say "       没有浏览器也能出图（macOS 用系统 Quick Look），实在不行：node chart.mjs --svg-only"
  pause_if_tty
  exit 1
fi

# ---- [3/4] 手机长图 ----
if [ "$CHART_ONLY" = "0" ]; then
  say ""
  say "[3/4] 生成手机长图..."
  "$NODE_EXE" poster.mjs || say "  !! 长图生成失败，跳过（不影响其它产物）"
fi

# ---- [4/4] 透视板 ----
if [ "$CHART_ONLY" = "0" ]; then
  say ""
  say "[4/4] 生成游玩 & jubility 透视板..."
  say ""
  "$NODE_EXE" report.mjs --no-open
  RC=$?
  if [ "$RC" -ne 0 ]; then
    say ""
    say "[错误] 透视板生成失败，看上面的报错信息。"
    pause_if_tty
    exit 1
  fi
fi

say ""
say "------------------------------------------"
say "  产物"
say "------------------------------------------"
[ -f out/report.html ] && say "  透视板：out/report.html（浏览器打开，可交互）"
[ -f out/jubility-curve.png ] && say "  看板图：out/jubility-curve.png（+ 矢量版 out/jubility-curve.svg）"
[ -f out/mobile-poster.png ] && say "  手机长图：out/mobile-poster.png（发朋友圈/存相册都行）"
[ -d out/pivot ] && say "  数据表：out/pivot/*.csv（Excel / Numbers 直接开）"
say ""
if [ "$NO_OPEN" = "0" ]; then
  if [ -f out/report.html ]; then
    open out/report.html 2>/dev/null || say "  自动打开失败，自己双击 out/report.html 看吧。"
  elif [ -f out/jubility-curve.png ]; then
    open out/jubility-curve.png 2>/dev/null || say "  自动打开失败，自己双击 out/jubility-curve.png 看吧。"
  fi
fi
pause_if_tty
exit 0
