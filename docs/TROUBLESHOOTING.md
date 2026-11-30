# Troubleshooting

## 1. "Google session expired (redirected to Sign-In)"
Your `__Secure-1PSID` / `__Secure-OSID` cookies expired or rotated out of the HTTP snapshot.
1. First try headless refresh from the saved Chrome profile:
   ```bash
   node src/login.mjs --refresh
   ```
2. If that redirects to Sign-In, re-authenticate interactively:
   ```bash
   node src/login.mjs
   ```

## 2. Cookies Invalidated After Sign-In on Windows (DBSC / TPM Binding)
Modern Chromium builds enable **Device Bound Session Credentials (DBSC)**, binding Google auth cookies to machine TPM keys. `gemini-web-proxy` passes:
```text
--disable-features=DeviceBoundSessions,BoundSessionCredentials,EnableBoundSessionCredentials
```
Always use `node src/login.mjs` rather than copying cookies manually from your daily Chrome profile so the isolated profile starts with DBSC disabled.

## 3. Linux Desktop vs SSH (`MobaXterm` X11 vs Headless `noVNC`)
`gemini-web-login` inspects `$DISPLAY`, `$WAYLAND_DISPLAY`, and `$SSH_CONNECTION` automatically:
1. Ensure dependencies & TigerVNC/noVNC are installed on Debian/Ubuntu:
   ```bash
   ./install.sh --install-deps --portable-chrome
   ```
2. **Linux Desktop** (`DISPLAY` without SSH): opens Chrome directly with no prompts.
3. **MobaXterm / `ssh -X`** (`DISPLAY` over SSH): offers X11 directly (`--x11`) or VNC (`--vnc`).
4. **PuTTY / OpenSSH without X11**: starts localhost-only `Xtigervnc` + browser `noVNC` automatically (`127.0.0.1:5999` & `127.0.0.1:6080`):
   ```bash
   ssh -L 5999:127.0.0.1:5999 -L 6080:127.0.0.1:6080 user@server
   # Open http://localhost:6080/vnc.html?autoconnect=true in your browser
   ```
   Sign in, wait for Gemini `/app`, then close Chrome or press `ENTER`.

## 4. Chromium Crashes or Hangs on Linux (`--no-sandbox` / `--password-store=basic`)
- `src/lib/browser-signin.mjs` automatically appends `--disable-dev-shm-usage`, `--password-store=basic` (prevents 20s D-Bus/GNOME Keyring stalls during CDP cookie hydration), and `--no-sandbox` when `process.getuid() === 0`.
- If running unprivileged inside a restrictive container without user namespaces, set:
  ```bash
  export GEMINI_WEB_NO_SANDBOX=1
  ```

## 5. `Model "gemini-4-carbon" is locked` (HTTP 403)
**Gemini 4 Carbon** requires **Google AI Ultra**. On **Google AI Pro**, unlocked models are `gemini-4-auto`, `gemini-4-hydrogen` (`reasoning_effort`: `low`/`medium`/`high`), and `gemini-4-neon` (`reasoning_effort`: `low`/`medium`/`high`). Run `node src/doctor.mjs` to inspect what your account currently unlocks.

If Gemini silently returns `3.5 Flash-Lite` (`X-Gemini-Served-Model: 3.5 Flash-Lite`) when you requested `gemini-4-neon` or `gemini-4-hydrogen`, check `GET /v1/quota` — Google routes requests to `3.5 Flash-Lite` once an account's 5-hour quota (`remaining = 0`) is depleted.

## 6. Slow / Hanging First Turn or Promo Overlays
- On first startup, `BrowserEngine` takes ~2 seconds to boot headless Chromium and wait for `/app?hl=en`.
- Occasionally Gemini Web opens a `"The Periodic Table of Gemini"` promo overlay when clicking the mode picker; `BrowserEngine` automatically dismisses it with `Escape` and retries cleanly.
- To watch Chromium visibly during debugging:
  ```bash
  GEMINI_WEB_HEADLESS=0 GEMINI_WEB_DEBUG=1 node src/proxy.mjs
  ```

## 7. Image Generation Returns HTTP `400 content_policy_violation` or `429 usage_limit_exceeded`
- `400 content_policy_violation`: Gemini's safety filter refused NSFW, graphic, real-person, or restricted content. Read `error.gemini_message` for the exact reason.
- `429 usage_limit_exceeded`: Check `GET /v1/quota` to see remaining 5-hour / 7-day units and exact `resetAt` UTC timestamp.

## 8. Cross-OS `--import` Revoked by Google
Google validates OS/network consistency for session cookies. Importing a Windows `session-bundle.json` onto a Linux VPS can trigger immediate server-side revocation (`Sign in`, empty `SNlM0e`). Always perform initial sign-in natively on the Linux server using desktop mode, MobaXterm (`--x11`), or `noVNC` (`--vnc`).

## 9. Privacy Logs & Filing a Bug Report
- By default (`GEMINI_WEB_LOG_LEVEL=standard`), logs record timestamps, model IDs, tool names, and byte/character counts **without** conversation text.
- Use menu option `10) Logs` (or `node src/log-settings.mjs`) to view logs, switch levels (`standard` / `full` / `errors` / `off`), or delete `proxy.log`, `debug.log`, and `issue-report.md`.
- Run `node src/doctor.mjs --report-only` (or answer **y** inside menu `9) Diagnose a problem`) to generate a privacy-scrubbed report safe to paste into GitHub issues.

## Slow first replies (30-100s) or replies that never start

Measured on 2026-11-30: the same Google account answered in ~3s in a normal Chrome while the proxy's Chromium took 40-110s or stalled. The proxy now cancels a turn that sends no content within `GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS` (90s) and retries it once (on `GEMINI_WEB_STALL_FALLBACK` for Neon), but the lasting fix is a clean profile: an aged proxy profile was much slower than a fresh sign-in of the same account. Use menu `3) Sign in again` (or `4) Manage accounts` -> sign in) and answer **y** to "Start from a clean browser profile?". The old profile is kept until the new sign-in succeeds. Google may show a captcha; solve it in the sign-in window.

