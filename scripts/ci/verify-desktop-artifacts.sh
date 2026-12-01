#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <runner-os> <bundle-dir> <staging-dir>" >&2
  exit 2
fi
case "$1" in
  Windows) os=windows ;;
  macOS) os=darwin ;;
  Linux) os=linux ;;
  *) echo "Unsupported OS: $1" >&2; exit 2 ;;
esac
case "$(rustc -vV | sed -n 's/^host: \([^-]*\)-.*/\1/p')" in
  x86_64) arch=x86_64 ;;
  aarch64) arch=aarch64 ;;
  *) echo "Unsupported build host" >&2; exit 2 ;;
esac
version="$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')"
node "$(dirname "$0")/../release/updater-assets.mjs" stage "$2" "$3" "$os-$arch" "$version"
