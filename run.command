#!/bin/bash
set -u

cd "$(dirname "$0")" || exit 1

NO_PAUSE=0
FETCH_ARGS=()
for a in "$@"; do
  case "$a" in
    --fetch-only|--no-open) ;;
    --no-pause) NO_PAUSE=1 ;;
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
say "  音游街数据抓取"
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

"$NODE_EXE" fetch.mjs ${FETCH_ARGS[@]+"${FETCH_ARGS[@]}"}
RC=$?
if [ "$RC" -ne 0 ]; then
  say "如需恢复系统代理，请运行 ./run.command --restore"
fi
pause_if_tty
exit "$RC"
