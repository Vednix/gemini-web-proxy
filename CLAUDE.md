# CLAUDE.md — Project Guide for AI Assistants

This repository implements **`gemini-web-proxy`**, a zero-dependency Node.js (`>=22`, pure ESM `.mjs`) OpenAI-compatible and OpenCode-compatible local HTTP proxy and MCP media server for Google Gemini Web (`gemini.google.com`).

## Core Architecture & Non-Negotiable Invariants

1. **Zero npm Runtime Dependencies**: Never add third-party packages (`dependencies`) to `package.json`. Everything uses built-in Node 22+ APIs (`node:http`, `node:https`, `node:crypto`, `node:child_process`, global `WebSocket`, `node:test`).
2. **Why `BrowserEngine` Uses Headless Chromium + `processSession` Protobuf**:
   - Legacy `StreamGenerate` silently downgrades Gemini 4 requests (`4 Hydrogen Medium/High`, `4 Neon Low/Medium`) to `3.5 Flash-Lite`.
   - Live Gemini 4 chat/media runs on `https://geminiweb-pa.clients6.google.com/v1/processSession` (Google WebChannel `VER=8`), which validates per-request WAA/BotGuard payloads (`f4`).
   - `src/lib/browser-engine.mjs` keeps one headless Chromium instance open via WebSocket CDP (`src/lib/cdp.mjs`), hooks `XMLHttpRequest` / `fetch` on `RID=rpc` via `Runtime.addBinding('__geminiChunk')`, drives UI selection via real CDP mouse/keyboard events (`_realClickRect` / `ArrowRight`), and decodes binary WebChannel Protobuf frames in `src/lib/proto.mjs`.
3. **Why Direct HTTPS Metadata Calls Use `node:https` with `maxHeaderSize: 131072`**:
   - Node's `fetch` throws `UND_ERR_HEADERS_OVERFLOW` (>16 KB headers) on `gemini.google.com/app`.
   - `src/lib/http.mjs` uses `node:https` with 128 KB headers and domain-scoped cookies to query `otAQ7b` and `jSf9Qc` (`batchexecute`).
4. **Never Bypass Tool-Calling Envelope or Secret Safety**:
   - OpenCode tool-calling runs via `src/lib/emulate.mjs` (`{"status":"continue|done|ask","content":"...","tool_calls":[...]}`) + `src/lib/lenient-json.mjs` + `src/lib/sanitize.mjs`.
   - When tools are active during SSE, buffer assistant JSON behind `: keepalive\n\n` while streaming `reasoning_content` live.
   - Never log, commit, or write raw cookies, `SNlM0e`, `SAPISIDHASH`, or user email addresses (`@gmail.com`) into repo files. Secrets live exclusively in `configDir` with mode `0600`.
   - `GEMINI_WEB_LOG_LEVEL` defaults to `standard` (never log prompts, replies, or tool arguments unless explicitly `full`; `report.mjs` must strip conversation text from log excerpts).
   - `src/mcp-media.mjs` owns `stdout` for JSON-RPC 2.0; all logging must go to `stderr` (`src/lib/log.mjs`).

## File Map

- Entrypoints: `src/proxy.mjs`, `src/login.mjs`, `src/accounts.mjs`, `src/log-settings.mjs`, `src/browser.mjs`, `src/sync.mjs`, `src/doctor.mjs`, `src/preflight.mjs`, `src/choose-models.mjs`, `src/set-system-prompt.mjs`, `src/mcp-media.mjs`
- Libraries (`src/lib/`): `env.mjs`, `load-env.mjs`, `config.mjs`, `log.mjs`, `http.mjs`, `proto.mjs`, `models.mjs`, `model-filter.mjs`, `cdp.mjs`, `portable-chrome.mjs`, `vnc-login.mjs`, `browser-signin.mjs`, `browser-engine.mjs`, `usage-tracker.mjs`, `account-pool.mjs`, `sanitize.mjs`, `lenient-json.mjs`, `system-prompt.mjs`, `emulate.mjs`, `refusal.mjs`, `blank-image.mjs`, `imagegen.mjs`, `videogen.mjs`, `server.mjs`, `mcp.mjs`, `tui.mjs`, `report.mjs`
- Scripts & Tests: `scripts/check-system-prompt.mjs`, `test/*.test.mjs` (offline unit suite), and `test/smoke.mjs` (live end-to-end verification)

## Testing & Multi-Account Invariants

- Offline unit tests (Windows/Linux/macOS): `node --test test/*.test.mjs` (avoid `&&` or `npm test` in restricted Windows PowerShell environments).
- Live smoke tests (requires signed-in session): `node test/smoke.mjs`.
- Multi-account isolation: `accounts/<id>/` stores private `session.json`, `models-cache.json`, `usage.json`, and `browser-profile/`. `AccountPool` enforces `maxActiveBrowsers` LRU hibernation so idle Chromium processes are closed without dropping routes.
- Linux headless compatibility: always pass `--password-store=basic` and `--disable-dev-shm-usage` (plus `--no-sandbox` when `uid === 0`) so CDP cookie hydration does not stall on GNOME Keyring / D-Bus.
