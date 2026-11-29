#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_LOGIN=0
SKIP_SYNC=0
INSTALL_SERVICE=0
INSTALL_DEPS=0
PORTABLE_CHROME=0
PORT="${GEMINI_WEB_PORT:-3458}"

for arg in "$@"; do
  case "$arg" in
    --skip-login) SKIP_LOGIN=1 ;;
    --skip-sync) SKIP_SYNC=1 ;;
    --service) INSTALL_SERVICE=1 ;;
    --install-deps) INSTALL_DEPS=1 ;;
    --portable-chrome) PORTABLE_CHROME=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

if [ "$INSTALL_DEPS" -eq 1 ] && [ "$(uname -s)" = "Linux" ] && command -v apt-get >/dev/null 2>&1; then
  echo "==> Installing Debian/Ubuntu Chromium runtime libraries + X11/TigerVNC/noVNC..."
  SUDO=""
  if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi
  $SUDO apt-get update
  $SUDO apt-get install -y \
    ca-certificates curl unzip xauth \
    tigervnc-standalone-server novnc python3-websockify \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libgbm1 libasound2t64 || \
  $SUDO apt-get install -y \
    ca-certificates curl unzip xauth \
    tigervnc-standalone-server novnc python3-websockify \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libgbm1 libasound2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found $(node -v))." >&2
  exit 1
fi

CONFIG_DIR="${GEMINI_WEB_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gemini-web-proxy}"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

ENV_FILE="$CONFIG_DIR/env"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
GEMINI_WEB_HOST=127.0.0.1
GEMINI_WEB_PORT=$PORT
EOF
  chmod 600 "$ENV_FILE"
  echo "Created $ENV_FILE"
fi

if [ "$PORTABLE_CHROME" -eq 1 ] || ! "$NODE_BIN" "$REPO_ROOT/src/browser.mjs" --path >/dev/null 2>&1; then
  echo "==> Installing isolated Portable Chrome for Testing..."
  "$NODE_BIN" "$REPO_ROOT/src/browser.mjs" --install
fi

if [ "$SKIP_LOGIN" -eq 0 ]; then
  echo "==> Launching Google Gemini Web sign-in..."
  "$NODE_BIN" "$REPO_ROOT/src/login.mjs"
fi

if [ "$SKIP_SYNC" -eq 0 ]; then
  echo "==> Syncing OpenCode configuration and MCP server..."
  "$NODE_BIN" "$REPO_ROOT/src/sync.mjs"
fi

if [ "$INSTALL_SERVICE" -eq 1 ]; then
  OS_NAME="$(uname -s)"
  if [ "$OS_NAME" = "Darwin" ]; then
    PLIST_DST="$HOME/Library/LaunchAgents/com.vednix.gemini-web-proxy.plist"
    mkdir -p "$(dirname "$PLIST_DST")"
    sed \
      -e "s|__NODE_BIN__|$NODE_BIN|g" \
      -e "s|__REPO_ROOT__|$REPO_ROOT|g" \
      -e "s|__HOME__|$HOME|g" \
      "$REPO_ROOT/packaging/com.vednix.gemini-web-proxy.plist" > "$PLIST_DST"
    launchctl unload "$PLIST_DST" >/dev/null 2>&1 || true
    launchctl load "$PLIST_DST"
    echo "Loaded launchd agent: $PLIST_DST"
  elif [ "$OS_NAME" = "Linux" ]; then
    UNIT_DST="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/gemini-web-proxy.service"
    mkdir -p "$(dirname "$UNIT_DST")"
    sed \
      -e "s|__NODE_BIN__|$NODE_BIN|g" \
      -e "s|__REPO_ROOT__|$REPO_ROOT|g" \
      "$REPO_ROOT/packaging/gemini-web-proxy.service" > "$UNIT_DST"
    systemctl --user daemon-reload
    systemctl --user enable --now gemini-web-proxy.service
    echo "Enabled systemd user service: $UNIT_DST"
  fi
fi

echo ""
echo "Setup complete. Start manually with:"
echo "  $NODE_BIN $REPO_ROOT/src/proxy.mjs"
