# Changelog

## Unreleased

- **Stalled-turn watchdog, tab recovery & Neon fallback** (2026-11-30):
  - Gemini Web sometimes accepts a prompt, sends the conversation-id frame and then goes silent (seen on `gemini-4-neon` for hours on 2026-11-30, and intermittently on Hydrogen). A content watchdog (`GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS`, default `90000`, `+1s` per 4k prompt chars, doubled for images, off for video) cancels such turns with `503 gemini_no_response` instead of waiting the full 300s.
  - A stalled turn is retried once on a reloaded tab: on `GEMINI_WEB_STALL_FALLBACK` (default `gemini-4-hydrogen`, same `reasoning_effort`) when the stalled model differs, otherwise on the same model. Fallbacks are explicit: `X-Gemini-Fallback-From` header and `gemini_web.fallback_from` (also in the last SSE chunk).
  - After any failed, stalled or cancelled turn the tab clicks Stop and reloads a clean `/app` (previously the stuck reply locked the mode menu and the next request silently ran on the previous model). Model switches are now verified against the mode button and retried once.
  - Streaming responses now report the served model in the final chunk (`gemini_web`).
- **Parallel tabs per account** (`GEMINI_WEB_TABS_PER_ACCOUNT`, default `2`, max `6`): one Chromium per account hosts several Gemini tabs opened on demand, so turns for the same account run in parallel (~0.3 GB RAM per extra tab, included in the RAM advisor). A broken extra tab is closed without restarting the browser.
- **Automatic multi-account pool & summed quotas**: with `GEMINI_WEB_ACCOUNTS` unset the proxy now serves every signed-in account on the one port (previously only `default` unless the variable was written). `GET /health` and `GET /v1/quota` (without `X-Gemini-Account`) report the summed 5h/weekly windows (2 x AI Pro = 4,800 / 96,768) plus a per-account breakdown. Simultaneous requests are spread by in-flight load reserved at routing time.
- **Image aspect ratio actually applied**: `aspect_ratio` now opens Gemini's "Aspect ratio" chip and waits for the menu to settle before picking (previously ignored: a `1:1` request came back 1376x768). Image/video responses add `X-Gemini-Served-Model`.
- **Advanced settings menu** (option 13 in `install.ps1` / `install.sh`, `gemini-web-settings`): `GEMINI_WEB_EXPOSE_EMAIL`, `GEMINI_WEB_TABS_PER_ACCOUNT`, `GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS`, `GEMINI_WEB_STALL_FALLBACK`, `GEMINI_WEB_TIMEOUT_MS`, `GEMINI_WEB_TEMP_CHAT`.
- **Update shows progress**: the session check run by `11) Update` prints one line per account with its result and duration instead of a silent pause. The Windows menu RAM estimate counts auto-pooled accounts and extra tabs.
- **Clean-profile re-sign-in**: menu `3) Sign in again` and the accounts menu offer "Start from a clean browser profile?" (`src/lib/fresh-profile.mjs`; the old profile is restored if sign-in fails). An aged proxy profile answered with 50-78s delays where a fresh sign-in of the same account answered in 3-10s.
- **Agent reliability**: Gemini's own error banners ("Sorry, something went wrong. Please try your request again.", "I seem to be encountering an error...") are retried instead of returned as answers, and a bad reply is corrected up to twice. New `scripts/stress/tool-loop.mjs` multi-turn tool-calling stress runner (2/3 streaming runs passed before the double retry; failures were Gemini banners and slow steps).
- **Video works**: Veo turns default to `gemini-4-hydrogen` (`GEMINI_WEB_VIDEO_CHAT_MODEL`), run in a normal chat, select the video aspect chip, finish from the page, and wait for asynchronous results by reopening the conversation (`GEMINI_WEB_VIDEO_WAIT_MS`, default 10 min). Verified live: direct 1280x720 10s MP4 in 75s, and the delayed path (first stage times out, conversation reopened, MP4 after 183s). Recovery never presses Stop on video turns (it cancels the Veo job). Capacity and transient Gemini banners map to retryable 503s; media banners are retried once. MCP/skill video timeouts raised to 15 min.
- **Fix**: menu option 13 on Windows pointed at a corrupted path and never opened Advanced settings.
- **Degraded-account awareness**: stalls are remembered per account for 30 minutes; routing prefers accounts with fewer recent stalls, the stall retry picks the healthiest alternate, and `/health` reports `recentStalls` / `degraded` (2+ stalls) per account, a hint to re-sign in on a clean profile.
- Chromium now launches on `about:blank` so Gemini loads once, after the interceptor is installed.
- **Citation markers removed**: answers about uploaded images or files no longer carry Gemini's inline `[cite: 1]` / `[cite_start]` markers (a vision reply came back as `Red[cite: 1].`). While streaming, a partial marker at the end of the text is held back so it is never sent and then retracted.
- **Live smoke test fixed**: `test/smoke.mjs` capped requests at 90s, the same as the content watchdog, so a slow Neon turn hit the generic timeout instead of falling back to Hydrogen; it now uses the proxy default (300s). It also expects the 5 MCP tools (`generate_video` included) instead of 4.
- **Menu header** on Windows shows the 5h quota for every pooled account, not only `default`.
- README: warning that Google may restrict accounts used this way, and that recovery takes an appeal and a few days.

- **Canonical Model IDs, `reasoning_effort`, & Enriched `/v1/models` Contract**:
  - Unified unlocked Gemini models to one canonical ID per family (`gemini-4-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`) controlled via `reasoning_effort` (`low`/`medium`/`high`) and OpenCode `variants`, while keeping `-low`/`-medium`/`-high` ID suffixes as request aliases.
  - Added empirical safe context windows (`window`: `500k` for Gemini 4, `128k` for Auto, `105k` live-verified for `3.5 Flash-Lite`), `capabilities`, `architecture`, and `supported_parameters` to `GET /v1/models` and [docs/MODELS.md](docs/MODELS.md).
  - Added `X-Gemini-Served-Model` response headers and silent-downgrade warnings when 5h quota (`0`) causes Gemini Web to serve `3.5 Flash-Lite`.
- **Media Download `403` Fix, Client-Side MCP Saving, & `/v1/images/models` Catalog**:
  - Fixed `Media download failed (... Node HTTP 403)` by trying CDP `Network.loadNetworkResource` + `IO.read` first and supplying live `.googleusercontent.com` cookies from `Storage.getCookies()` + `Referer: https://gemini.google.com/` in Node HTTP fallback.
  - Kept the HTTP proxy 100% stateless on disk while matching `venice-web-proxy` in `gemini-web-mcp` (client workstation saves to `generated-images/` by default or `output_dir`/`output_path`, disable via `GEMINI_WEB_MCP_OUTPUT_DIR=none`), plus added `list_image_models`.
  - Upgraded `GET /v1/images/models` with `generation` and `edit` catalog controls + `nano-banana` aliases matching `venice-web-proxy`.
- **Codex Tooling, System Prompt Modes, Smart Session Verify, RAM Alerts & Account Strategies**:
  - Normalized flattened/Codex `custom` tools (`exec_command`, `apply_patch`), neutralized bare `@Workspace` mentions, added `isGeminiServerExtensionError` retries, and added `prepend`/`fallback`/`override` system prompt modes (`GEMINI_WEB_SYSTEM_PROMPT_MODE`).
  - Enhanced `AccountPool` strategies (`quota-aware` warm-stickiness when `max=1` & idle-first when `max>=2`, `round-robin`, `manual`, all skipping `0`-quota accounts automatically), exposed emails by default (`GEMINI_WEB_EXPOSE_EMAIL=1` default, `0` masks), scaled `recommendMaxActiveBrowsers()` (`1..8`) with low-RAM warnings in menu/doctor, added `browser-profile/` auto-refresh in `login.mjs --verify` + interactive multi-account update prompt (`accounts.mjs --verify-update`), and added [AGENTS.md](AGENTS.md).
- **4-level privacy logging (`GEMINI_WEB_LOG_LEVEL`) and `Logs` submenu (`src/log-settings.mjs`)**:
  - Defaults to `standard` (logs timestamps, model slugs, tool names, and byte/character counts — never raw prompts, replies, or tool arguments).
  - Supports `full`, `errors`, and `off` (silences proxy logging completely while CLI tools keep printing).
  - Added interactive `Logs` submenu (`10) Logs`) in `install.sh` and `install.ps1` plus `gemini-web-logs` to inspect the last 40 lines, change log levels, and clear `proxy.log`, `proxy.log.1`, `debug.log`, and `issue-report.md`.
- **Blank/black image guard (`src/lib/blank-image.mjs`)**: Detects all-black or fully transparent PNGs returned on silent image refusals and responds with HTTP `400 content_policy_violation` (bypass with `GEMINI_WEB_IMAGE_KEEP_REFUSED=1`).
- **Automatic chat retry on refused/corrupted image attachments**: When a multimodal chat turn fails before streaming an answer due to an unreadable or refused attached image, automatically retries up to 2 times without the newest image and inserts an explanatory placeholder note.
- **GitHub Issue templates & system prompt verification**: Added `.github/ISSUE_TEMPLATE/` pointing to `doctor --report-only`, plus `scripts/check-system-prompt.mjs` and `docs/REFERENCE.md`.

## 0.1.0

- Zero-dependency Node.js (`>=22`, ESM) OpenAI-compatible & OpenCode-compatible HTTP proxy for Google Gemini Web (`gemini.google.com`).
- Native WebChannel Protobuf streaming via persistent headless Chromium CDP (`BrowserEngine`), avoiding `StreamGenerate` downgrades to `3.5 Flash-Lite`.
- Dynamic model, tier, and live 5h/7d quota discovery (`otAQ7b` & `jSf9Qc`), OpenCode tool-calling emulation, Vision/PDF attachments, stateless media endpoints, and stdio MCP media server (`gemini-web-mcp`).
- Smart Linux display login (`local-desktop`, MobaXterm `ssh -X`, headless `Xtigervnc + noVNC`), multi-account LRU browser pool (`--accounts`, `--max-active-browsers`), usage tracking (`/v1/usage`), and Gemini-themed one-liner installers (`install.sh`, `install.ps1`).
