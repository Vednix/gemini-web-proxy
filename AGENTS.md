# AGENTS.md — Engineering & Handoff Guide for AI Agents

Comprehensive technical briefing for AI coding agents (**Claude Opus**, **Gemini**, **Codex**, etc.) and contributors picking up **`Vednix/gemini-web-proxy`**.

---

## 1. Mission & Core Architecture

**`gemini-web-proxy`** turns an authenticated **Google Gemini Web** session (`https://gemini.google.com/app`) into a **zero-dependency Node.js (`>= 22`, pure ESM `.mjs`)** OpenAI-compatible HTTP proxy (`http://127.0.0.1:4458/v1`) and stdio MCP media server (`gemini-web-mcp`).

> **Port Selection (`4458`)**: Chosen explicitly to avoid colliding with sister project [`Vednix/venice-web-proxy`](https://github.com/Vednix/venice-web-proxy) on port `3458`. Keep default port `4458`.

### Why It Runs Headless Chromium (`BrowserEngine`) Instead of Legacy `StreamGenerate`
1. Google's legacy `StreamGenerate` HTTP endpoint silently downgrades several Gemini 4 tiers (`4 Hydrogen Medium/High`, `4 Neon Low/Medium`) to **`3.5 Flash-Lite`**.
2. Real Gemini 4 chat, thinking levels, and Imagen/Veo media generation travel over Google WebChannel `VER=8` (`https://geminiweb-pa.clients6.google.com/v1/processSession`), which enforces per-turn **WAA / BotGuard** (`f4`) attestation.
3. `src/lib/browser-engine.mjs` maintains an isolated persistent Chromium process over Node's native WebSocket CDP (`src/lib/cdp.mjs`), hooks `XMLHttpRequest` / `fetch` on `RID=rpc` via `Runtime.addBinding('__geminiChunk')`, drives UI interactions cleanly, decodes binary Protobuf WebChannel frames (`src/lib/proto.mjs`), and parses model/quota discovery (`otAQ7b`, `jSf9Qc`) via `src/lib/http.mjs` (`node:https` with `MAX_HEADER_SIZE = 131072` because `gemini.google.com/app` response headers exceed Node/undici's 16 KB limit and throw `UND_ERR_HEADERS_OVERFLOW`).

---

## 2. Hard Non-Negotiable Invariants

1. **Zero npm runtime dependencies**: `package.json` must remain dependency-free (`node_modules` stays empty). Only Node.js `>= 22` built-ins (`node:http`, `node:https`, `node:crypto`, `node:child_process`, global `WebSocket`, `node:test`).
2. **100% stateless HTTP proxy**:
   - `POST /v1/images/generations`, `POST /v1/images/edits`, and `POST /v1/videos/generations` return all media in memory (`b64_json` or `data:` URLs). Zero generated files are persisted on the proxy server.
   - Any temporary attachment/upload staging under `os.tmpdir()` (`stageMultimodalAttachments` in `src/lib/emulate.mjs`, `stageImageBuffer` in `src/lib/imagegen.mjs`) MUST always clean up in `try/catch` + `finally` on both success and failure.
3. **Client-side `gemini-web-mcp` saving (`generated-images/` by default, matching `venice-web-proxy`)**:
   - `src/mcp-media.mjs` + `src/lib/mcp.mjs` run on the **client/agent workstation**, returning MCP `image` content blocks and saving generated files locally to `./generated-images/` (override via `output_dir`, `output_path`, or set `GEMINI_WEB_MCP_OUTPUT_DIR=none` for pure in-memory blocks). Zero files are saved on the proxy server host.
   - `src/mcp-media.mjs` owns `stdout` strictly for JSON-RPC 2.0; all diagnostics/logs go to `stderr`.
4. **Email & Conversation Privacy**:
   - `/v1/quota` and `/v1/accounts` expose the signed-in Google email by default (`GEMINI_WEB_EXPOSE_EMAIL` defaults to `1`, since proxy access is localhost or API-key protected; set `GEMINI_WEB_EXPOSE_EMAIL=0` to mask as `a***@example.com`).
   - `GEMINI_WEB_LOG_LEVEL` defaults to `standard` (timestamps, slugs, tool names, and lengths — no conversation text unless explicitly set to `full`).
   - Never commit real emails, usernames, LAN IPs, cookies, `SNlM0e`, or tokens anywhere in the repository. Session/auth state stays in `<configDir>` (`%APPDATA%\gemini-web-proxy` / `~/.config/gemini-web-proxy`) at mode `0600`.
5. **Installer Invariants (`install.ps1` & `install.sh`)**:
   - `install.ps1` MUST stay strictly **7-bit ASCII** (Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI), safe under `irm | iex` (no `exit`, no `&&`, `||`, `??`, ternary `? :`, or `"$var:"`), launch detached background proxies via `Win32_Process.Create`, and reset console colors after running Node TUIs (`Invoke-ConsoleNode`).
   - Note: `start-proxy.ps1` and `.version` inside `%LOCALAPPDATA%\gemini-web-proxy` are **generated at install time** by `install.ps1` (`Write-Launcher` / `Copy-Code`) and intentionally not tracked in git.
   - `install.sh` MUST remain **LF-only** POSIX `#!/bin/sh` (`sh -n` clean), reading interactive answers from `/dev/tty`.
6. **Code / Docs / Commits**: English everywhere in repository files, comments, logs, docs, and commits.

---

## 3. Repository Layout

```text
package.json                    Node >=22 ESM package metadata + bin entries (zero dependencies)
install.ps1                     Windows 10/11 installer & interactive control panel (PowerShell 5.1+ safe, ASCII-only)
install.sh                      Linux/macOS installer & menu (POSIX sh, LF-only, systemd/launchd, tigervnc/noVNC)
packaging/                      Service templates (systemd / launchd)
src/
  proxy.mjs                     HTTP server CLI entrypoint (`--account`, `--accounts`, `--port`, `--host`, etc.)
  login.mjs                     Google Sign-In CLI (DBSC-disabled Chrome, Linux Desktop / X11 / noVNC, `--refresh`)
  accounts.mjs                  Account & RAM pool manager (`--interactive`, `--menu-signin`, `--add`, `--remove`, `--list`)
  choose-models.mjs             Model visibility filter (`GEMINI_WEB_MODELS`, `fast`, `thinking`, canonical IDs)
  set-system-prompt.mjs         System prompt & mode manager (`Prepend` / `Fallback` / `Override`)
  log-settings.mjs              Log viewer, level setter (`standard`/`full`/`errors`/`off`), and log cleaner
  sync.mjs                      OpenCode `opencode.json` + MCP registration & drift check
  doctor.mjs                    Live health/quota/RAM diagnostics + privacy-redacted `--report-only`
  preflight.mjs                 System & Gemini HTTPS reachability preflight check
  browser.mjs                   Portable Chrome for Testing manager
  mcp-media.mjs                 Stdio MCP media server entrypoint (`--codex-config`)
  lib/
    load-env.mjs                First import of every entrypoint: loads `<configDir>/env`
    env.mjs                     Env file parser/writer + `0600` secret writers
    config.mjs                  OS paths, port `4458`, defaults, `maskEmail()`, per-account path resolution
    log.mjs                     Timestamped redacted stderr/file logger
    http.mjs                    Allowlisted `node:https` client (`MAX_HEADER_SIZE = 131072`), cookie matching, `otAQ7b` / `jSf9Qc`
    proto.mjs                   WebChannel Protobuf frame parser, incremental text delta & media URL extractor
    models.mjs                  Canonical v2 model catalog (`gemini-4-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`), `reasoning_effort` resolution, `/v1/models` & OpenCode config builders
    model-filter.mjs            Model visibility & OpenCode `variants`/limits drift detection
    cdp.mjs                     Zero-dep Chromium DevTools Protocol client over global `WebSocket`
    portable-chrome.mjs         Portable Chrome downloader & launcher args
    vnc-login.mjs               Headless Linux `Xtigervnc` + `noVNC` session helper (`127.0.0.1` only)
    browser-signin.mjs          Interactive DBSC-safe sign-in (`--disable-features=DeviceBoundSessions,...`) & cookie sync
    browser-engine.mjs          Persistent Chromium page controller (`processSession` hooks, synthetic paste, CDP `Network.loadNetworkResource` media download)
    account-pool.mjs            Multi-account slot scheduler (idle preference when `maxActiveBrowsers > 1`, quota-aware, LRU hibernation)
    usage-tracker.mjs           Per-account usage/token/quota ledger
    sanitize.mjs                NUL byte scrubbing + multimodal token estimator
    lenient-json.mjs            Structural lenient JSON envelope extractor
    system-prompt.mjs           `GEMINI_WEB_SYSTEM_PROMPT(_<MODEL>)` + `GEMINI_WEB_SYSTEM_PROMPT_MODE` resolution
    emulate.mjs                 Tool normalization (`function` + Codex `custom`), envelope prompting, extension-error retry, attachment staging
    refusal.mjs                 Media policy / quota error classifier
    blank-image.mjs             All-black / transparent PNG silent refusal detector
    imagegen.mjs                `/v1/images/models` catalog (`generation` + `edit` controls), generation & edit orchestration
    videogen.mjs                `/v1/videos/models` & Veo video orchestration
    server.mjs                  OpenAI HTTP router, SSE keepalives/streaming, silent-downgrade warning & headers
    mcp.mjs                     Pure JSON-RPC 2.0 MCP dispatcher (`list_image_models`, `list_media_capabilities`, `generate_image`, `edit_image`, `generate_video`)
    tui.mjs                     ANSI menu widgets & exit code `3` (`BACK`)
    report.mjs                  Redacted GitHub issue report generator
docs/
  MODELS.md                     Canonical IDs, measured context windows, silent downgrade rules, tier matrix
  MEDIA.md                      Image/video API, `/v1/images/models` schema, stateless MCP details
  PROTOCOL.md                   Reverse-engineered Gemini WebChannel & `otAQ7b`/`jSf9Qc` internals
  REFERENCE.md                  CLIs, HTTP routes, environment variables
  TROUBLESHOOTING.md            Operational debugging runbook
scripts/
  check-system-prompt.mjs       Live system prompt compliance probe across visible models
test/
  *.test.mjs                    Offline `node:test` unit suite
  smoke.mjs                     Live integration check against running signed-in proxy
```

---

## 4. Architecture & Protocol Pitfalls (Learned from Live Debugging)

1. **Tabs, Accounts & Concurrency (`BrowserEngine` + `GeminiTab` + `AccountPool`)**:
   - One Chromium per Google account (`BrowserEngine`) hosts up to `GEMINI_WEB_TABS_PER_ACCOUNT` (default `2`, max `6`) Gemini tabs (`GeminiTab`). Each tab owns its CDP session, `__geminiChunk` binding, `activeTurn` and FIFO queue and runs one turn at a time; extra tabs are opened on demand (`Target.createTarget`) only when every open tab is busy. `_reserveTab()` increments `tab.pending` synchronously so simultaneous requests spread over tabs. Chromium is kept open (`--headless=new`, launched on `about:blank`) because every `processSession` turn needs fresh WAA/BotGuard (`f4`) attestation from the live page. Verified live 2026-11-30: two tabs of one account generate in parallel.
   - With `GEMINI_WEB_ACCOUNTS` unset, `AccountPool` serves **every account with a saved session** (`discoverSignedInAccountIds()`); `--account` / `GEMINI_WEB_ACCOUNT` pins one; an explicit list restricts. `acquireSlot()` reserves `slot.inflight` at routing time (released on response `close`) and ranks by `slotLoad()` = in-flight / tabs, then highest 5h quota; `0`-quota accounts are skipped. `/health` and `/v1/quota` (no `X-Gemini-Account`) return summed windows via `aggregateQuotas()` / `describePool()` plus a per-account breakdown (no emails on unauthenticated `/health`).
   - **Stalled turns** (2026-11-30): Gemini Web can accept a prompt, emit the conversation-id frame (~1.5s) and then never send content; the page sits on "Stop response". This hit `gemini-4-neon` for hours on both AI Pro accounts **only in the automated Chromium** (the same account answered Neon normally in the user's own Chrome; launch flags, DBSC, CDP `Runtime.enable`, the XHR interceptor, `hl=en` and Temporary Chat were each ruled out), and Hydrogen intermittently with first-content latency swinging 3-65s. Mitigation: content watchdog (`contentWatchdogWindow()`, `GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS` default `90000`) -> `503 gemini_no_response` -> one retry on a reloaded tab, on `GEMINI_WEB_STALL_FALLBACK` (default `gemini-4-hydrogen`, same effort) or the same model (`server.mjs` `runTurnWithImageFallback`). Every failed/stalled/cancelled turn runs `GeminiTab._recoverAfterFailure()` (Stop + fresh `/app`); never click Stop on a just-finished turn (wait `_waitForIdleComposer()` first: clicking the lingering Stop delayed the next reply ~70s). Stalled Neon attempts still consumed 5h quota units.
   - **Update Verification & Low-RAM Safeguards**: `login.mjs --verify` automatically refreshes cookies from `browser-profile/` before marking an account expired, and `accounts.mjs --verify-update` prompts on expired accounts instead of launching Chrome uninvited during `11) Update`. `evaluateHardwareSizing()` in `src/lib/config.mjs` scales `recommendMaxActiveBrowsers()` (`1..8` up to `48+ GB` RAM) and emits yellow warnings in the menu/doctor on low-RAM (`< 1.8 GB` / `< 2.6 GB`) or over-allocated setups.
2. **Media Download `HTTP 403` Root Cause & Fix**:
   - `window.fetch(url, { credentials: 'include' })` from `https://gemini.google.com/` fails CORS on `work.fife.usercontent.google.com`, and `session.json` only stores `.google.com` cookies while media URLs require `.googleusercontent.com` cookies + `Referer: https://gemini.google.com/`.
   - `BrowserEngine.fetchMediaBase64()` now tries **CDP `Network.loadNetworkResource` + `IO.read`** first (runs inside Chromium's network stack with full cookies and no CORS restriction), and in Node HTTP fallback sends **all** live cookies from `Storage.getCookies()` + `Referer: https://gemini.google.com/`.
3. **Codex / Agentic Client Failures & Server-Side Extension Collisions**:
   - OpenAI Responses / Codex clients sometimes send tools flattened (`{ type: 'function', name, parameters }`) or `{ type: 'custom', name }` (`exec_command`, `apply_patch`), which previously caused `activeTools` to collapse to `[]`.
   - `normalizeTools()` in `src/lib/emulate.mjs` normalizes nested `function`, flattened `function`, and `custom` tools uniformly.
   - Without strict negative guidance, Gemini tries its own Google Workspace / Google Drive extensions and fails with `"I encountered an error doing what you asked. Could you try again?"` or `"Não tenho acesso direto ao sistema de arquivos local..."`. `buildToolInstructions()` explicitly forbids built-in Google extensions, `_insertPromptAndSend()` neutralizes bare `@Workspace` / `@Google Drive` tokens with `\u200B`, and `isGeminiServerExtensionError()` triggers automatic retry.
4. **Silent Downgrade to `3.5 Flash-Lite` When 5-Hour Quota = `0`**:
   - When an account's 5-hour window (`jSf9Qc` window `1`) hits `0`, Gemini Web accepts requests for `4 Neon` / `4 Hydrogen` but silently runs **`3.5 Flash-Lite`** (`model_number` / `servedModelLabel`).
   - `server.mjs` surfaces `gemini_web.served_model`, emits `X-Gemini-Served-Model`, and logs a warning whenever a Gemini 4 request is silently served as Flash-Lite.
5. **Large Prompts & System Prompt Framing**:
   - Prompts `> 4000` chars use fast synthetic `ClipboardEvent('paste')` / `execCommand('insertText')` in `_insertPromptAndSend()`, avoiding 100s+ CDP `Input.insertText` loops (`420k` chars inserts in seconds).
   - Gemini treats clean markdown (`### Active Session Rules & Instructions`) much more reliably than XML `<system_instructions>` tags (which it sometimes rejects or ignores as prompt injection).
6. **Installer Re-Run Hang & Color Glitch Fixes (`install.ps1`)**:
   - Never use `Start-Process -Wait` with hidden pipes when launching the background proxy (`Start-Proxy` uses `Win32_Process.Create`).
   - Always call `Invoke-ConsoleNode` / console attribute reset after spawning Node interactive menus on Windows 11 PowerShell so colors don't turn grey on reload.

---

## 5. Open / Next-Agent Verification Checklist

> Session log: 2026-11-30 Claude Opus took over from Gemini Antigravity (conversation `af911977-603f-47a6-ab10-cccf79fa59fd`). Keep this checklist and section 4 current after every round, even short ones.

0a. **Latency is NOT Google load; it is trust of the automated browser/profile (measured 2026-11-30)**: same account, same minutes, same prompt ("Reply only: X", Hydrogen Low, new temporary chat, text inserted + Send clicked from page JS in both cases):
   - User's own Chrome (Claude in Chrome extension, `navigator.webdriver=false`): Fabio 10/10 first content in 2.9-4.0s; isabelly **Neon** 8/8 answered in 4.4-17s.
   - Proxy Chromium, full engine, concurrently: 4.9 / 7 / 39 / 78 / 88 / 104 / 109s and one stall.
   - Minimal-CDP probe (`about:blank` launch, no interceptor/binding; with or without `Runtime.enable` made no difference) in the old proxy profile: 52-78s delays + stalls; in a **freshly signed-in profile** of the same account: one stall, rest 3.2-23s (mostly < 10s). Google asked for a captcha during that fresh sign-in.
   - Ruled out 2026-11-30: resetting the default profile's site data (IndexedDB, Local/Session Storage, Service Worker, caches) while keeping its cookies did NOT help (still 50-72s replies and stalls), so the degradation travels with the signed-in session itself; only a clean-profile re-sign-in fixes it (needs the user: Google shows a captcha).
   - Conclusion: an aged proxy profile degrades (re-sign-in on a clean profile helps a lot -> `signInWithFreshProfile()` offered in menu 3 / accounts menu), but even a fresh automated profile is slower than the user's real Chrome, so some automation/trust signal remains. Not yet isolated: headless vs visible, DBSC disabled, absence of browsing history. isabelly's old profile was swapped for the fresh one (backup in `%APPDATA%\gemini-web-proxy\accounts-backup\`); `default` (Fabio) still runs on its old profile and needs the user to re-sign in with a clean profile (captcha).
0. **Neon in automated Chromium (open)**: still stalls through the proxy after a fresh sign-in (3/3 fell back to Hydrogen). Ruled out on 2026-11-30: thinking-level selection (Neon with and without a level both stall), in-session vs page-load model selection, the XHR interceptor, `Runtime.enable`, DBSC, headless, `hl=en`, Temporary Chat. A minimal-CDP probe got 3/3 Neon answers at ~10:50 and 0/6 at ~11:30 with the identical setup, while the user's own Chrome answered Neon 8/8 meanwhile: availability of Neon to automated sessions varies over time. Keep `GEMINI_WEB_STALL_FALLBACK`. At ~17:45 Neon answered through the proxy again (low: "4 Neon" 45s, high: "4 Neon High" 12s, no fallback), confirming the time-varying availability. Next idea: compare BotGuard/WAA payloads (`req0.1.8.5.1.4`, 2.6 KB) between the user's Chrome and the proxy. Video (`/v1/videos/generations`) defaults to `gemini-4-neon` and its only live attempt timed out at 420s during the stall: verify Veo under Hydrogen when the user okays spending video quota.


0b. **Round 2026-11-30 evening**: live smoke (`GEMINI_WEB_ACCOUNT=isabellyfernandaperon node test/smoke.mjs`) passes 7/7, Neon High included (answered in ~58s and later runs without fallback). It had been failing because it capped requests at 90s (= watchdog) and still counted 4 MCP tools. Gemini's grounding markers (`[cite: 1]`, `[cite_start]`) leaked into vision replies; `decodeStreamFrame()` now strips them (`stripCitationMarkers()`, partial tail held back while streaming). README carries the user-requested account-restriction warning. The user's own Chrome video test (isabelly, prompt "test") finished asynchronously and Gemini notified at 15:04 local; the saved conversation holds a 1280x720 10s `<video>` from `contribution.usercontent.google.com/download`, matching what `waitForConversationVideo()` handles. The user then re-signed in both accounts on clean profiles (~20:59 UTC).
0c. **Where an automated profile loses speed (2026-11-30 night)**:
   - Per-turn phase timings now in every chat log line (`[setup, send, gemini]`), persisted per account in `usage.json` `latencyLog` (stalls included), `/health` `accounts[].latency`, and `node scripts/latency-report.mjs` prints the history next to the profile's age. On the fresh profiles: setup 1.0-1.8s (proxy: fresh chat + model switch), send ~0s, gemini (Send click -> first content) 3.5-9s; 12/12 answered. The user's own Chrome measured 2.9-4.0s earlier.
   - The old isabelly profile (backup) was signed in at 07:01 UTC and already degraded by the afternoon, while its `__Secure-1PSIDTS` kept rotating normally (last 14:36 UTC): degradation builds within hours and is per session (the same account stayed fast in the user's Chrome), not missing cookie rotation. The proxy never re-injects old cookies (session.json hydration only runs when `__Secure-1PSID` is absent).
   - The proxy Chromium openly presents as automated to the page: `navigator.userAgent` contains `HeadlessChrome/158`, `navigator.webdriver === true`, and `screen` is 800x600 while the window is 1280x900 (`--window-size`). The UA rewrite in `extractSessionFromCdp()` only affects Node HTTP calls. BotGuard collects exactly these signals, which fits "fresh session fast, degrades with automated use, re-sign-in resets it". The user then asked for them to be hidden (2026-11-30 night): `src/lib/stealth.mjs` + `AUTOMATION_MASK_FLAGS` / `HEADLESS_SCREEN_FLAG` in `browser-signin.mjs` (`GEMINI_WEB_STEALTH`, default on). Verified live on gemini.google.com: UA `Chrome/158`, `navigator.webdriver === false`, screen 1920x1080, full client hints; same on Linux (Chrome 149). Do NOT replace the per-tab `Emulation.setUserAgentOverride` with a `--user-agent` flag: the flag empties `userAgentData.getHighEntropyValues().fullVersionList`, itself a tell. Gemini registers no service worker, so the per-tab override covers its traffic (dedicated workers inherit it, verified).
   - **Cloning a session to another machine signs it out everywhere** (verified 2026-11-30 23:23 UTC): isabelly's `session.json` copied to the Debian VM came up signed out there, and minutes later the same account was signed out in the Windows proxy too. Never clone sessions between machines; sign in on each machine. Such a revocation used to surface as "Could not switch ... (mode button shows Auto)"; it is now `401 session_signed_out`, the slot is skipped by routing and `/health` shows `signedOut: true`. Menu 3 now checks every session with Google before listing it and pauses the proxy during sign-in (the running proxy holds the profile: clean-profile sign-in failed with `EPERM ... rename browser-profile`).
   - **Gemini chat box limit: 32,000 characters** (measured 2026-12-01, both UIs). Before, longer prompts were silently truncated: Codex lost its latest message and format reminder. Now sent as an attached full-request.txt with essentials + tail inline. Live 250k-char tool-call tests: 3/4 correct (36-159 s); the failure was a slow new-UI start plus two off-format replies. Each turn also widens DevTools timeouts with prompt size, and Inspector.targetCrashed fails a turn at once (503 tab_crashed).
   - **Measured limits (2026-12-01, `docs/MODELS.md`, `scripts/measure-limits.mjs`)**: an attached request is read whole only up to ~100k tokens; above that Gemini searches it (code word / markers / a record found up to 3M tokens, but the two missing marker numbers never named). `context_length` is therefore 100k and `max_output_tokens` 20k. One answer stops at ~24k characters on the new UI and ~65k on the old one, without a completion frame: the proxy ends it after `GEMINI_WEB_OUTPUT_IDLE_MS` with `finish_reason: "length"`. Bugs found while measuring (all fixed, see UI-ADAPTATION.md "Reply-reading pitfalls"): `_dismissOverlays` clicked the attachment's Remove button (text `close`); WebChannel aborts each poll before the proxy's listener read it (now a `responseText` getter hook); one parser for all streams; the old UI's second channel ended turns empty; re-delivered frames duplicated streamed answers; catalogue/quota refresh used stale saved cookies (now the live browser's); the stall fallback resolved to Flash-Lite on a stale catalogue. Neon on the measured account rarely starts on long attached prompts (stall -> Hydrogen fallback; sometimes phase `RESUMABLE`, i.e. finished in the background, not yet handled). The user's opencodex has no `modelContextWindows` for this provider (the venice one does). `GEMINI_WEB_STALL_DUMP=<dir>` dumps raw streams of stalled/empty/timed-out turns.
   - **UI changes: read `docs/UI-ADAPTATION.md` first.** It maps every page touchpoint for both UIs (classic Angular and the 2026-12 Base UI islands), the timing pitfalls on GPU-less machines, the investigation recipe with `scripts/ui-probe/trace-reply.mjs`, and the live checklist. Keep it current with every adaptation; never drop a selector that an older UI still needs.
   - **Gemini new UI rollout (2026-12-01, VM `default` account; isabelly and Windows still on the old UI)**: React/Base UI with StyleX classes (`x9f619 ...`). Mode menu items are `div[role=menuitemradio][data-test-id="bard-mode-option-<id>"]` (no `gem-menu-item`, no `.cdk-overlay-container`); selectors now match by data-test-id/role (commit e39e7c9). Replies: the new UI streams over XHR `geminiweb-pa.clients6.google.com/v1/executeGraphqlStream?...RID=rpc` (WebChannel, same framing as processSession) where each payload is `{subscriptionId, event: {payloadJson}}` and payloadJson is JSON `data.generate` {phase ROUTED|STREAMING|COMPLETED, conversationId c_*, requestId r_*, turn.response {modelResponses[] {textResponse.text = cumulative raw markdown, thoughts/structuredThought, completeness.state}, finalResponse, selectedResponseId rc_*, modelAttributionName "4 Hydrogen", thinkingLevel THINKING_LEVEL_STANDARD|EXTENDED}}. The interceptor matches both URLs and `decodeAnyFrame()` (proto.mjs) dispatches base64 -> decodeStreamFrame, object -> decodeGraphqlFrame. Verified live 2026-12-01 on the new-UI default account: text, markdown/code, SSE, High thinking, tool calls. Still unchecked in the new UI: media (images/video URLs; DOM helpers still look for `model-response`), thoughts content for Neon, and per-turn setup ~6 s (was 1.8 s) worth profiling. Trace tooling idea: hook XHR for executeGraphqlStream and dump raw chunks (the response body of a streaming XHR is not fully retrievable via Network.getResponseBody).
   - **Deploying right after a push**: `install.ps1 -Update` downloads the `main` archive, which GitHub can serve stale for a few minutes (twice it installed the previous commit). Check `%LOCALAPPDATA%\gemini-web-proxy\.version`; to force a commit: `$env:GEMINI_WEB_BRANCH = (git rev-parse HEAD); install.ps1 -Update`.
   - Linux chat verified 2026-11-30 23:34 UTC on the Debian VM after the user's noVNC sign-in (isolated install, port 4499): 4/4 replies, gemini 3.1-6.5s, setup 1.5-2.0s, 1.4 GB of 2.2 GB RAM in use. A/B done 22:38-22:44 UTC on the fresh isabelly profile (port 4460, 4 alternating blocks x 8 turns, Hydrogen Low): visible Chrome median gemini 6.8s / 8.0s (one ~90s stall recovered by the retry), headless 6.5s / 6.8s. No short-term difference, and `navigator.webdriver` is `true` in BOTH modes (visible mode only fixes the UA and screen size), so switching to visible alone neither removes the strongest signal nor speeds up a fresh session. Degradation is cumulative over hours: compare `latency-report.mjs` over the next days to see when it starts.
   - Bug fixed meanwhile: after a cross-account stall retry the handler kept the stalled slot (logs/headers/usage named the wrong account and a corrective retry went back to the stalled account, ending in 503).
0d. **Debian VM (192.168.1.120, SSH key authorized 2026-11-30)**: isolated install in `/root/gwp-installer-test` (own HOME/config/install dirs, port 4499, no service; the VM's existing `~/.config/gemini-web-proxy` and its `venice-web-proxy` service were not touched). `install.sh -y` without any terminal used to block forever in the VNC sign-in; it now skips sign-in with a note. Interactive menu verified over a pty: header + low-RAM warning, 13 (changed tabs to 1 -> written to env), 4 (accounts/RAM), 9 (doctor), 0. When driving it, use `timeout --foreground` (plain `timeout` puts the menu in a background process group and SIGTTIN freezes it). The VM's old saved session (2026-11-29) is logged out, so the live Linux chat test needs a noVNC sign-in by the user (do not copy a Windows session there: the same Google session used from two machines at once is another risk signal). Unset browser/tab limits now follow RAM (`loadConfig`): on this 2.2 GB VM it resolves to 1 browser with 1 tab (verified).

All offline unit tests pass (`node --test test/*.test.mjs`). The following live items remain unverified and should be tackled by the next agent session:

1. **Free-Tier `otAQ7b` & `jSf9Qc` Live Capture**:
   - All live accounts tested so far were **Google AI Pro** (`tierCode: 2`, `2,400` 5h compute units / `48,384` weekly units). Sign into a **Free** Google account and capture exact `otAQ7b` model IDs/locks (`3.5 Flash-Lite`, `4 Hydrogen Low`, Image/Video lock flags) to verify `parseAccountModels` on real Free-tier data.
2. **Veo video generation -- working (verified 2026-11-30)**: `POST /v1/videos/generations` returned a 5.4 MB 1280x720 10s MP4 in 75s. How Veo behaves (observed in the user's Chrome): it may first reply "I'm generating your video... check back later" and later REPLACE that reply inside the saved conversation with a `<video>` whose src is `contribution.usercontent.google.com/download?...` (cookies required; downloaded via CDP). So video turns run in a normal chat (not Temporary Chat), media turns also complete from the page (Veo replies such as "at full capacity" never reached the frame decoder), and `GeminiTab.waitForVideo()` reopens the conversation every 45s until the video appears (`GEMINI_WEB_VIDEO_WAIT_MS`, default 10 min). Capacity replies -> 503 `gemini_capacity`; transient banners ("Sorry, something went wrong", "I'm having a hard time fulfilling your request") are retried once and then -> 503 `gemini_error`. Video conversations stay in the account's Gemini history.
   - MCP verified live 2026-11-30: gemini-web-mcp over stdio (initialize, tools/list, generate_image 1:1) returned an image/jpeg block in 26.7s and saved it in the client output_dir.
   - Delayed path verified live (commit 07a811d): first stage timed out at 120s, the tab left WITHOUT pressing Stop (Stop cancels the Veo job: "You stopped this task"), the conversation was reopened and the 8.8 MB 1280x720 MP4 arrived after 54s more (183s total). The live tab can miss Veo replies entirely ("at full capacity" only showed after reopening), so timed-out video errors carry conversationId and are resolved by reopening.
   - Live 2026-11-30 17:2x: a second video on isabelly got Gemini's error banner twice (retry included) -> 503 gemini_error in 101s (likely that account's daily video allowance after the user's own video). Cross-account stall retry also seen live ("retrying once via account isabellyfernandaperon"); that retry stalled too while isabelly was busy with the video, ending in 503 after 206s. Both paths are covered by test/stall-and-video.test.mjs.
3. **Interactive Linux `install.sh` Smoke Check**: (2026-11-30: `sh -n` clean and `install.sh --help` / `--status` run cleanly under Git Bash POSIX sh with an isolated HOME; the interactive menu, systemd service and Chromium paths still need the Debian VM, which only accepts password SSH -- ask the user to authorize an SSH key)
   - Verify the updated `3) Sign in` (`--menu-signin`), `4) Accounts` numbered deletion, and `0) Back` direct-return flow interactively on Linux (`systemd --user` + SSH/noVNC).
4. **Optional Ecosystem Parity with `venice-web-proxy`**: `skills/gemini/` (SKILL.md + `scripts/gemini_media.py`, stdlib-only: configure/health/quota/models/text-models/chat/generate/edit/video) added 2026-11-30; verified end to end against the live proxy (health/quota/models/text-models and a 1:1 `generate` -> 1024x1024 JPEG by Nano Banana 2.1). Not installed into the user's `~/.codex/skills` (user wanted to decide that). Remaining:
   - `scripts/stress/tool-loop.mjs` (added 2026-11-30) plays an agent loop with list/read/write tools in a temp sandbox. First runs: tool calls were well-formed and the file chain (list -> read -> write with the exact code) worked, but runs failed on Gemini error banners returned as answers (now retried) and on 25-55s steps / stalls from the automated-browser latency (section 4). Re-run after each engine change: `node scripts/stress/tool-loop.mjs --runs 3 --stream`. Latest (2026-11-30 ~17:50, all fixes deployed): 3/4 streaming runs passed; the failing run had already written the correct file and only its final-answer step stalled. Re-run 2026-11-30 22:48 UTC on the fresh profiles (9b879f6 deployed): **3/3 passed** (43-62s per run, no retries or stalls); the slow steps were pure Google wait (`gemini` 12-22s on the larger later prompts) with proxy setup 1.0-2.0s per turn.
5. **Physical macOS Check (`install.sh` + `launchd`)**:
   - Marked untested in `README.md`; remains unverified on Apple Silicon / Intel hardware.
