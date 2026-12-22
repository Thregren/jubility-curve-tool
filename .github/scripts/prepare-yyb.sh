#!/usr/bin/env bash
# Stage only the pinned executable and web resources in a fresh checkout.
set -euo pipefail
plat=${1:?missing platform}
case "$plat" in
  darwin-arm64) suffix=darwin-arm64.tar.gz; sha=74f0ace382e7a2efc09e708e9e90af2240222cb6b3d4cc49491d084ee7d72e72 ;;
  darwin-x64) suffix=darwin-amd64.tar.gz; sha=4e8b7b0817c50bfe9b85a486dfc55fda4903c6f085d2b1f1beb308456b96a43f ;;
  win32-x64) suffix=windows-amd64.zip; sha=55ee8f1a52b9e8b012bbefc15148276a5c1864764b9367f137629ca1922edf51 ;;
  *) echo "Unsupported platform: $plat" >&2; exit 1 ;;
esac
file="yyb-go-v0.3.27-$suffix"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [[ -n "${2:-}" ]]; then
  cp "$2/$file" "$tmp/$file"
else
  curl --fail --location --retry 3 --output "$tmp/$file" "https://github.com/525815266/YYB-Go-Enhanced/releases/download/v0.3.27/$file"
fi
echo "$sha  $tmp/$file" | shasum -a 256 -c -
if [[ "$plat" == win32-x64 ]]; then
  unzip -q "$tmp/$file" -d "$tmp"
  exe=yyb-go.exe
else
  tar -xzf "$tmp/$file" -C "$tmp"
  exe=yyb-go
fi
dest=third_party/yyb
mkdir -p "$dest/bin/$plat" "$dest/resource"
cp "$tmp/$exe" "$dest/bin/$plat/"
cp -R "$tmp/resource/static" "$tmp/resource/templates" "$dest/resource/"
