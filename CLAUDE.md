# CLAUDE.md — Project Guide for AI Assistants

> **Full Engineering Handoff**: See [AGENTS.md](AGENTS.md) for the complete architecture reference, protocol pitfalls, Windows/Linux installer rules, live measurements, and the open verification checklist (`Free`-tier `otAQ7b`, live `Veo` video run, interactive Linux VM test).

This repository implements **`gemini-web-proxy`**, a zero-dependency Node.js (`>=22`, pure ESM `.mjs`) OpenAI-compatible and OpenCode-compatible local HTTP proxy and stdio MCP media server for Google Gemini Web (`gemini.google.com`).

## Core Architecture & Non-Negotiable Invariants

1. **Zero npm Runtime Dependencies**: Never add third-party packages (`dependencies`) to `package.json`. Everything uses built-in Node 22+ APIs (`node:http`, `node:https`, `node:crypto`, `node:child_process`, global `WebSocket`, `node:test`).
2. **Why `BrowserEngine` Uses Headless Chromium + `processSession` Protobuf**:
   - Legacy `StreamGenerate` silently downgrades Gemini 4 requests (`4 Hydrogen Medium/High`, `4 Neon Low/Medium`) to `3.5 Flash-Lite`.
   - Live Gemini 4 chat/media runs on `https://geminiweb-pa.clients6.google.com/v1/processSession` (Google WebChannel `VER=8`), which validates per-request WAA/BotGuard payloads (`f4`).
   - `src/lib/browser-engine.mjs` keeps one headless Chromium instance open via WebSocket CDP (`src/lib/cdp.mjs`), hooks `XMLHttpRequest` / `fetch` on `RID=rpc` via `Runtime.addBinding('__geminiChunk')`, drives UI selection via real CDP mouse/keyboard events, uses fast synthetic paste for prompts `> 4000` chars, downloads generated media via CDP `Network.loadNetworkResource` (or `Storage.getCookies()` + `Referer` fallback to prevent HTTP `403` on `.googleusercontent.com`), and decodes binary WebChannel Protobuf frames in `src/lib/proto.mjs`.
3. **Why Direct HTTPS Metadata Calls Use `node:https` with `maxHeaderSize: 131072`**:
   - Node's `fetch` throws `UND_ERR_HEADERS_OVERFLOW` (>16 KB headers) on `gemini.google.com/app`.
   - `src/lib/http.mjs` uses `node:https` with 128 KB headers and domain-scoped cookies to query `otAQ7b` and `jSf9Qc` (`batchexecute`).
4. **Canonical Model IDs & Empirical Context Limits (`src/lib/models.mjs`, `docs/MODELS.md`)**:
   - One canonical ID per family (`gemini-4-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`) with `reasoning_effort` (`low`/`medium`/`high`) and OpenCode `variants` (legacy `-low`/`-medium`/`-high` suffixes remain valid aliases).
   - Safe advertised `context_length` (`window`) is `500_000` for Gemini 4, `128_000` for Auto, and `105_000` for `3.5 Flash-Lite`.
   - Warn when a depleted 5h quota (`remaining=0`) causes Gemini Web to silently serve `3.5 Flash-Lite` (`X-Gemini-Served-Model`).
5. **100% Stateless Proxy Media, Client-Side MCP Saving & Safety**:
   - HTTP `/v1/images/*` and `/v1/videos/*` return `b64_json` / `data:` URLs in memory only (zero media stored on proxy host); `os.tmpdir()` upload staging always cleans up in `finally` / `try/catch`.
   - `gemini-web-mcp` runs on the client workstation, returns MCP `image` content blocks, and saves files locally into `./generated-images/` (matching `venice-web-proxy`, override with `output_dir`/`output_path` or disable via `GEMINI_WEB_MCP_OUTPUT_DIR=none`), owning `stdout` strictly for JSON-RPC 2.0.
   - `src/lib/emulate.mjs` normalizes nested `function`, flattened Responses `function`, and Codex `custom` tools (`exec_command`, `apply_patch`), uses `### Active Session Rules & Instructions` (with `prepend`/`fallback`/`override` system prompt modes), prevents Google Workspace extension errors (`isGeminiServerExtensionError` + `@Workspace` `\u200B` neutralization), and exposes account emails on `/v1/quota` & `/v1/accounts` by default (set `GEMINI_WEB_EXPOSE_EMAIL=0` to mask).
   - `evaluateHardwareSizing()` (`src/lib/config.mjs`), `login.mjs --verify` (`browser-profile/` auto-refresh fallback), and `accounts.mjs --verify-update` prevent unwanted sign-in popups on updates and alert on low-RAM (`< 1.8 GB`) or over-allocated `max-active-browsers`.
   - `install.ps1` must stay 7-bit ASCII & PowerShell 5.1 safe (`start-proxy.ps1` and `.version` are generated at install time by `install.ps1`). `install.sh` must stay LF-only POSIX sh.

## File Map

- Entrypoints: `src/proxy.mjs`, `src/login.mjs`, `src/accounts.mjs`, `src/log-settings.mjs`, `src/browser.mjs`, `src/sync.mjs`, `src/doctor.mjs`, `src/preflight.mjs`, `src/choose-models.mjs`, `src/set-system-prompt.mjs`, `src/mcp-media.mjs`
- Libraries (`src/lib/`): `env.mjs`, `load-env.mjs`, `config.mjs`, `log.mjs`, `http.mjs`, `proto.mjs`, `models.mjs`, `model-filter.mjs`, `cdp.mjs`, `portable-chrome.mjs`, `vnc-login.mjs`, `browser-signin.mjs`, `browser-engine.mjs`, `usage-tracker.mjs`, `account-pool.mjs`, `sanitize.mjs`, `lenient-json.mjs`, `system-prompt.mjs`, `emulate.mjs`, `refusal.mjs`, `blank-image.mjs`, `imagegen.mjs`, `videogen.mjs`, `server.mjs`, `mcp.mjs`, `tui.mjs`, `report.mjs`
- Scripts & Tests: `scripts/check-system-prompt.mjs`, `test/*.test.mjs` (offline unit suite), and `test/smoke.mjs` (live end-to-end verification)

## Testing & Multi-Account Invariants

- Offline unit tests (Windows/Linux/macOS): `node --test test/*.test.mjs` (avoid `&&` or `npm test` in restricted Windows PowerShell environments).
- Live smoke tests (requires signed-in session): `node test/smoke.mjs`.
- Multi-account isolation: `accounts/<id>/` stores private `session.json`, `models-cache.json`, `usage.json`, and `browser-profile/`. `AccountPool` enforces `maxActiveBrowsers` LRU hibernation so idle Chromium processes are closed without dropping routes.
- Linux headless compatibility: always pass `--password-store=basic` and `--disable-dev-shm-usage` (plus `--no-sandbox` when `uid === 0`) so CDP cookie hydration does not stall on GNOME Keyring / D-Bus.
