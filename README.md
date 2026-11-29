# gemini-web-proxy

Zero-dependency OpenAI-compatible and OpenCode-compatible HTTP proxy + MCP media server for **Google Gemini Web** (`gemini.google.com`).

Unlock whatever Gemini Web tier your signed-in Google account holds — including **Free / Standard**, **Google AI Plus**, **Google AI Pro** (**Gemini 4 Hydrogen** and **Gemini 4 Neon** with **Low / Medium / High** thinking levels), and **Google AI Ultra** (**Gemini 4 Carbon**) — and expose it locally for OpenAI SDKs, **OpenCode**, and **Codex CLI**.

---

## Platform Support Status

| Platform | Status | Notes |
| --- | --- | --- |
| **Windows 10 / 11 (x64)** | Tested & Verified | End-to-end verified (live SSE streaming, thinking tokens, tool-calling, Vision, Image generation, MCP stdio server). |
| **Linux (Debian / Ubuntu — Desktop & Headless Server)** | Supported (pending live Debian VM verification) | Supports Portable Chrome for Testing, `--disable-dev-shm-usage`, `--no-sandbox` (when root), and SSH `Xtigervnc` / `Xvfb + x11vnc` interactive sign-in. |
| **macOS (Apple Silicon & Intel)** | ⚠️ **Not yet tested on macOS hardware** | Portable Chrome (`mac-arm64` / `mac-x64`), XDG paths, and `launchd` `.plist` are implemented but unverified on physical macOS. Feedback & PRs welcome. |

---

## Features

- **Zero Runtime Dependencies**: Pure Node.js (`>= 22.0.0`, ESM `.mjs`), no ChromeDriver, Selenium, Playwright, Puppeteer, or external npm packages.
- **Dynamic Account & Tier Discovery**: Queries `otAQ7b` and `jSf9Qc` over `node:https` (`maxHeaderSize: 131072`) to detect unlocked models, thinking levels, media tools, and live 5-hour / 7-day rolling quotas (`GET /v1/quota`).
- **Real Gemini 4 Execution (`processSession`)**: Uses a single persistent headless Chromium instance over Node's native WebSocket CDP to preserve WAA/BotGuard session integrity and stream binary WebChannel Protobuf frames in real time — avoiding the legacy `StreamGenerate` silent downgrade to `3.5 Flash-Lite`.
- **Reasoning / Thinking Control**: Exposes explicit `-low`, `-medium`, and `-high` model slugs plus OpenAI `reasoning_effort`, streaming `delta.reasoning_content` live over SSE.
- **OpenCode Tool-Calling Emulation**: JSON envelope (`status`, `content`, `tool_calls`) with Code-Mode wrapper filtering, history re-serialization, final-turn reminders, lenient JSON repair, JSON Schema validation, and automatic single-turn retry.
- **Multimodal Vision & Document Uploads**: Stages OpenAI `image_url` (base64 PNG/JPEG/WebP) and `file` / `input_file` (PDFs/documents) cleanly into Gemini's composer uploader.
- **Image & Video Generation + Media Refusal Handling**: OpenAI `/v1/images/generations`, `/v1/images/edits`, `/v1/images/models`, `/v1/videos/generations`, `/v1/videos/models`, and `/v1/media/:id` with structured OpenAI error codes for policy refusals (`400 content_policy_violation`) and quota exhaustion (`429 usage_limit_exceeded`).
- **Built-in MCP Media Server**: `gemini-web-mcp` exposes `generate_image`, `edit_image`, `generate_video`, and `list_media_capabilities` over `stdio` JSON-RPC 2.0.
- **Portable Chrome & Headless Linux `Xvnc` Login**: Automatically downloads isolated Chrome for Testing (`gemini-web-browser --install`) and spins up a localhost-only `Xtigervnc` / `Xvfb + x11vnc` + optional `noVNC` display over SSH when running without `DISPLAY`.

---

## Hardware Requirements (Estimated & Measured)

Measured baseline on Windows 11 x64 (`Node v24.16.0` + headless Chromium on `gemini.google.com/app`):
- **Node.js proxy RSS**: ~65 MB
- **Headless Chromium process tree**: ~843 MB
- **Total active idle RAM**: **~908 MB**
- **Browser profile on SSD (`browser-profile/`)**: ~325 MB (varies with cache growth)
- **Portable Chrome binary (`chromium/`, if installed)**: ~350–450 MB unpacked

| Tier | CPU | RAM | Free SSD Space | Intended Use |
| --- | --- | --- | --- | --- |
| **Minimum** | 2 vCPU (x86_64 or Windows x64) | 2 GB RAM (+ 2 GB swap recommended on Linux VPS) | 2 GB free | Single-turn chat, lightweight OpenCode sessions, headless Linux VM with system or portable Chrome |
| **Recommended** | 2–4 vCPU cores | 4 GB+ RAM | 4 GB+ free | Sustained `Neon High` reasoning, concurrent tool-calling retries, multimodal PDFs, and image/video caching |

> **Note**: Linux servers running Docker/LXC containers often mount `/dev/shm` at 64 MB; the proxy automatically passes `--disable-dev-shm-usage` on Linux to prevent Chromium tab crashes.

---

## Quickstart

### 1. Windows (PowerShell)

```powershell
git clone https://github.com/Vednix/gemini-web-proxy.git
cd gemini-web-proxy
.\install.ps1
# Or auto-download Portable Chrome if Chrome/Edge isn't installed:
.\install.ps1 -PortableChrome
```

Start the proxy server:

```powershell
node src/proxy.mjs
```

### 2. Linux Desktop (Debian / Ubuntu)

```bash
git clone https://github.com/Vednix/gemini-web-proxy.git
cd gemini-web-proxy
./install.sh
node src/proxy.mjs
```

### 3. Headless Linux Server (Debian / Ubuntu SSH — No GUI)

`install.sh --install-deps --portable-chrome` installs headless Chromium shared libraries + `tigervnc-standalone-server` and downloads isolated Chrome for Testing:

```bash
git clone https://github.com/Vednix/gemini-web-proxy.git
cd gemini-web-proxy
./install.sh --install-deps --portable-chrome
```

`gemini-web-login` automatically detects missing `DISPLAY` on Linux and starts a localhost-only VNC session (`127.0.0.1:5999`). From your local laptop, create an SSH tunnel and sign in once:

```bash
ssh -L 5999:127.0.0.1:5999 user@your-server-ip
```

Connect your VNC viewer to `localhost:5999`, sign into `https://gemini.google.com/app`, and close the Chrome window. The VNC server shuts down automatically and the proxy runs purely headless (`--headless=new`) from then on.

Alternatively, you can sign in on another machine and transfer a portable session bundle:

```bash
# On local signed-in machine:
node src/login.mjs --export session-bundle.json

# On headless server:
node src/login.mjs --import session-bundle.json
```

> Note: Sending full interactive chat via `BrowserEngine` requires either the signed-in `browser-profile/` or a one-time VNC login so Chromium holds first-party WAA/BotGuard state.

### 4. macOS (Untested)

```bash
./install.sh --portable-chrome
node src/proxy.mjs
```

> ⚠️ **Untested on macOS**: macOS execution has not yet been verified on Apple hardware.

---

## CLI Reference

| Command / Script | Description |
| --- | --- |
| `node src/proxy.mjs` (`gemini-web`) | Start OpenAI-compatible HTTP proxy on `127.0.0.1:3458` |
| `node src/login.mjs` (`gemini-web-login`) | Sign into Google Gemini Web (`--vnc`, `--vnc-port N`, `--refresh`, `--status`, `--export <file>`, `--import <file>`) |
| `node src/browser.mjs` (`gemini-web-browser`) | Manage isolated Portable Chrome (`--status`, `--install`, `--force`, `--path`) |
| `node src/sync.mjs` (`gemini-web-sync`) | Sync unlocked models + `gemini-web-media` MCP into OpenCode (`--refresh`, `--all`, `--no-mcp`, `--dry-run`, `--check`) |
| `node src/doctor.mjs` (`gemini-web-doctor`) | Inspect Node, Chrome, cookies, tier, live quotas, OpenCode drift, and proxy `/health` |
| `node src/preflight.mjs` (`gemini-web-preflight`) | Verify runtime prerequisites and live account reachability (exits non-zero on failure) |
| `node src/choose-models.mjs` (`gemini-web-models`) | Filter which unlocked models are exposed (`--list`, `--select a,b`, `--all`) |
| `node src/set-system-prompt.mjs` (`gemini-web-system-prompt`) | Persist a custom global system prompt (`--show`, `--set <text>`, `--file <path>`, `--clear`) |
| `node src/mcp-media.mjs` (`gemini-web-mcp`) | Run stdio MCP server for image/video tools (`--codex-config`) |

---

## HTTP API Endpoints

- `GET /health` — Service health, tier, unlocked model count, enabled media tools, and cached quota summary
- `GET /v1/quota` — Refreshes and returns live 5-hour and 7-day rolling usage quotas (`fiveHour`, `weekly`)
- `GET /v1/models` — OpenAI model list filtered to unlocked models (`?refresh=1`, `?all=1`)
- `POST /v1/chat/completions` — OpenAI chat completions (SSE & non-streaming, `reasoning_content`, `reasoning_effort`, tool-calling, images, PDFs)
- `GET /v1/images/models` — Supported image capabilities & aspect ratios
- `POST /v1/images/generations` — Generate images (`b64_json` / local URL)
- `POST /v1/images/edits` — Edit images (JSON base64 or `multipart/form-data`)
- `GET /v1/videos/models` — Supported video capabilities & aspect ratios
- `POST /v1/videos/generations` — Generate videos (`mp4`, text-to-video & reference-image-to-video)
- `GET /v1/media/:id` — Retrieve generated images/videos stored in local media cache

---

## Environment Variables

Optional configuration can be stored in `<configDir>/env` (`%APPDATA%\gemini-web-proxy\env` on Windows, `~/.config/gemini-web-proxy/env` on Linux/macOS):

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_WEB_HOST` | `127.0.0.1` | Bind host for HTTP proxy |
| `GEMINI_WEB_PORT` | `3458` | Bind port for HTTP proxy |
| `GEMINI_WEB_API_KEY` | _(unset)_ | Optional Bearer / `x-api-key` secret verified in constant time |
| `GEMINI_WEB_CONFIG_DIR` | OS default | Override config, session, profile, and Portable Chrome directory |
| `GEMINI_WEB_CHROME_PATH` | _(auto)_ | Explicit Chrome/Chromium/Edge binary path |
| `GEMINI_WEB_HEADLESS` | `1` | Set `0` to launch Chromium visibly for debugging |
| `GEMINI_WEB_TEMP_CHAT` | `1` | Set `0` to persist API turns in Gemini Web chat history |
| `GEMINI_WEB_NO_SANDBOX` | `0` | Set `1` to add `--no-sandbox` on Linux (auto-enabled when running as root) |
| `GEMINI_WEB_TIMEOUT_MS` | `300000` | Default per-turn generation timeout in milliseconds |
| `GEMINI_WEB_DEBUG` | `0` | Set `1` for verbose redacted stderr logging |

---

## Further Reading

- [Models, Account Tiers & Quotas](docs/MODELS.md)
- [Image, Video, MCP & Refusal Behavior](docs/MEDIA.md)
- [Wire Protocol Specification](docs/PROTOCOL.md)
- [Troubleshooting Guide](docs/TROUBLESHOOTING.md)

## License

MIT — see [LICENSE](LICENSE).
