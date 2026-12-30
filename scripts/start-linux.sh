#!/usr/bin/env bash
# Linux 启动脚本：无桌面时程序会自动使用无头 Chrome，远程网页访问仍然可用。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

export PORT="${PORT:-3000}"
export CHROME_USER_DATA_DIR="${CHROME_USER_DATA_DIR:-$ROOT/chrome-profile}"

if [[ -z "${CHROME_BIN:-}" ]]; then
  for candidate in \
    /usr/bin/google-chrome-stable \
    /usr/bin/google-chrome \
    /usr/bin/chromium \
    /usr/bin/chromium-browser \
    /opt/google/chrome/chrome \
    /snap/bin/chromium
  do
    if [[ -x "$candidate" ]]; then
      export CHROME_BIN="$candidate"
      break
    fi
  done
fi

mkdir -p "$CHROME_USER_DATA_DIR"

if [[ ! -d "$ROOT/node_modules" ]]; then
  echo "Installing npm dependencies..."
  npm ci --omit=dev
fi

echo "PORT=$PORT"
echo "CHROME_USER_DATA_DIR=$CHROME_USER_DATA_DIR"
echo "CHROME_BIN=${CHROME_BIN:-auto}"
echo "CHROME_HEADLESS=${CHROME_HEADLESS:-auto}"

exec node src/server.js
