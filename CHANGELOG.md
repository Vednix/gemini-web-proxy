# Changelog

## Unreleased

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
