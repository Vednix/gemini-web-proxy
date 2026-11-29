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

## 3. Linux Headless Server Has No `DISPLAY` (`Xvnc` Sign-In)
On a Debian/Ubuntu VPS without X11/Wayland:
1. Ensure dependencies & TigerVNC are installed:
   ```bash
   ./install.sh --install-deps --portable-chrome
   ```
2. Run `node src/login.mjs --vnc` (or plain `node src/login.mjs`, which auto-detects headless Linux).
3. Forward the localhost-only VNC port over SSH from your workstation:
   ```bash
   ssh -L 5999:127.0.0.1:5999 user@server
   ```
4. Connect a VNC client to `localhost:5999`, finish Google login inside Chrome, and close Chrome (or press `ENTER` in the SSH console). Stage 2 extracts cookies headlessly and tears down `Xtigervnc`.

## 4. Chromium Crashes on Linux Containers / Root (`--no-sandbox` / `/dev/shm`)
- `src/lib/browser-signin.mjs` automatically appends `--disable-dev-shm-usage` on Linux and `--no-sandbox` when `process.getuid() === 0`.
- If running unprivileged inside a restrictive container without user namespaces, set:
  ```bash
  export GEMINI_WEB_NO_SANDBOX=1
  ```

## 5. `Model "gemini-4-carbon-high" is locked` (HTTP 403)
**Gemini 4 Carbon** requires **Google AI Ultra**. On **Google AI Pro**, unlocked models are `gemini-4-auto`, `gemini-4-hydrogen-{low,medium,high}`, and `gemini-4-neon-{low,medium,high}`. Run `node src/doctor.mjs` to inspect what your account currently unlocks.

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
