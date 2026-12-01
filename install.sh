#!/bin/sh
# Gemini Web Proxy installer: run it again later (or `gemini-web-proxy`) for a menu.
# `./install.sh --help` lists all options.
set -eu

REPO_URL="${GEMINI_WEB_REPO:-https://github.com/Vednix/gemini-web-proxy.git}"
REPO_BRANCH="${GEMINI_WEB_BRANCH:-}"
LABEL="gemini-web-proxy"
COMMAND_NAME="gemini-web-proxy"

XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="${GEMINI_WEB_INSTALL_DIR:-$HOME/.local/share/gemini-web-proxy}"
CONFIG_DIR="${GEMINI_WEB_CONFIG_DIR:-$XDG_CONFIG/gemini-web-proxy}"
CONFIG_FILE="${OPENCODE_CONFIG:-$XDG_CONFIG/opencode/opencode.json}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PLIST_OFF="$INSTALL_DIR/$LABEL.plist"
UNIT="$XDG_CONFIG/systemd/user/$LABEL.service"

set_config_paths() {
  ENV_FILE="$CONFIG_DIR/env"
  SESSION_FILE="${GEMINI_WEB_SESSION_FILE:-$CONFIG_DIR/session.json}"
  CACHE_FILE="${GEMINI_WEB_MODELS_CACHE:-$CONFIG_DIR/models-cache.json}"
  LOG_FILE="${GEMINI_WEB_LOG_FILE:-$CONFIG_DIR/proxy.log}"
}
set_config_paths

usage() {
  cat <<EOF
Gemini Web Proxy installer

  ./install.sh                   install (asks a few questions on a terminal);
                                 run again for the menu: status, quotas, accounts,
                                 models, system prompt, logs, update, uninstall

Who can reach the proxy
  --host ADDR        listen address: 127.0.0.1 (default, this computer only)
                     or 0.0.0.0 (LAN devices, AI routers, VPS)
  --public           same as --host 0.0.0.0 (creates a gw-... API key automatically)
  --port N           port (default 4458)
  --api-key auto     create a gw-... key, or keep the current one (default when not 127.0.0.1)
  --api-key none     no key (anyone who reaches the port uses your Gemini account)
  --api-key KEY      use this custom API key

Sign in to Google Gemini
  --login            sign in again, even when a session already exists
  --vnc              force headless Xvnc + browser noVNC display on Linux
  --x11              force SSH X11 forwarding (MobaXterm / ssh -X) on Linux
  --portable-chrome  download isolated Portable Chrome for Testing
  --install-deps     install Debian/Ubuntu Chromium libraries, xauth, TigerVNC, noVNC

Other
  --skip-check       skip Google Gemini HTTPS reachability preflight
  --sync / --no-sync write (or not) provider into opencode.json (default: if OpenCode exists)
  --default          also set a Gemini 4 model as OpenCode default
  --no-service       do not install launchd/systemd background service
  --linger           Linux: keep systemd user service running after SSH logout
  --no-linger        do not prompt about loginctl enable-linger
  --autostart        start automatically at boot/login
  --no-autostart     do not start automatically at boot/login
  -y, --yes          non-interactive mode; accept defaults and flags
  --status           show connection URLs, quotas, and run doctor diagnostics
  --logs             show the end of the proxy log
  --update           update code non-interactively while keeping sign-in & settings
  --uninstall        remove code, service, command, and OpenCode entry
  --uninstall --purge  also remove sessions, accounts, Portable Chrome, and settings

  curl -fsSL https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.sh | sh

Environment: GEMINI_WEB_INSTALL_DIR, GEMINI_WEB_CONFIG_DIR, OPENCODE_CONFIG,
GEMINI_WEB_REPO, GEMINI_WEB_BRANCH.
EOF
}

# ------------------------------------------------------------------- options

ACTION=install
SERVICE=1
SYNC=auto
FORCE_LOGIN=0
FORCE_VNC=0
FORCE_X11=0
FORCE_PORTABLE=0
INSTALL_DEPS=0
DEFAULT=0
PURGE=0
YES=0
LINGER=ask
AUTOSTART=ask
SKIP_CHECK=0
OPT_HOST=""
OPT_PORT=""
OPT_KEY=""
ARGC=$#

have() { command -v "$1" >/dev/null 2>&1; }

# Gemini palette: Blue (94) & Violet/Magenta (95), enabled only on a TTY.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
  E=$(printf '\033')
  C_OFF="$E[0m"; C_BOLD="$E[1m"; C_DIM="$E[90m"
  C_RED="$E[31m"; C_GREEN="$E[32m"; C_YELLOW="$E[33m"
  C_BLUE="$E[94m"; C_VIOLET="$E[95m"; C_WHITE="$E[97m"
else
  C_OFF=""; C_BOLD=""; C_DIM=""
  C_RED=""; C_GREEN=""; C_YELLOW=""
  C_BLUE=""; C_VIOLET=""; C_WHITE=""
fi

say() { printf '%s\n' "$@"; }
ok() { printf '  %s[ok]%s %s\n' "$C_GREEN" "$C_OFF" "$*"; }
note() { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_OFF"; }
section() { printf '\n   %s%s%s\n' "${2:-$C_BLUE}" "$1" "$C_OFF"; }
row() {
  printf '   %s%-12s%s%s%s%s\n' "$C_DIM" "$1" "$C_OFF" "$2" "${3:+   $C_DIM}" "${3:+$3$C_OFF}"
}
opt() {
  printf '    %s%s)%s %s%s%s\n' "$C_VIOLET" "$1" "$C_OFF" "$2" "${3:+  $C_DIM}" "${3:+$3$C_OFF}"
}
warn() { printf '  %s[!]  %s%s\n' "$C_YELLOW" "$*" "$C_OFF" >&2; }
die() { printf '\n  %serror: %s%s\n' "$C_RED" "$*" "$C_OFF" >&2; exit 1; }
step() { printf '\n  %s[%s]%s %s%s%s\n' "$C_BLUE" "$1" "$C_OFF" "$C_BOLD$C_WHITE" "$2" "$C_OFF"; }
banner() {
  printf '\n  %s==================================================================%s\n' "$C_BLUE" "$C_OFF"
  printf '     %sGemini Web Proxy%s\n' "$C_BOLD$C_VIOLET" "$C_OFF"
  printf '     %syour Google Gemini Web models (Gemini 4, Vision, Veo & Imagen)%s\n' "$C_DIM" "$C_OFF"
  printf '  %s==================================================================%s\n' "$C_BLUE" "$C_OFF"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --*=*) name=${1%%=*}; value=${1#*=}; shift; set -- "$name" "$value" "$@"; continue ;;
  esac
  case "$1" in
    --host|--port|--api-key)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --host) OPT_HOST=$2 ;;
        --port) OPT_PORT=$2 ;;
        --api-key) OPT_KEY=$2 ;;
      esac
      shift ;;
    --public) OPT_HOST=0.0.0.0 ;;
    --login) FORCE_LOGIN=1 ;;
    --vnc) FORCE_VNC=1 ;;
    --x11) FORCE_X11=1 ;;
    --portable-chrome) FORCE_PORTABLE=1 ;;
    --install-deps) INSTALL_DEPS=1 ;;
    --skip-check) SKIP_CHECK=1 ;;
    --sync) SYNC=1 ;;
    --no-sync) SYNC=0 ;;
    --default) DEFAULT=1 ;;
    --no-service) SERVICE=0 ;;
    --linger) LINGER=1 ;;
    --no-linger) LINGER=0 ;;
    --autostart) AUTOSTART=1 ;;
    --no-autostart) AUTOSTART=0 ;;
    --update) ACTION=update ;;
    -y|--yes) YES=1 ;;
    --status) ACTION=status ;;
    --logs) ACTION=logs ;;
    --uninstall) ACTION=uninstall ;;
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

CAN_GO_BACK=0
WENT_BACK=0
TTY=0
if [ "$YES" = 0 ] && [ -t 1 ] && (: </dev/tty) 2>/dev/null; then TTY=1; fi

prompt_line() {
  text=$(printf '%s' "$1" | sed 's/^ *//')
  body=$(printf '%s' "$text" | sed -e 's/ *\[[^]]*\][: ]*$//' -e 's/[: ]*$//')
  hint=${2:-$(printf '%s' "$text" | sed -n 's/.*\[\([^]]*\)\][: ]*$/\1/p')}
  if [ -n "$hint" ]; then
    printf '  %s> %s%s %s[%s%s%s]%s: ' "$C_BOLD" "$body" "$C_OFF" "$C_DIM" "$C_OFF" "$hint" "$C_DIM" "$C_OFF" >/dev/tty
  else
    case "$text" in
      *:|*': ') printf '  %s> %s%s: ' "$C_BOLD" "$body" "$C_OFF" >/dev/tty ;;
      *) printf '  %s> %s%s ' "$C_BOLD" "$body" "$C_OFF" >/dev/tty ;;
    esac
  fi
}
ask() {
  prompt_line "$1"
  IFS= read -r REPLY </dev/tty || REPLY=""
  [ -n "$REPLY" ] || REPLY=${2-}
}
yesno() {
  if [ "$2" = y ]; then hint="${C_GREEN}Y${C_DIM}/${C_RED}n${C_OFF}"; else hint="${C_GREEN}y${C_DIM}/${C_RED}N${C_OFF}"; fi
  prompt_line "$1" "$hint"
  IFS= read -r REPLY </dev/tty || REPLY=""
  [ -n "$REPLY" ] || REPLY=$2
  case "$REPLY" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

is_loopback() { case "$1" in 127.*|localhost|::1|'[::1]') return 0 ;; *) return 1 ;; esac; }
is_macos() { [ "$(uname -s)" = "Darwin" ] && have launchctl; }

# ------------------------------------------------------------------- settings file

env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

ENV_HEADER1="# Gemini Web Proxy settings, read by the proxy at start-up."
ENV_HEADER2="# install.sh rewrites HOST/PORT/API_KEY lines; other GEMINI_WEB_* lines are kept."

write_settings() {
  mkdir -p "$CONFIG_DIR"
  tmp="$ENV_FILE.tmp.$$"
  (
    umask 077
    {
      say "$ENV_HEADER1" "$ENV_HEADER2"
      if [ -f "$ENV_FILE" ]; then
        grep -v -x -F -e "$ENV_HEADER1" -e "$ENV_HEADER2" "$ENV_FILE" | grep -v -E '^(GEMINI_WEB_HOST|GEMINI_WEB_PORT|GEMINI_WEB_API_KEY)=' || true
      fi
      say "GEMINI_WEB_HOST=$1" "GEMINI_WEB_PORT=$2"
      if [ -n "$3" ]; then say "GEMINI_WEB_API_KEY=$3"; fi
    } >"$tmp"
  )
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

new_key() { node -e 'process.stdout.write("gw-" + require("crypto").randomBytes(24).toString("base64url"))'; }
valid_port() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }

settle_settings() {
  CUR_HOST=$(env_get GEMINI_WEB_HOST)
  CUR_PORT=$(env_get GEMINI_WEB_PORT)
  CUR_KEY=$(env_get GEMINI_WEB_API_KEY)
  if [ "$CUR_PORT" = "3458" ] && [ -z "$OPT_PORT" ]; then
    CUR_PORT=4458
    note "migrated default port 3458 -> 4458 to avoid conflict with venice-web-proxy"
  fi
  HOST=${OPT_HOST:-${CUR_HOST:-127.0.0.1}}
  PORT=${OPT_PORT:-${CUR_PORT:-${GEMINI_WEB_PORT:-4458}}}

  if [ "$1" = ask ] && [ "$TTY" = 1 ] && [ -z "$OPT_HOST" ]; then
    default=1
    is_loopback "$HOST" || default=2
    opt 1 "Only this computer" "(127.0.0.1 — simplest)"
    opt 2 "Other devices / AI routers too" "(0.0.0.0 — LAN, Tailscale, VPS; protected by API key)"
    if [ "$CAN_GO_BACK" = 1 ]; then opt 0 "Back" "(change nothing)"; fi
    ask "Choose [$default]: " "$default"
    if [ "$CAN_GO_BACK" = 1 ] && [ "$REPLY" = 0 ]; then WENT_BACK=1; return 0; fi
    case "$REPLY" in
      2) is_loopback "$HOST" && HOST=0.0.0.0 ;;
      *) HOST=127.0.0.1 ;;
    esac
  fi
  if [ "$1" = ask ] && [ "$TTY" = 1 ] && [ -z "$OPT_PORT" ]; then
    ask "Port (Enter keeps it) [$PORT]: " "$PORT"
    PORT=$REPLY
  fi
  valid_port "$PORT" || die "not a port: $PORT"

  case "$OPT_KEY" in
    none) KEY="" ;;
    auto) KEY=${CUR_KEY:-$(new_key)} ;;
    "")
      if is_loopback "$HOST"; then
        KEY=$CUR_KEY
      elif [ -n "$CUR_KEY" ] && [ "$1" = ask ] && [ "$TTY" = 1 ]; then
        if yesno "Keep the current API key? [Y/n] " y; then KEY=$CUR_KEY; else KEY=$(new_key); fi
      else
        KEY=${CUR_KEY:-$(new_key)}
      fi ;;
    *) KEY=$OPT_KEY ;;
  esac
  if [ -n "$KEY" ] && [ "${#KEY}" -lt 16 ]; then warn "the API key is short (${#KEY} chars); --api-key auto creates a strong gw- key"; fi
  if ! is_loopback "$HOST" && [ -z "$KEY" ]; then warn "listening on $HOST without an API key: anyone on that network can use your Gemini account"; fi

  write_settings "$HOST" "$PORT" "$KEY"
}

# ------------------------------------------------------------------- linux deps & browser

install_linux_deps() {
  [ "$(uname -s)" = "Linux" ] && have apt-get || return 0
  note "Installing Chromium runtime libraries, xauth, TigerVNC, and noVNC..."
  if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi
  $SUDO apt-get update
  $SUDO apt-get install -y \
    ca-certificates curl unzip git xauth \
    tigervnc-standalone-server novnc python3-websockify \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libgbm1 libasound2t64 || \
  $SUDO apt-get install -y \
    ca-certificates curl unzip git xauth \
    tigervnc-standalone-server novnc python3-websockify \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libgbm1 libasound2
}

ensure_browser_ready() {
  if [ "$INSTALL_DEPS" = 1 ]; then
    install_linux_deps
  elif [ "$(uname -s)" = "Linux" ] && ! have Xtigervnc && [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && have apt-get; then
    if [ "$TTY" = 1 ] && yesno "Install Chromium libs + TigerVNC/noVNC for headless SSH sign-in? [Y/n] " y; then
      install_linux_deps
    fi
  fi

  if [ "$FORCE_PORTABLE" = 1 ] || ! "$NODE_BIN" "$INSTALL_DIR/src/browser.mjs" --path >/dev/null 2>&1; then
    note "Installing isolated Portable Chrome for Testing..."
    "$NODE_BIN" "$INSTALL_DIR/src/browser.mjs" --install
  fi
}

# ------------------------------------------------------------------- service

stop_service() {
  if is_macos; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    i=0
    while launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; do
      i=$((i + 1))
      [ "$i" -gt 20 ] && break
      sleep 0.25
    done
  elif have systemctl; then
    systemctl --user disable --now "$LABEL.service" 2>/dev/null || true
  fi
}

active_plist() { if [ -f "$PLIST" ]; then echo "$PLIST"; else echo "$PLIST_OFF"; fi; }

start_service() {
  if is_macos; then
    plist=$(active_plist)
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && return 0
    sleep 1
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && return 0
    launchctl load "$plist" 2>/dev/null && return 0
    return 1
  fi
  if [ "$AUTOSTART" = 0 ]; then systemctl --user start "$LABEL.service"; else systemctl --user enable --now "$LABEL.service"; fi
}

service_installed() { [ -f "$PLIST" ] || [ -f "$PLIST_OFF" ] || [ -f "$UNIT" ]; }

autostart_on() {
  if is_macos; then [ -f "$PLIST" ]; else systemctl --user is-enabled --quiet "$LABEL.service" 2>/dev/null; fi
}

set_autostart() {
  if is_macos; then
    if [ "$1" = 1 ] && [ -f "$PLIST_OFF" ]; then mkdir -p "$(dirname "$PLIST")"; mv "$PLIST_OFF" "$PLIST"
    elif [ "$1" = 0 ] && [ -f "$PLIST" ]; then mv "$PLIST" "$PLIST_OFF"; fi
  elif [ "$1" = 1 ]; then
    systemctl --user enable "$LABEL.service" >/dev/null 2>&1 || { warn "could not turn it on: systemctl --user enable $LABEL"; return 1; }
    ensure_linger
  else
    systemctl --user disable "$LABEL.service" >/dev/null 2>&1 || true
  fi
}

settle_autostart() {
  case "$AUTOSTART" in 0|1) return 0 ;; esac
  if service_installed; then
    if autostart_on; then AUTOSTART=1; else AUTOSTART=0; fi
    return 0
  fi
  AUTOSTART=1
  if [ "$TTY" = 1 ]; then
    say ""
    say "  The proxy can start automatically in the background whenever this computer boots."
    yesno "  Start it automatically at boot? [Y/n] " y || AUTOSTART=0
  fi
}

service_running() {
  if is_macos; then launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -q 'state = running'
  else systemctl --user is-active --quiet "$LABEL.service" 2>/dev/null; fi
}

pause_service() {
  service_installed || { say "no background service installed"; return 0; }
  if is_macos; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  else
    systemctl --user stop "$LABEL.service" || warn "could not stop $LABEL"
  fi
  ok "proxy stopped (apps will not get answers until started again)"
}

restart_service() {
  service_installed || { say "no background service installed; run: $NODE_BIN $INSTALL_DIR/src/proxy.mjs"; return 0; }
  if is_macos; then
    stop_service
    start_service || warn "could not restart $LABEL"
  else
    systemctl --user restart "$LABEL.service" || warn "could not restart $LABEL"
  fi
}

ensure_linger() {
  have loginctl || return 0
  user=$(id -un)
  [ "$(loginctl show-user "$user" -p Linger --value 2>/dev/null || true)" = "yes" ] && return 0
  want=$LINGER
  if [ "$want" = ask ]; then
    want=0
    if [ "$TTY" = 1 ] && yesno "Keep the proxy running after SSH logout (required for servers)? [Y/n] " y; then want=1; fi
  fi
  if [ "$want" = 1 ]; then
    if loginctl enable-linger "$user" 2>/dev/null || { have sudo && sudo loginctl enable-linger "$user"; }; then
      note "systemd lingering enabled (proxy keeps running after logout)"
    else
      warn "could not enable lingering; run: sudo loginctl enable-linger $user"
    fi
  else
    note "without lingering, user service stops when you log out (enable later: sudo loginctl enable-linger $user)"
  fi
}

install_service() {
  if is_macos; then
    mkdir -p "$HOME/Library/LaunchAgents"
    sed -e "s|__NODE__|$NODE_BIN|g" -e "s|__PROXY__|$INSTALL_DIR/src/proxy.mjs|g" -e "s|__LOG__|$LOG_FILE|g" \
      "$INSTALL_DIR/packaging/$LABEL.plist" >"$PLIST.tmp.$$"
    if [ "$AUTOSTART" = 0 ]; then rm -f "$PLIST"; mv "$PLIST.tmp.$$" "$PLIST_OFF"; else rm -f "$PLIST_OFF"; mv "$PLIST.tmp.$$" "$PLIST"; fi
    stop_service
    free_port
    start_service || die "could not start launchd service ($LABEL)"
  elif have systemctl; then
    if ! systemctl --user show-environment >/dev/null 2>&1; then
      warn "no systemd user session here (log in cleanly via SSH as this user rather than su)"
      note "run proxy manually: $NODE_BIN $INSTALL_DIR/src/proxy.mjs"
      return 0
    fi
    mkdir -p "$(dirname "$UNIT")"
    sed -e "s|__NODE__|$NODE_BIN|g" -e "s|__PROXY__|$INSTALL_DIR/src/proxy.mjs|g" -e "s|__LOG__|$LOG_FILE|g" \
      "$INSTALL_DIR/packaging/$LABEL.service" >"$UNIT"
    systemctl --user daemon-reload
    systemctl --user stop "$LABEL.service" 2>/dev/null || true
    free_port
    if [ "$AUTOSTART" = 0 ]; then systemctl --user disable "$LABEL.service" >/dev/null 2>&1 || true; fi
    start_service || warn "could not start $LABEL.service"
    ensure_linger
  else
    note "no launchd/systemd found; start manually with: $NODE_BIN $INSTALL_DIR/src/proxy.mjs"
  fi
}

wait_for_proxy() {
  case "$HOST" in 0.0.0.0|::|'[::]') probe=127.0.0.1 ;; *:*) probe="[$HOST]" ;; *) probe=$HOST ;; esac
  i=0
  while [ "$i" -lt 12 ]; do
    node -e "fetch('http://$probe:$PORT/health',{signal:AbortSignal.timeout(2000)}).then(r=>r.ok?r.json():null).then(j=>process.exit(j&&j.service==='gemini-web-proxy'?0:1),()=>process.exit(1))" 2>/dev/null && return 0
    i=$((i + 1))
    sleep 1
  done
  return 1
}

wait_once() {
  case "$HOST" in 0.0.0.0|::|'[::]') probe=127.0.0.1 ;; *:*) probe="[$HOST]" ;; *) probe=$HOST ;; esac
  node -e "fetch('http://$probe:$1/health',{signal:AbortSignal.timeout(1500)}).then(r=>r.ok?r.json():null).then(j=>process.exit(j&&j.service==='gemini-web-proxy'?0:1),()=>process.exit(1))" 2>/dev/null
}

# ------------------------------------------------------------------- busy port

bind_host() { case "$HOST" in '[::1]') echo ::1 ;; '[::]') echo :: ;; *) echo "$HOST" ;; esac; }

port_busy() {
  node -e '
    const net = require("net"); const port = +process.argv[1]; const host = process.argv[2];
    const s = net.createServer();
    s.once("error", () => process.exit(0));
    s.listen(port, host, () => s.close(() => {
      const c = net.connect(port, "127.0.0.1");
      c.setTimeout(500, () => { c.destroy(); process.exit(1); });
      c.once("connect", () => { c.destroy(); process.exit(0); });
      c.once("error", () => process.exit(1));
    }));' "$1" "$(bind_host)" 2>/dev/null
}

port_pids() {
  if have ss; then
    ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u
  elif have lsof; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | sort -u
  fi
}

pid_unit() {
  [ -r "/proc/$1/cgroup" ] || return 0
  cg=$(sed -n 's/^0:://p' "/proc/$1/cgroup" | head -n 1)
  unit=$(printf '%s\n' "$cg" | sed -n 's#.*/\([^/]*\.service\)$#\1#p')
  [ -n "$unit" ] || return 0
  case "$cg" in
    */user@*.service/*) printf 'user %s %s\n' "$(printf '%s\n' "$cg" | sed -n 's#.*/user@\([0-9][0-9]*\)\.service/.*#\1#p')" "$unit" ;;
    /system.slice/*) printf 'system %s\n' "$unit" ;;
  esac
}

as_root() { if [ "$(id -u)" = 0 ]; then "$@"; elif have sudo; then sudo "$@"; else return 1; fi; }

wait_port_free() {
  i=0
  while port_busy "$PORT"; do
    i=$((i + 1))
    [ "$i" -gt "$((${1:-5} * 2))" ] && return 1
    sleep 0.5
  done
}

stop_port_owner() {
  set -- "$1" $(pid_unit "$1") "" "" ""
  case "$2" in
    system)
      as_root systemctl disable "$3" >/dev/null 2>&1 || true
      as_root systemctl stop --no-block "$3" || return 1
      wait_port_free 6 || as_root systemctl kill -s KILL "$3" ;;
    user)
      systemctl --user disable "$4" >/dev/null 2>&1 || true
      systemctl --user stop --no-block "$4" || return 1
      wait_port_free 6 || systemctl --user kill -s KILL "$4" ;;
    *)
      kill "$1" 2>/dev/null || as_root kill "$1" || return 1
      wait_port_free 6 || kill -9 "$1" 2>/dev/null || as_root kill -9 "$1" ;;
  esac
}

# True when the pid is an older Gemini Web Proxy (safe to stop). Anything else belongs to
# another program, e.g. a sibling venice-web-proxy service, and must never be stopped by default.
is_own_pid() {
  args=$(ps -o args= -p "$1" 2>/dev/null || true)
  case "$args" in
    *gemini-web-proxy*|*"$INSTALL_DIR"*) return 0 ;;
  esac
  return 1
}

next_free_port() {
  p=$(( $1 + 1 )); n=0
  while port_busy "$p" && [ "$n" -lt 50 ]; do p=$((p + 1)); n=$((n + 1)); done
  printf '%s\n' "$p"
}

free_port() {
  while port_busy "$PORT"; do
    pids=$(port_pids "$PORT" | tr '\n' ' ')
    own=1
    [ -n "$pids" ] || own=0
    for pid in $pids; do is_own_pid "$pid" || own=0; done
    say ""
    warn "port $PORT is already in use"
    for pid in $pids; do
      what=$(ps -o user=,args= -p "$pid" 2>/dev/null | cut -c1-140)
      say "    pid $pid: ${what:-unknown}"
    done
    next=$(next_free_port "$PORT")
    if [ "$TTY" = 0 ]; then
      if [ "$own" = 1 ]; then
        for pid in $pids; do stop_port_owner "$pid" || true; done
        wait_port_free && { ok "port $PORT freed"; return 0; }
        die "port $PORT is busy; pass another port with --port"
      fi
      warn "port $PORT belongs to another program; Gemini Web Proxy will use port $next"
      PORT=$next; write_settings "$HOST" "$PORT" "$KEY"
      continue
    fi
    if [ "$own" = 1 ]; then
      opt 1 "Stop the old Gemini Web Proxy on port $PORT" "(recommended)"
      opt 2 "Pick another port for Gemini Web Proxy"
      opt 3 "Leave it and continue"
      ask "Choose [1]: " 1
      case "$REPLY" in
        1)
          for pid in $pids; do stop_port_owner "$pid" || warn "could not stop pid $pid"; done
          wait_port_free && { ok "port $PORT freed"; return 0; }
          warn "port $PORT is still busy" ;;
        2)
          ask "New port [$next]: " "$next"
          if valid_port "$REPLY"; then PORT=$REPLY; write_settings "$HOST" "$PORT" "$KEY"; else warn "invalid port: $REPLY"; fi ;;
        3) return 0 ;;
      esac
    else
      opt 1 "Use port $next for Gemini Web Proxy" "(recommended: port $PORT belongs to another program)"
      opt 2 "Stop that other program and take port $PORT"
      opt 3 "Leave it and continue"
      ask "Choose [1]: " 1
      case "$REPLY" in
        2)
          for pid in $pids; do stop_port_owner "$pid" || warn "could not stop pid $pid"; done
          wait_port_free && { ok "port $PORT freed"; return 0; }
          warn "port $PORT is still busy" ;;
        3) return 0 ;;
        *) PORT=$next; write_settings "$HOST" "$PORT" "$KEY"; ok "Gemini Web Proxy will use port $PORT" ;;
      esac
    fi
  done
}

# ------------------------------------------------------------------- sign in & status helpers

account_summary_text() {
  node -e '
    const fs = require("fs"), path = require("path");
    const cfgDir = process.argv[1], defSess = process.argv[2], defCache = process.argv[3];
    const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
    const items = [];
    const s0 = read(defSess), c0 = read(defCache);
    if (s0 && Array.isArray(s0.cookies) && s0.cookies.length) items.push({ id: "default", em: s0.email || c0?.email || "", exp: Boolean(s0.expired), tier: c0?.tier || "signed in", q: c0?.quota?.fiveHour });
    const acctsDir = path.join(cfgDir, "accounts");
    if (fs.existsSync(acctsDir)) {
      for (const e of fs.readdirSync(acctsDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const s = read(path.join(acctsDir, e.name, "session.json"));
        const c = read(path.join(acctsDir, e.name, "models-cache.json"));
        if (s && Array.isArray(s.cookies) && s.cookies.length) items.push({ id: e.name, em: s.email || c?.email || "", exp: Boolean(s.expired), tier: c?.tier || "signed in", q: c?.quota?.fiveHour });
      }
    }
    if (!items.length) process.exit(1);
    const out = items.map((x) => {
      if (x.exp) return x.id + " (" + (x.em ? x.em + ", " : "") + "session expired - pick 3)";
      return x.id + " (" + (x.em ? x.em + ", " : "") + x.tier + (x.q ? ", 5h " + x.q.remaining + "/" + x.q.total : "") + ")";
    }).join(", ");
    process.stdout.write(out);
  ' "$CONFIG_DIR" "$SESSION_FILE" "$CACHE_FILE" 2>/dev/null
}

sign_in() {
  if [ "$1" = missing ] && account_summary_text >/dev/null; then
    if "$NODE_BIN" "$INSTALL_DIR/src/login.mjs" --verify >/dev/null 2>&1; then return 0; fi
    warn "saved session expired; signing in again..."
  fi
  extra=""
  [ "$FORCE_VNC" = 1 ] && extra="$extra --vnc"
  [ "$FORCE_X11" = 1 ] && extra="$extra --x11"
  set -- "$INSTALL_DIR/src/login.mjs" $extra
  # Ctrl+C cancels the sign-in (node cleans up Chrome/VNC) without killing this installer.
  trap ':' INT
  rc=0
  if [ "$TTY" = 1 ]; then
    node "$@" </dev/tty || rc=$?
  else
    node "$@" || rc=$?
  fi
  trap - INT
  return "$rc"
}

run_sync() {
  sync_port=$(env_get GEMINI_WEB_PORT); sync_port=${sync_port:-4458}
  sync_key=$(env_get GEMINI_WEB_API_KEY)
  if [ -n "$sync_key" ]; then
    node "$INSTALL_DIR/src/sync.mjs" --config "$CONFIG_FILE" --base-url "http://127.0.0.1:$sync_port/v1" --api-key "$sync_key" "$@" >/dev/null || true
  else
    node "$INSTALL_DIR/src/sync.mjs" --config "$CONFIG_FILE" --base-url "http://127.0.0.1:$sync_port/v1" "$@" >/dev/null || true
  fi
}

# ------------------------------------------------------------------- details & logs

local_addresses() {
  if have hostname && hostname -I >/dev/null 2>&1; then
    hostname -I | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true
  elif have ipconfig; then
    for interface in en0 en1; do ipconfig getifaddr "$interface" 2>/dev/null || true; done
  fi
}

show_details() {
  HOST=$(env_get GEMINI_WEB_HOST); HOST=${HOST:-127.0.0.1}
  PORT=$(env_get GEMINI_WEB_PORT); PORT=${PORT:-4458}
  KEY=$(env_get GEMINI_WEB_API_KEY)
  section "Connect your apps & AI routers (Open WebUI, OpenCode, Jan, Codex...)" "$C_GREEN"
  if is_loopback "$HOST"; then
    row "Base URL" "http://127.0.0.1:$PORT/v1" "(this computer only)"
  else
    row "Base URL" "http://127.0.0.1:$PORT/v1" "(on this machine)"
    for address in $(local_addresses); do row "" "http://$address:$PORT/v1" "(other devices on your network)"; done
  fi
  if [ -n "$KEY" ]; then row "API key" "$KEY"; else row "API key" "none needed" "(type any placeholder if app requires one)"; fi
  row "Models" "gemini-4-hydrogen / gemini-4-neon / gemini-4-auto" "(reasoning: low, medium, high)"
  if summary=$(account_summary_text); then row "Accounts" "$summary"; else row "Accounts" "${C_YELLOW}not signed in yet${C_OFF}"; fi
  row "Usage API" "GET /v1/usage  |  GET /v1/quota  |  GET /v1/accounts"
  say ""
  if ! is_loopback "$HOST"; then
    note "Open TCP port $PORT on firewall only for trusted clients:"
    note "  sudo ufw allow from <client-ip> to any port $PORT proto tcp"
  fi
  note "Stateless media: images & videos return as b64_json / data: URLs; nothing is saved on the proxy."
  note "Settings: $ENV_FILE"
  note "Open this menu anytime: $(menu_command)"
}

# ------------------------------------------------------------------- updates & command

VERSION_FILE="$INSTALL_DIR/.version"
repo_slug() { printf '%s\n' "$REPO_URL" | sed -n 's#^https://github\.com/\([^/]*/[^/]*\)$#\1#p' | sed 's/\.git$//'; }
installed_commit() { [ -f "$VERSION_FILE" ] && sed -n '1s/^\([0-9a-f]\{40\}\).*/\1/p' "$VERSION_FILE"; }
installed_branch() { [ -f "$VERSION_FILE" ] && sed -n '1s/^[0-9a-f]\{40\} \([^ ]*\).*/\1/p' "$VERSION_FILE"; }

latest_commit() {
  slug=$(repo_slug)
  [ -n "$slug" ] || return 0
  body=$(mktemp)
  for branch in "${REPO_BRANCH:-main}" main; do
    code=$(curl -sS --max-time 4 -A gemini-web-proxy-installer -o "$body" -w '%{http_code}' "https://api.github.com/repos/$slug/branches/$branch" 2>/dev/null || true)
    if [ "$code" = 200 ]; then
      sha=$(grep -o '"sha": *"[0-9a-f]\{40\}"' "$body" | head -n 1 | grep -o '[0-9a-f]\{40\}' || true)
      [ -z "$sha" ] || { REPO_BRANCH=$branch; echo "$sha"; }
      break
    fi
    [ "$code" = 404 ] || break
  done
  rm -f "$body"
}

update_mark() { printf '%s[%s!%s]%s' "$C_YELLOW" "$C_RED$C_BOLD" "$C_OFF$C_YELLOW" "$C_OFF"; }

update_state() {
  installed=$(installed_commit || true)
  [ -n "$installed" ] || { echo norecord; return 0; }
  latest=$(latest_commit)
  if [ -z "$latest" ]; then echo unknown
  elif [ "$latest" = "$installed" ]; then echo current
  else echo available; fi
}

write_version() {
  if [ -n "${CLONE_DIR:-}" ] && [ "$SOURCE_DIR" = "$CLONE_DIR" ] && sha=$(git -C "$CLONE_DIR" rev-parse HEAD 2>/dev/null); then
    printf '%s %s\n' "$sha" "$(git -C "$CLONE_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)" >"$VERSION_FILE"
  elif sha=$(git -C "$SOURCE_DIR" rev-parse HEAD 2>/dev/null); then
    printf '%s %s\n' "$sha" "$(git -C "$SOURCE_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)" >"$VERSION_FILE"
  else
    rm -f "$VERSION_FILE"
  fi
}

COMMAND_MARK="# opens the Gemini Web Proxy menu (written by install.sh)"

command_dir() {
  case ":$PATH:" in *":$HOME/.local/bin:"*) echo "$HOME/.local/bin"; return 0 ;; esac
  if [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then echo /usr/local/bin; return 0; fi
  echo "$HOME/.local/bin"
}

command_file() {
  for dir in "$HOME/.local/bin" /usr/local/bin; do
    if [ -f "$dir/$COMMAND_NAME" ] && grep -qF "$COMMAND_MARK" "$dir/$COMMAND_NAME" 2>/dev/null; then echo "$dir/$COMMAND_NAME"; return 0; fi
  done
  return 1
}

install_command() {
  dir=$(command_dir)
  file="$dir/$COMMAND_NAME"
  if [ -e "$file" ] && ! grep -qF "$COMMAND_MARK" "$file" 2>/dev/null; then
    note "$file already exists and is not from this installer; left it alone"
    return 0
  fi
  mkdir -p "$dir" && printf '#!/bin/sh\n%s\nexec sh "%s/install.sh" "$@"\n' "$COMMAND_MARK" "$INSTALL_DIR" >"$file" && chmod 755 "$file" || {
    note "could not write $file; open menu with: sh $INSTALL_DIR/install.sh"
    return 0
  }
  case ":$PATH:" in
    *":$dir:"*) ok "menu command installed: $COMMAND_NAME" ;;
    *) ok "menu command installed: $file"
       note "(add $dir to PATH to run just: $COMMAND_NAME)" ;;
  esac
}

remove_command() { while file=$(command_file); do rm -f "$file"; done; }

menu_command() {
  if file=$(command_file); then
    case ":$PATH:" in *":$(dirname "$file"):"*) echo "$COMMAND_NAME"; return 0 ;; esac
    echo "$file"
  else
    echo "sh $INSTALL_DIR/install.sh"
  fi
}

# ------------------------------------------------------------------- uninstall / logs / doctor

uninstall() {
  stop_service
  rm -f "$PLIST" "$PLIST_OFF" "$UNIT" "$HOME/Library/LaunchAgents/com.vednix.gemini-web-proxy.plist"
  if [ "$SYNC" != 0 ] && [ -f "$INSTALL_DIR/src/sync.mjs" ] && [ -f "$CONFIG_FILE" ]; then
    node "$INSTALL_DIR/src/sync.mjs" --remove --config "$CONFIG_FILE" >/dev/null 2>&1 || true
  fi
  remove_command
  rm -rf "$INSTALL_DIR"
  if [ "$PURGE" = 1 ]; then
    rm -rf "$CONFIG_DIR"
    ok "removed $INSTALL_DIR and $CONFIG_DIR (sessions, accounts, Portable Chrome, settings, log)"
  else
    ok "removed $INSTALL_DIR (sessions, accounts, Portable Chrome & settings kept in $CONFIG_DIR; --purge removes them)"
  fi
}

show_logs() {
  section "Proxy log (last 40 lines)"
  note "$LOG_FILE"
  level=$(env_get GEMINI_WEB_LOG_LEVEL)
  [ -n "$level" ] || case "$(env_get GEMINI_WEB_LOG)" in 0|off|OFF|Off|false|no) level=off ;; esac
  case "$level" in off|OFF|Off) note "log level Off: the proxy writes nothing" ;; errors|ERRORS|Errors) note "log level Errors only: the proxy writes problems and warnings only" ;; esac
  say ""
  if [ -s "$LOG_FILE" ]; then
    tail -n 40 "$LOG_FILE" | sed -E \
      -e "/\[ERROR\]|[Ee]rror|[Ff]ailed|refused/s/^(\[[0-9TZ:.-]+\] )?(.*)\$/\1$C_RED\2$C_OFF/" \
      -e "s/^\[[0-9-]+T([0-9:]{8})[0-9.]*Z\] /$C_DIM\1$C_OFF /" -e 's/^/   /'
  else
    note "no log yet"
  fi
}

run_doctor() {
  [ -f "$INSTALL_DIR/src/doctor.mjs" ] || return 0
  node "$INSTALL_DIR/src/doctor.mjs" || true
  if [ "$TTY" = 1 ] && [ -f "$INSTALL_DIR/src/lib/report.mjs" ] && yesno "Generate a redacted report for a GitHub issue? [y/N] " n; then
    node "$INSTALL_DIR/src/doctor.mjs" --report-only || true
  fi
}

if [ -z "$REPO_BRANCH" ]; then REPO_BRANCH=$(installed_branch || true); [ "$REPO_BRANCH" != main ] || REPO_BRANCH=""; fi

case "$ACTION" in
  uninstall) uninstall; exit 0 ;;
  logs) show_logs; exit 0 ;;
  status) show_details; say ""; run_doctor; exit 0 ;;
esac

# ------------------------------------------------------------------- node check

QUIET_CHECKS=0
if [ "$ACTION" != update ] && [ -f "$INSTALL_DIR/src/proxy.mjs" ] && [ "$ARGC" = 0 ] && [ "$TTY" = 1 ]; then QUIET_CHECKS=1; fi
[ "$QUIET_CHECKS" = 1 ] || { banner; step "1/6" "Node.js & Browser"; }
have node || die "Node.js 22+ is required (https://nodejs.org; on Debian/Ubuntu use NodeSource)"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js 22+ is required (found $(node -v))"
NODE_BIN=$(command -v node)
[ "$QUIET_CHECKS" = 1 ] || ok "Node.js $(node -v)"

# ------------------------------------------------------------------- interactive menu

restart_checked() {
  service_installed || { restart_service; return 0; }
  HOST=$(env_get GEMINI_WEB_HOST); HOST=${HOST:-127.0.0.1}
  PORT=$(env_get GEMINI_WEB_PORT); PORT=${PORT:-4458}
  KEY=$(env_get GEMINI_WEB_API_KEY)
  if service_running; then note "stopping proxy..."; was=restarted; else was=started; fi
  pause_service >/dev/null 2>&1 || true
  free_port
  note "starting proxy..."
  restart_service
  if wait_for_proxy && service_running; then ok "$was: listening on $HOST:$PORT"; else warn "proxy not answering yet; inspect \"Show the end of the log\""; fi
}

back_to_menu() {
  say ""
  ask "  Press Enter to go back to the menu " ""
}

menu_status() {
  account=$(account_summary_text || true)
  port=$(env_get GEMINI_WEB_PORT); port=${port:-4458}
  address=$(env_get GEMINI_WEB_HOST); address=${address:-127.0.0.1}
  row "Accounts" "${account:-${C_YELLOW}not signed in${C_OFF}}"
  row "Address" "$address:$port"
  if HOST=$address wait_once "$port"; then row "Running" "${C_GREEN}yes${C_OFF}"; else row "Running" "${C_YELLOW}no${C_OFF}"; fi
  if autostart_on; then row "At boot" "${C_GREEN}starts automatically${C_OFF}"; else row "At boot" "${C_YELLOW}does not start${C_OFF}"; fi
  case "$UPDATE_STATE" in
    current) row "Version" "${C_GREEN}up to date${C_OFF}" ;;
    available) row "Version" "$(update_mark) ${C_YELLOW}update available: pick 11 to update${C_OFF}" ;;
    norecord) row "Version" "${C_YELLOW}unknown: pick 11 to update once for GitHub version tracking${C_OFF}" ;;
    *) row "Version" "${C_DIM}could not check GitHub updates${C_OFF}" ;;
  esac
  if have node; then
    ram_warn=$(node -e '
      const os = require("os");
      const gb = os.totalmem() / 1073741824;
      const accts = (process.argv[1] || "").split(",").map(s => s.trim()).filter(Boolean).length || 1;
      const max = Math.max(1, Number(process.argv[2]) || (accts > 1 ? 2 : 1));
      const est = +(0.07 + Math.min(max, accts) * 1.05).toFixed(1);
      if (gb < 1.8) process.stdout.write(`Low-end machine detected (${gb.toFixed(1)} GB RAM): Chrome needs ~1 GB RAM (+ swap); even 1 browser may be unstable.`);
      else if (gb < 2.6) process.stdout.write(`Limited RAM detected (${gb.toFixed(1)} GB RAM): keep max-active-browsers=1 and ensure >= 2 GB swap.`);
      else if (max > 1 && est > gb * 0.72) process.stdout.write(`RAM warning: max-active-browsers=${max} (~${est} GB est) is high for ${gb.toFixed(1)} GB RAM; adjust in option 4.`);
    ' "$(env_get GEMINI_WEB_ACCOUNTS)" "$(env_get GEMINI_WEB_MAX_ACTIVE_BROWSERS)" 2>/dev/null || true)
    [ -z "$ram_warn" ] || printf '   %s[!]%s %s%s%s\n' "$C_YELLOW" "$C_OFF" "$C_YELLOW" "$ram_warn" "$C_OFF"
    # Accounts that stall repeatedly (aged profile): suggest a clean-profile re-sign-in.
    degraded=$(node -e '
      fetch(`http://127.0.0.1:${process.argv[1]}/health`, { signal: AbortSignal.timeout(2000) })
        .then((r) => r.json())
        .then((h) => process.stdout.write((h.accounts || []).filter((a) => a.degraded).map((a) => `${a.accountId} (${a.recentStalls} stalls in 30 min)`).join(", ")))
        .catch(() => {});
    ' "$port" 2>/dev/null || true)
    [ -z "$degraded" ] || printf '   %s[!]%s %sStalling account(s): %s. Pick 3 and answer y to "Start from a clean browser profile?"%s\n' "$C_YELLOW" "$C_OFF" "$C_YELLOW" "$degraded" "$C_OFF"
  fi
}

control_proxy() {
  if service_running; then
    section "The proxy is running" "$C_GREEN"
    opt 1 "Restart it" "(picks up new settings, accounts, or cookies)"
    opt 2 "Stop it" "(apps cannot connect until started again)"
    opt 0 "Back"
    ask "Choose [1]: " 1
    case "$REPLY" in
      1) restart_checked ;;
      2) pause_service ;;
      *) return 1 ;;
    esac
  else
    section "The proxy is stopped" "$C_YELLOW"
    opt 1 "Start it"
    opt 0 "Back"
    ask "Choose [1]: " 1
    case "$REPLY" in
      1) restart_checked ;;
      *) return 1 ;;
    esac
  fi
}

INSTALLED=0
[ -f "$INSTALL_DIR/src/proxy.mjs" ] && INSTALLED=1
MODE=install
if [ "$ACTION" = update ]; then MODE=update; fi

if [ "$INSTALLED" = 1 ] && [ "$ACTION" != update ] && [ "$ARGC" = 0 ] && [ "$TTY" = 1 ]; then
  command_file >/dev/null || install_command
  UPDATE_STATE=$(update_state)
  while :; do
    banner
    say "   installed in $INSTALL_DIR"
    menu_status
    section "Use it"
    opt 1 "Show how to connect your apps & AI routers"
    opt 2 "Start, restart or stop the proxy"
    opt 3 "Sign in again" "(Desktop / MobaXterm X11 / headless SSH noVNC)"
    opt 4 "Manage accounts & RAM browser limit" "(multi-user pool, quotas, max-active-browsers)"
    section "Settings"
    opt 5 "Change who can use it" "(this computer / network 0.0.0.0, port, API key)"
    opt 6 "Choose which models your apps see" "(all, fast, thinking, or one by one)"
    opt 7 "Set a system prompt" "(global or per-model)"
    if autostart_on; then opt 8 "Stop starting it at boot"; else opt 8 "Start it automatically at boot"; fi
    opt 13 "Advanced settings" "(email privacy, parallel tabs, stalled replies, fallback, timeouts)"
    section "Problems"
    opt 9 "Diagnose a problem & live quotas"
    opt 10 "Logs" "(view, log level, delete)"
    section "Maintenance"
    if [ "$UPDATE_STATE" = available ]; then
      printf '   %s11)%s Update to the latest version  %s %sa new version is available%s\n' "$C_VIOLET" "$C_OFF" "$(update_mark)" "$C_YELLOW" "$C_OFF"
    else
      opt 11 "Update to the latest version" "(keeps accounts, cookies & settings)"
    fi
    opt 12 "Uninstall"
    say ""
    opt 0 "Quit"
    ask "Choose [1]: " 1
    case "$REPLY" in
      1) show_details ;;
      2) control_proxy || continue ;;
      3) section "Sign in to Google Gemini Web"
         # The running proxy keeps each account's browser profile open: pause it during sign-in.
         was_running=0
         if service_installed && service_running; then was_running=1; note "pausing the proxy while you sign in..."; pause_service >/dev/null 2>&1 || true; fi
         set +e; trap ':' INT; node "$INSTALL_DIR/src/accounts.mjs" --menu-signin </dev/tty; code=$?; trap - INT; set -e
         if [ "$code" = 0 ] || [ "$was_running" = 1 ]; then restart_checked; fi
         continue ;;
      4) set +e; trap ':' INT; node "$INSTALL_DIR/src/accounts.mjs" --interactive </dev/tty; code=$?; trap - INT; set -e
         if [ "$code" = 0 ]; then
           restart_checked
           if [ -f "$CONFIG_FILE" ]; then node "$INSTALL_DIR/src/sync.mjs" --config "$CONFIG_FILE" >/dev/null || true; fi
         fi
         continue ;;
      5) section "Who will use the proxy?"
         CAN_GO_BACK=1; WENT_BACK=0
         settle_settings ask
         CAN_GO_BACK=0
         [ "$WENT_BACK" = 0 ] || continue
         restart_checked
         if [ -f "$CONFIG_FILE" ]; then run_sync; fi
         show_details ;;
      6) section "Which models should your apps see?"
         set +e; node "$INSTALL_DIR/src/choose-models.mjs" </dev/tty; code=$?; set -e
         if [ "$code" = 0 ]; then
           restart_checked
           if [ -f "$CONFIG_FILE" ]; then run_sync; fi
         fi
         continue ;;
      7) section "System prompt"
         set +e; node "$INSTALL_DIR/src/set-system-prompt.mjs" </dev/tty; code=$?; set -e
         if [ "$code" = 0 ]; then restart_checked; fi
         continue ;;
      8) if autostart_on; then
           set_autostart 0 && ok "disabled start at boot (stops when you restart or stop it manually)"
         else
           set_autostart 1 && ok "enabled automatic start at boot"
         fi ;;
      9) run_doctor; show_details ;;
      10) if [ -f "$INSTALL_DIR/src/log-settings.mjs" ]; then
            set +e; node "$INSTALL_DIR/src/log-settings.mjs" --log-file "$LOG_FILE" </dev/tty; code=$?; set -e
            if [ "$code" = 0 ]; then restart_checked; fi
            continue
          else show_logs; fi ;;
      11) if have git; then
            CLONE_UPD=$(mktemp -d)
            step "2/6" "Download"
            if git clone --depth 1 ${REPO_BRANCH:+-b "$REPO_BRANCH"} "$REPO_URL" "$CLONE_UPD" >/dev/null 2>&1 || git clone --depth 1 "$REPO_URL" "$CLONE_UPD" >/dev/null 2>&1; then
              sh "$CLONE_UPD/install.sh" --update </dev/tty
              rm -rf "$CLONE_UPD"
              ask "  Press Enter to open the updated menu " ""
              exec sh "$INSTALL_DIR/install.sh" </dev/tty
            fi
            rm -rf "$CLONE_UPD"
          fi
          MODE=update
          step "1/6" "Node.js & Browser"; ok "Node.js $(node -v)"
          break ;;
      13) if [ -f "$INSTALL_DIR/src/advanced-settings.mjs" ]; then
            set +e; node "$INSTALL_DIR/src/advanced-settings.mjs" </dev/tty; code=$?; set -e
            if [ "$code" = 0 ]; then restart_checked; fi
            continue
          else warn "update first (option 11) to get Advanced settings"; fi ;;
      12) if yesno "Uninstall Gemini Web Proxy? [y/N] " n; then
            if yesno "Also delete accounts, cookies, Portable Chrome & settings? [y/N] " n; then PURGE=1; fi
            uninstall
            exit 0
          fi ;;
      0|q|Q) exit 0 ;;
      *) warn "pick a number from the list" ;;
    esac
    back_to_menu
  done
fi

# ------------------------------------------------------------------- source & install

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
INSTALL_REAL=$(CDPATH= cd -- "$INSTALL_DIR" 2>/dev/null && pwd -P || printf '%s' "$INSTALL_DIR")
if [ -f "$SCRIPT_DIR/src/proxy.mjs" ] && [ "$SCRIPT_DIR" != "$INSTALL_REAL" ] && [ "$MODE" != update ]; then
  SOURCE_DIR=$SCRIPT_DIR
  step "2/6" "Download"
  ok "using code in $SCRIPT_DIR"
else
  have git || die "git is required to download code (apt-get install -y git)"
  CLONE_DIR=$(mktemp -d)
  trap 'rm -rf "$CLONE_DIR"' EXIT
  step "2/6" "Download"
  note "downloading $REPO_URL${REPO_BRANCH:+ (branch $REPO_BRANCH)}..."
  if ! git clone --depth 1 ${REPO_BRANCH:+-b "$REPO_BRANCH"} "$REPO_URL" "$CLONE_DIR" >/dev/null 2>&1; then
    rm -rf "$CLONE_DIR" && mkdir -p "$CLONE_DIR" && git clone --depth 1 "$REPO_URL" "$CLONE_DIR" >/dev/null 2>&1 || die "could not clone $REPO_URL"
  fi
  ok "downloaded latest version"
  SOURCE_DIR=$CLONE_DIR
fi

if [ "$SKIP_CHECK" = 0 ] && [ "$MODE" = install ]; then
  step "3/6" "Can this machine reach Google Gemini?"
  if node "$SOURCE_DIR/src/preflight.mjs" --reach >/dev/null 2>&1; then
    ok "gemini.google.com is reachable over HTTPS"
  else
    warn "could not reach https://gemini.google.com/app right now"
    if [ "$TTY" = 1 ]; then yesno "Install anyway? [y/N] " n || die "nothing installed"
    else die "reachability check failed (pass --skip-check to override)"; fi
  fi
elif [ "$MODE" = update ]; then
  step "3/6" "Can this machine reach Google Gemini?"
  note "skipped on update (use Diagnose in the menu to check)"
fi

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true
for item in src scripts skills packaging docs package.json README.md AGENTS.md CLAUDE.md LICENSE install.sh install.ps1; do
  [ -e "$SOURCE_DIR/$item" ] || continue
  rm -rf "${INSTALL_DIR:?}/$item"
  cp -R "$SOURCE_DIR/$item" "$INSTALL_DIR/$item"
done
chmod 755 "$INSTALL_DIR/install.sh" "$INSTALL_DIR/src"/*.mjs 2>/dev/null || true
write_version
ok "installed in $INSTALL_DIR"
install_command
ensure_browser_ready

step "4/6" "Who will use the proxy?"
if [ "$MODE" = update ]; then settle_settings keep; else settle_settings ask; fi
if is_loopback "$HOST"; then ok "this computer only: 127.0.0.1:$PORT"; else ok "network-accessible: $HOST:$PORT (API key protected)"; fi

step "5/6" "Sign in to Google Gemini Web"
if [ "$FORCE_LOGIN" = 1 ]; then
  sign_in force || warn "not signed in yet"
elif [ "$TTY" = 1 ]; then
  v_extra=""
  [ "$MODE" = update ] && v_extra="$v_extra --update-mode"
  [ "$FORCE_VNC" = 1 ] && v_extra="$v_extra --vnc"
  [ "$FORCE_X11" = 1 ] && v_extra="$v_extra --x11"
  set +e; node "$INSTALL_DIR/src/accounts.mjs" --verify-update $v_extra </dev/tty; vcode=$?; set -e
  [ "$vcode" = 0 ] || warn "sign-in pending"
elif [ "$FORCE_VNC" = 1 ] || [ "$FORCE_X11" = 1 ] || (: </dev/tty) 2>/dev/null; then
  sign_in missing || warn "not signed in yet"
elif ! account_summary_text >/dev/null; then
  # No terminal at all (cloud-init, CI, ssh without -t): a Google sign-in needs a person and
  # would wait forever, so finish the install and say how to sign in later.
  note "no terminal attached: skipped Google sign-in. Later run: $(menu_command) and pick 3 (or rerun with --login --vnc)"
fi
if summary=$(account_summary_text); then ok "signed in: $summary"; else warn "sign-in pending"; fi

step "6/6" "Start"
if [ "$SYNC" = auto ]; then
  SYNC=0
  if have opencode || [ -f "$CONFIG_FILE" ]; then SYNC=1; fi
fi
if [ "$SYNC" = 1 ]; then
  if [ "$DEFAULT" = 1 ]; then
    run_sync --default
  else
    run_sync
  fi
  ok "synced OpenCode config ($CONFIG_FILE)"
else
  note "OpenCode not detected: skipped opencode.json (--sync forces it)"
fi

if [ "$SERVICE" = 1 ]; then
  settle_autostart
  install_service
  if service_installed && wait_for_proxy; then
    if service_running; then ok "proxy service is running"
    else warn "something answers on port $PORT, but it is not the service; run: $(menu_command) --logs"; fi
  elif service_installed; then warn "proxy not answering yet; inspect: $(menu_command) --logs"; fi
else
  note "no background service (--no-service); start manually: $NODE_BIN $INSTALL_DIR/src/proxy.mjs"
fi

show_details
if ! account_summary_text >/dev/null && [ "$TTY" = 1 ]; then
  section "NEXT STEP: sign in to Google Gemini Web" "$C_YELLOW"
  say "  The proxy is ready, but needs a signed-in Google account before answering chats."
  if yesno "  Sign in now? [Y/n] " y; then
    if sign_in force; then restart_checked; fi
  fi
fi

if account_summary_text >/dev/null; then frame=$C_GREEN; else frame=$C_YELLOW; fi
say ""
printf '  %s==================================================================%s\n' "$frame" "$C_OFF"
if account_summary_text >/dev/null; then printf '     %s[ok] All done. Gemini Web Proxy is installed.%s\n' "$C_GREEN" "$C_OFF"
else printf '     %s[!]  Installed, pending Google sign-in.%s\n' "$C_YELLOW" "$C_OFF"; fi
say ""
say "     Manage accounts, models, quotas, settings or uninstall anytime with:"
printf '     %s%s%s\n' "$C_VIOLET$C_BOLD" "$(menu_command)" "$C_OFF"
printf '  %s==================================================================%s\n' "$frame" "$C_OFF"
