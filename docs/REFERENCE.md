# Reference — Commands, Endpoints & Environment Variables

## CLI Commands

| Command | Script | Purpose |
| --- | --- | --- |
| `gemini-web-proxy` | `install.sh` / Start menu | Open interactive control panel (`--status`, `--logs`, `--update`, `--uninstall`, `--public`) |
| `gemini-web` | `src/proxy.mjs` | Start OpenAI HTTP proxy (`--account`, `--accounts`, `--strategy`, `--max-active-browsers`, `--port`, `--host`) |
| `gemini-web-login` | `src/login.mjs` | Sign in natively (`Desktop`, `--x11`, `--vnc`, `--refresh`, `--status`, `--export`, `--import`) |
| `gemini-web-accounts` | `src/accounts.mjs` | Interactive & scripted multi-account + RAM limit manager (`--interactive`, `--list`, `--add`, `--refresh`, `--remove`) |
| `gemini-web-settings` | `src/advanced-settings.mjs` | Advanced settings menu (menu option 13): email privacy, parallel tabs, stalled-reply watchdog, fallback model, reply timeout, temporary chats (`--list`, `--set KEY=VALUE`) |
| `gemini-web-logs` | `src/log-settings.mjs` | View log tail, set `GEMINI_WEB_LOG_LEVEL`, or clear log files (`--status`, `--level`, `--clear`) |
| `gemini-web-models` | `src/choose-models.mjs` | Interactive / CLI visibility filter (`--list`, `--select`, `--text`, `--images`, `--videos`, `--all`) |
| `gemini-web-system-prompt` | `src/set-system-prompt.mjs` | Set global or per-model system prompt (`--list`, `--all`, `--model`, `--file`, `--remove`) |
| `gemini-web-sync` | `src/sync.mjs` | Configure OpenCode (`--config`, `--base-url`, `--api-key`, `--default`, `--check`, `--remove`, `--no-mcp`) |
| `gemini-web-doctor` | `src/doctor.mjs` | Diagnose Node, Chrome, cookies, quotas, RAM sizing & OpenCode drift (`--json`, `--report-only`, `--fix`) |
| `gemini-web-preflight` | `src/preflight.mjs` | Check prerequisites (`--reach` checks HTTPS reachability without requiring login) |
| `gemini-web-browser` | `src/browser.mjs` | Install/locate isolated Chrome for Testing (`--status`, `--install`, `--force`, `--path`) |
| `gemini-web-mcp` | `src/mcp-media.mjs` | Run stdio MCP server for client-side image/video saving (`--codex-config`) |

---

## Live Diagnostics & System Prompt Testing

```bash
node src/doctor.mjs --report-only
node scripts/check-system-prompt.mjs --runs 3
```

---

## Environment Variables (`<configDir>/env`)

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_WEB_HOST` | `127.0.0.1` | Bind address (`127.0.0.1` local, `0.0.0.0` LAN / AI routers) |
| `GEMINI_WEB_PORT` | `4458` | TCP listen port |
| `GEMINI_WEB_API_KEY` | _(unset)_ | Bearer / `x-api-key` secret (auto `gw-...` with `--public`) |
| `GEMINI_WEB_API_KEY_FILE` | _(unset)_ | Alternative path to read API key from first line |
| `GEMINI_WEB_ACCOUNT` | `default` | Single active account profile ID |
| `GEMINI_WEB_ACCOUNTS` | _(unset = every signed-in account)_ | Comma-separated pool of accounts served on one port; unset pools all accounts with a saved session |
| `GEMINI_WEB_TABS_PER_ACCOUNT` | `2` | Gemini tabs per account inside one Chromium (parallel turns per account, max `6`, ~0.3 GB RAM per extra tab) |
| `GEMINI_WEB_ACCOUNT_STRATEGY` | `quota-aware` | Routing policy: `quota-aware`, `round-robin`, or `manual` |
| `GEMINI_WEB_MAX_ACTIVE_BROWSERS` | `2` | Max concurrent warm Chromium instances across pool (the menu recommends a value for your RAM) |
| `GEMINI_WEB_BROWSER_IDLE_MS` | `600000` | Auto-hibernate idling browser after milliseconds (`0` disables) |
| `GEMINI_WEB_LOG_LEVEL` | `standard` | `standard` (no message text), `full`, `errors`, or `off` |
| `GEMINI_WEB_LOG_FILE` | _(unset)_ | Optional file path appended alongside stderr (`install.ps1` sets this automatically) |
| `GEMINI_WEB_MODELS` | `all` | Text model filter (`all`, `fast`, `thinking`, `none`, or comma list) |
| `GEMINI_WEB_IMAGE_MODELS` | `all` | Set `none` to hide `gemini-image` |
| `GEMINI_WEB_VIDEO_MODELS` | `all` | Set `none` to hide `gemini-video` |
| `GEMINI_WEB_IMAGE_KEEP_REFUSED` | `0` | Set `1` to bypass blank/all-black PNG refusal filtering |
| `GEMINI_WEB_SYSTEM_PROMPT` | _(unset)_ | Global system prompt (`\n` or `@file`) applied per `GEMINI_WEB_SYSTEM_PROMPT_MODE` |
| `GEMINI_WEB_SYSTEM_PROMPT_<MODEL>` | _(unset)_ | Model-specific system prompt (also supports `_LOW`, `_MEDIUM`, `_HIGH` suffixes) |
| `GEMINI_WEB_SYSTEM_PROMPT_MODE` | `prepend` | How proxy prompts combine with client prompts: `prepend`, `fallback`, or `override` |
| `GEMINI_WEB_MCP` | `on` | Set `off` to skip registering `gemini-web-media` during OpenCode sync |
| `GEMINI_WEB_MCP_BASE_URL` | _(local)_ | Remote proxy `/v1` URL for `gemini-web-mcp` |
| `GEMINI_WEB_MCP_API_KEY` | _(unset)_ | API key for remote `gemini-web-mcp` target |
| `GEMINI_WEB_MCP_OUTPUT_DIR` | `generated-images` | Client folder where `gemini-web-mcp` saves files (set `none` for in-memory only) |
| `GEMINI_WEB_EXPOSE_EMAIL` | `1` | Expose signed-in Google email on `/v1/quota` & `/v1/accounts` (set `0` to mask) |
| `GEMINI_WEB_CONFIG_DIR` | OS default | `%APPDATA%\gemini-web-proxy` (Windows) / `~/.config/gemini-web-proxy` (Unix) |
| `GEMINI_WEB_INSTALL_DIR` | OS default | `%LOCALAPPDATA%\gemini-web-proxy` (Windows) / `~/.local/share/gemini-web-proxy` (Unix) |
| `GEMINI_WEB_CHROME_PATH` | _(auto)_ | Custom Chromium/Chrome binary path |
| `GEMINI_WEB_HEADLESS` | `1` | Set `0` to launch Chrome visibly during proxy turns |
| `GEMINI_WEB_STEALTH` | `1` | Hide automation signals from Gemini: `navigator.webdriver` off, no `HeadlessChrome` in the User-Agent (real client hints kept), 1920x1080 screen in headless. `0` turns it off |
| `GEMINI_WEB_VNC_PUBLIC` | unset | `1` opens the headless noVNC sign-in to the whole network (one-time password in the link, closes after sign-in) without asking; otherwise the sign-in asks, and without a terminal it stays on 127.0.0.1 |
| `GEMINI_WEB_TEMP_CHAT` | `1` | Set `0` to keep chats in Gemini Web sidebar history |
| `GEMINI_WEB_NO_SANDBOX` | `0` | Set `1` to force `--no-sandbox` on Linux |
| `GEMINI_WEB_TIMEOUT_MS` | `300000` | No-new-output timeout per turn, in ms |
| `GEMINI_WEB_MAX_TURN_MS` | `1800000` | Whole-turn limit, in ms |
| `GEMINI_WEB_OUTPUT_IDLE_MS` | `120000` | Silence mid-answer that ends the turn as cut at the output limit, in ms |
| `GEMINI_WEB_STALL_DUMP` | _(off)_ | Directory for raw stream dumps of stalled/empty/timed-out turns |
| `GEMINI_WEB_VIDEO_WAIT_MS` | `600000` | How long to wait for an asynchronous Veo result after Gemini says "check back later" |
| `GEMINI_WEB_VIDEO_CHAT_MODEL` | `gemini-4-hydrogen` | Chat model that drives the video tool |
| `GEMINI_WEB_VIDEO_TEMP_CHAT` | `0` | `1` runs video turns in Temporary Chat (then delayed Veo results cannot be collected) |
| `GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS` | `90000` | Cancel a turn when Gemini sends no reply content in this window (`+1s` per 4k prompt chars, x2 for images, off for video; `0` disables) |
| `GEMINI_WEB_STALL_FALLBACK` | `gemini-4-hydrogen` | Model retried once (same `reasoning_effort`) when the requested one stalls; `off` disables (a stalled model equal to it is retried as-is) |
| `GEMINI_WEB_DEBUG` | `0` | Set `1` for debug logs and `debug.log` |
