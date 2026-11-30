# Changelog

## Unreleased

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
