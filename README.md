# gemini-web-proxy

Zero-dependency OpenAI-compatible and OpenCode-compatible HTTP proxy + MCP media server for **Google Gemini Web** (`gemini.google.com`).

Unlock whatever Gemini Web tier your signed-in Google account holds — including **Free / Standard**, **Google AI Plus**, **Google AI Pro** (**Gemini 4 Hydrogen** and **Gemini 4 Neon** with **Low / Medium / High** thinking levels), and **Google AI Ultra** (**Gemini 4 Carbon**) — and expose it locally for OpenAI SDKs, **OpenCode**, and **Codex CLI**.

> [!WARNING]
> **Use at your own risk — your Google account may be restricted.** This project drives the consumer Gemini Web app on your behalf, which Google does not offer as an API. Accounts used through similar setups (for example, Google Antigravity accounts routed through AI routers) have been reported restricted. No account used to develop and test this proxy has been restricted so far, but that is no guarantee. If Google restricts your account, you have to file an appeal with Google and wait, usually a few days, to get access back. Consider using an account you can afford to lose access to for a while.

---

## Platform Support Status

| Platform | Status | Notes |
| --- | --- | --- |
| **Windows 10 / 11 (x64)** | Tested & Verified | End-to-end verified (live SSE streaming, thinking tokens, tool-calling, Vision, Image generation, MCP stdio server). |
| **Linux (Debian 12 x86_64 — Desktop & Headless Server)** | Tested & Verified | Live verified end-to-end on headless Debian 12 via native `Xtigervnc` + `noVNC` sign-in (32/32 unit tests + 7/7 live smoke tests passing). Also auto-detects Linux desktop windows and MobaXterm / `ssh -X` X11 forwarding. |
| **macOS (Apple Silicon & Intel)** | ⚠️ **Not yet tested on macOS hardware** | Portable Chrome (`mac-arm64` / `mac-x64`), XDG paths, and `launchd` `.plist` are implemented but unverified on physical macOS. Feedback & PRs welcome. |

---

## Features

- **Zero Runtime Dependencies**: Pure Node.js (`>= 22.0.0`, ESM `.mjs`), no ChromeDriver, Selenium, Playwright, Puppeteer, or external npm packages.
- **Dynamic Account & Tier Discovery**: Queries `otAQ7b` and `jSf9Qc` over `node:https` (`maxHeaderSize: 131072`) to detect unlocked models, thinking levels, media tools, and live 5-hour / 7-day rolling quotas (`GET /v1/quota`).
- **Usage & Quota Telemetry**: Persists per-account request/token/media/refusal/compute-unit ledgers (`GET /v1/usage`), exposes account status (`GET /v1/accounts`), and emits `x-ratelimit-*`, `x-gemini-account`, and `x-gemini-served-model` headers.
- **Multi-User / Multi-Account Pool**: One Google account runs sequentially inside its isolated browser tab (`BrowserEngine.enqueue`), while pooling 2+ accounts (`--accounts personal,work --max-active-browsers 2`) runs concurrent requests across idle healthy accounts (`quota-aware`, `round-robin`, `manual`) with automatic 0-quota avoidance, hardware-aware RAM alerts, and LRU hibernation.
- **Real Gemini 4 Execution (`processSession`)**: Uses a persistent headless Chromium instance over Node's native WebSocket CDP to generate per-turn WAA/BotGuard (`f4`) attestation and stream binary WebChannel Protobuf frames in real time — avoiding the legacy `StreamGenerate` silent downgrade to `3.5 Flash-Lite`.
- **Canonical Models & Reasoning Control (`docs/MODELS.md`)**: Exposes clean family IDs (`gemini-4-auto`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`) with `reasoning_effort` (`low`, `medium`, `high`), OpenCode `variants`, measured context windows (`100k` tokens: the size Gemini Web still reads whole, see the measurements in `docs/MODELS.md`), and `capabilities` / `architecture` metadata on `GET /v1/models`, while still accepting `-low`/`-medium`/`-high` suffixes as aliases.
- **Agentic Tool-Calling Emulation (OpenCode & Codex)**: JSON envelope (`status`, `content`, `tool_calls`) normalizing nested, flattened, and Codex `custom` tools (`exec_command`, `apply_patch`), blocking Google Workspace extension collisions, re-serializing history, repairing lenient JSON, and validating schemas.
- **Multimodal Vision & Document Uploads**: Stages OpenAI `image_url` (base64 PNG/JPEG/WebP) and `file` / `input_file` (PDFs/documents) cleanly into Gemini's composer uploader (and cleans `os.tmpdir()` in `finally`).
- **Image & Video Generation + Media Refusal Handling (`docs/MEDIA.md`)**: OpenAI `/v1/images/generations`, `/v1/images/edits`, `/v1/images/models` (`generation` + `edit` controls & `nano-banana` aliases), `/v1/videos/generations`, and `/v1/videos/models` with **stateless in-memory responses** (`b64_json` or `data:` URLs — zero media files stored on the proxy server) and structured OpenAI error codes for policy refusals (`400 content_policy_violation`) quota exhaustion (`429 usage_limit_exceeded`), and retryable Gemini-side failures (`503 gemini_capacity` when Veo is at full capacity, `503 gemini_error` for transient Gemini error banners).
- **Built-in Client MCP Media Server**: `gemini-web-mcp` exposes `list_image_models`, `list_media_capabilities`, `generate_image`, `edit_image`, and `generate_video` over `stdio` JSON-RPC 2.0, saving generated files locally on the client machine (`generated-images/` or `output_dir`/`output_path`; disable with `GEMINI_WEB_MCP_OUTPUT_DIR=none`) while the proxy remains stateless.
- **Portable Chrome & Smart Linux Login (`X11` / `noVNC`)**: Downloads isolated Chrome for Testing (`gemini-web-browser --install`) and automatically picks direct desktop windows, MobaXterm / `ssh -X` X11 forwarding (`--x11`), or localhost-only `Xtigervnc` + browser `noVNC` (`--vnc`).
- **One-Liner Installers & Gemini Control Menu**: Install globally via `install.ps1` / `install.sh` (optional background service + Linux `linger` + `--public` LAN/AI-router API key), then manage everything anytime via `gemini-web-proxy` or the Start Menu `"Gemini Web Proxy"`.

---

## Hardware Requirements (Estimated & Measured)

**Text over HTTP without a browser** (`GEMINI_WEB_TRANSPORT=http` + `GEMINI_WEB_ATTESTATION=off`, see
[docs/HTTP-TRANSPORT.md](docs/HTTP-TRANSPORT.md)): the proxy is a plain Node process, **~80 MB RSS**
measured on Windows with no Chromium running and no idle CPU. A browser is needed only to sign in
and for image/video turns, so 1 vCPU and 512 MB-1 GB RAM are enough for text and tool calls. With
attestation `on`, add one idle headless Chromium per account (figures below). The table below is
for the page transport (the default).

Measured baselines across real Windows 11 and headless Debian 12 VMs:

- **Windows 11 x64** (`Node v24.16.0` + headless Chromium): Node RSS **~65 MB**, Chromium process tree **~843 MB** (~**908 MB total active idle**), mature `browser-profile/` **~325 MB**, Portable Chrome **~350–450 MB**.
- **Debian 12 x86_64 VPS** (`Node v22.23.5`, 3 vCPU, `2,265 MB RAM` + `975 MB swap`):
  - Node.js proxy alone (hibernated/idle): **53–66 MB RSS**
  - Active headless Chromium (`13` processes, summed `ps` RSS including shared libraries): **1,585 MB** after boot (3.7 s) -> **1,616 MB** during generation (7.9 s), fitting comfortably inside `2.2 GB RAM + 975 MB swap`
  - Disk usage: **`413 MB`** (`chromium/chrome-linux64`), **`49 MB`** (fresh `browser-profile/`), **`< 24 KB`** (`session.json` / `models-cache.json` / `usage.json`), **`512 KB`** (repo) = **`~463 MB` initial footprint**

### Single & Multi-Account Sizing Guide

| Deployment Profile | CPU | RAM (+ Swap on Linux) | Free SSD | Notes |
| --- | --- | --- | --- | --- |
| **1 Account — Minimum VPS** | 2 vCPU | 2–2.5 GB RAM (+ 2 GB swap) | 2 GB | Single active account, chat/tools/image generation |
| **1 Account — Recommended** | 2–4 vCPU | 4 GB RAM | 4 GB | Zero swap pressure, sustained `Neon High` reasoning + media cache |
| **2–4 Accounts (LRU Hibernation)** | 2–3 vCPU | 4 GB RAM | 5 GB | `--accounts a,b,c --max-active-browsers 1` (cold accounts hibernate cleanly at 0 Chromium RAM) |
| **2–4 Accounts (Zero Cold-Start)** | **4 vCPU** | **8 GB RAM** | 8–10 GB | Keep `--max-active-browsers 3..4` warm simultaneously (~1.2–1.6 GB incremental RAM per warm Chromium instance) |

> **Note**: Linux servers running Docker/LXC containers often mount `/dev/shm` at 64 MB; the proxy automatically passes `--disable-dev-shm-usage` and `--password-store=basic` on Linux to avoid Chromium crashes and GNOME Keyring stalls.

---

## Quickstart

### 1. Windows 10/11 (PowerShell One-Liner — No Admin Needed)

```powershell
irm https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.ps1 | iex
```

Run it again or open **"Gemini Web Proxy"** from the Start Menu for the control panel (connection URLs & AI router setup, accounts & RAM limit, model visibility, system prompts, logs, diagnostics, updates, uninstall).

To expose the proxy to other LAN/VPN devices or AI routers with an auto-generated `gw-...` API key:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.ps1))) -Public
```

### 2. Linux / macOS One-Liner (Desktop or Headless Server)

```bash
curl -fsSL https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.sh | sh
```

This one command is all you need, on a desktop or a headless server. It asks what it needs: whether to install missing Chromium libraries and TigerVNC/noVNC (headless servers), who may use the proxy (this computer, or the LAN / AI routers with an API key), and whether to keep running after SSH logout. It downloads a browser only when none is installed, and if its port is taken by another program (for example a sibling `venice-web-proxy`) it moves to the next free port instead of stopping that program. On a headless server the Google sign-in opens in your own browser through noVNC: choose "from any device on the network" to get a link with a one-time password (no SSH tunnel), or keep it local and connect with `ssh -L 6080:127.0.0.1:6080 ...`. Type `c` + Enter or press Ctrl+C to cancel a sign-in.

<details>
<summary>Unattended install (no questions, e.g. provisioning scripts)</summary>

Pass the answers as options instead:

```bash
curl -fsSL https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.sh | sh -s -- -y --install-deps --public --linger
```

Without a terminal, the Google sign-in is skipped; finish it later with `gemini-web-proxy` (option 3). See `install.sh --help` for every option.
</details>

Reopen the interactive menu anytime by running:

```bash
gemini-web-proxy
```

`gemini-web-login` detects your Linux display context automatically:

- **Linux Desktop (`DISPLAY` / `WAYLAND_DISPLAY`, non-SSH)**: opens Chrome directly with no extra flags.
- **MobaXterm / `ssh -X` (`DISPLAY` over SSH)**: prompts whether you want **[1] X11 window directly on your local PC** (or pass `--x11`) or **[2] Xvnc + browser noVNC**.
- **Headless SSH (PuTTY / Windows Terminal / OpenSSH without X11)**: starts `Xtigervnc` + `noVNC` strictly on `127.0.0.1` (`5999` / `6080`, or pass `--vnc`).

Forward the ports from your workstation and open Chrome right in your local browser:

```bash
ssh -L 5999:127.0.0.1:5999 -L 6080:127.0.0.1:6080 user@your-server-ip
# Then open: http://localhost:6080/vnc.html?autoconnect=true
# (PuTTY: Connection -> SSH -> Tunnels -> Source 6080, Destination 127.0.0.1:6080 -> Add)
```

Sign into `https://gemini.google.com/app`, wait for the chat box to load, then close Chrome or press `ENTER` in SSH. Stage 2 switches to headless mode automatically.

> **Important Security Note (`--export` / `--import`)**: Google monitors OS/TLS consistency closely and often **revokes** sessions moved across operating systems (e.g., Windows cookies replayed on Linux). Always sign in natively on the target host via Linux Desktop, `--x11`, or `--vnc`. Use `--export` / `--import` mainly for backups on the same OS.

### 4. Multi-User / Multi-Account Setup

Add isolated named accounts (`<configDir>/accounts/<id>/` with private `session.json`, `browser-profile/`, `models-cache.json`, and `usage.json`):

```bash
node src/accounts.mjs --add personal --vnc
node src/accounts.mjs --add work --vnc
node src/accounts.mjs --list
```

Run them in either mode:

- **Option A — Dedicated Port per Account (Total Process Isolation)**:
  ```bash
  node src/proxy.mjs --account personal --port 4458
  node src/proxy.mjs --account work --port 4459
  ```
- **Option B — Single-Port Shared Pool with LRU Hibernation (RAM-Friendly)**:
  ```bash
  node src/proxy.mjs --accounts personal,work --strategy quota-aware --max-active-browsers 1
  ```
  Override account per request via HTTP header `x-gemini-account: work` or `?account=work`.

### 5. macOS (Untested)

```bash
./install.sh --portable-chrome
node src/proxy.mjs
```

> ⚠️ **Untested on macOS**: macOS execution has not yet been verified on Apple hardware.

---

## CLI Reference

| Command / Script | Description |
| --- | --- |
| `node src/proxy.mjs` (`gemini-web`) | Start OpenAI proxy (`--account`, `--accounts`, `--strategy`, `--max-active-browsers`, `--port`) |
| `node src/login.mjs` (`gemini-web-login`) | Smart sign-in (`--vnc`, `--x11`, `--vnc-port N`, `--refresh`, `--status`, `--export`, `--import`) |
| `node src/accounts.mjs` (`gemini-web-accounts`) | Manage named accounts (`--list`, `--add <id>`, `--refresh <id>`, `--remove <id>`) |
| `node src/browser.mjs` (`gemini-web-browser`) | Manage isolated Portable Chrome (`--status`, `--install`, `--force`, `--path`) |
| `node src/sync.mjs` (`gemini-web-sync`) | Sync unlocked models + `gemini-web-media` MCP into OpenCode (`--refresh`, `--all`, `--no-mcp`, `--dry-run`, `--check`) |
| `node src/doctor.mjs` (`gemini-web-doctor`) | Inspect Node, Chrome, cookies, tier, live quotas, OpenCode drift, and proxy `/health` |
| `node src/preflight.mjs` (`gemini-web-preflight`) | Verify runtime prerequisites and live account reachability (exits non-zero on failure) |
| `node src/choose-models.mjs` (`gemini-web-models`) | Filter which unlocked models are exposed (`--list`, `--select a,b`, `--all`) |
| `node src/set-system-prompt.mjs` (`gemini-web-system-prompt`) | Persist a custom global system prompt (`--show`, `--set <text>`, `--file <path>`, `--clear`) |
| `node src/mcp-media.mjs` (`gemini-web-mcp`) | Run stdio MCP server for image/video tools (`--codex-config`) |

---

## HTTP API Endpoints

- `GET /health` — Service health, active account(s), tier, unlocked models, media tools, and quota summary
- `GET /v1/quota` — Refreshes and returns live 5-hour and 7-day rolling quotas (`fiveHour`, `weekly`)
- `GET /v1/usage` — Returns cumulative usage ledger (requests, tokens, media generations, refusals, compute units used) + live quota
- `GET /v1/accounts` — Lists all pooled accounts, tiers, quotas, usage totals, and warm/hibernated browser state
- `GET /v1/models` — OpenAI model list filtered to unlocked models (`?refresh=1`, `?all=1`)
- `POST /v1/chat/completions` — OpenAI chat completions (SSE & non-streaming, `reasoning_content`, `reasoning_effort`, tool-calling, images, PDFs; returns `x-ratelimit-*` and `x-gemini-account` headers)
- `GET /v1/images/models` — Supported image capabilities & aspect ratios
- `POST /v1/images/generations` — Generate images statelessly (`b64_json` default, or `data:` URL when `response_format: "url"`)
- `POST /v1/images/edits` — Edit images statelessly (JSON base64 or `multipart/form-data`)
- `GET /v1/videos/models` — Supported video capabilities & aspect ratios
- `POST /v1/videos/generations` — Generate Veo videos (`b64_json` or `data:` URL; zero files stored on proxy disk). Veo can be asynchronous: the proxy waits for the result in the saved Gemini conversation (up to `GEMINI_WEB_VIDEO_WAIT_MS`), so a request can take several minutes and the chat stays in the account history

---

## Agent Skill (Codex / Claude Code)

[`skills/gemini/`](skills/gemini/SKILL.md) is an optional skill, the counterpart of the `venice` skill of `venice-web-proxy`: the agent runs `scripts/gemini_media.py` (Python 3.9+, standard library only) to generate or edit images, make Veo videos, check the pooled quota or list models through this proxy. Files are saved in the agent's project (`./generated-images/`, `./generated-videos/`); the proxy keeps nothing.

Install it by copying the folder:

```powershell
Copy-Item -Recurse "$env:LOCALAPPDATA\gemini-web-proxy\skills\gemini" "$env:USERPROFILE\.codex\skills\gemini"
```

```sh
cp -r ~/.local/share/gemini-web-proxy/skills/gemini ~/.codex/skills/gemini   # or ~/.claude/skills/gemini
```

The built-in MCP server (`gemini-web-mcp`) offers the same media tools natively; use the skill when the client has no MCP support or you prefer shell-driven calls.

## Environment Variables

Optional configuration can be stored in `<configDir>/env` (`%APPDATA%\gemini-web-proxy\env` on Windows, `~/.config/gemini-web-proxy/env` on Linux/macOS):

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_WEB_HOST` | `127.0.0.1` | Bind host for HTTP proxy |
| `GEMINI_WEB_PORT` | `4458` | Bind port for HTTP proxy |
| `GEMINI_WEB_API_KEY` | _(unset)_ | Optional Bearer / `x-api-key` secret verified in constant time |
| `GEMINI_WEB_ACCOUNT` | `default` | Active account profile ID (stores data in `accounts/<id>/` when not `default`) |
| `GEMINI_WEB_ACCOUNTS` | _(unset = every signed-in account)_ | Comma-separated pool of accounts served on one port (`default,work`) |
| `GEMINI_WEB_TABS_PER_ACCOUNT` | `2` | Parallel Gemini tabs per account (one Chromium each) |
| `GEMINI_WEB_ACCOUNT_STRATEGY` | `quota-aware` | Pool selection strategy (`quota-aware`, `round-robin`, `manual`) |
| `GEMINI_WEB_MAX_ACTIVE_BROWSERS` | `2` | Max concurrent Chromium instances kept warm across pooled accounts |
| `GEMINI_WEB_IDLE_HIBERNATE_MS` | `0` | Optional milliseconds before idling Chromium closes automatically (`0` disables timer) |
| `GEMINI_WEB_CONFIG_DIR` | OS default | Override base config, session, profile, and Portable Chrome directory |
| `GEMINI_WEB_CHROME_PATH` | _(auto)_ | Explicit Chrome/Chromium/Edge binary path |
| `GEMINI_WEB_HEADLESS` | `1` | Set `0` to launch Chromium visibly for debugging |
| `GEMINI_WEB_STEALTH` | `1` | Hide automation signals (webdriver, `HeadlessChrome` UA, 800x600 screen); `0` turns it off |
| `GEMINI_WEB_VNC_PUBLIC` | unset | `1`: noVNC sign-in reachable from the network (one-time password) without asking |
| `GEMINI_WEB_PAUSE_ANIMATIONS` | `1` | Pause Gemini's decorative infinite animations (a CPU core per idle tab on machines without a GPU); `0` keeps them |
| `GEMINI_WEB_INLINE_PROMPT_MAX` | `30000` | Prompts longer than this go to Gemini as an attached `full-request.txt` (the chat box keeps only 32,000 characters) |
| `GEMINI_WEB_TEMP_CHAT` | `1` | Set `0` to persist API turns in Gemini Web chat history |
| `GEMINI_WEB_NO_SANDBOX` | `0` | Set `1` to add `--no-sandbox` on Linux (auto-enabled when running as root) |
| `GEMINI_WEB_TIMEOUT_MS` | `300000` | A turn fails when Gemini sends no new output for this long (ms); restarts on every new piece of text |
| `GEMINI_WEB_MAX_TURN_MS` | `1800000` | Upper limit for a whole turn, however long it keeps streaming (ms) |
| `GEMINI_WEB_OUTPUT_IDLE_MS` | `120000` | Silence after part of an answer that ends the turn as cut at Gemini's output limit (`finish_reason: "length"`) |
| `GEMINI_WEB_STALL_DUMP` | _(off)_ | Directory where the raw stream of a stalled, empty or timed-out turn is written (debugging; holds the conversation, keep it local) |
| `GEMINI_WEB_VIDEO_WAIT_MS` | `600000` | How long to wait for an asynchronous Veo result after Gemini says "check back later" |
| `GEMINI_WEB_VIDEO_CHAT_MODEL` | `gemini-4-hydrogen` | Chat model that drives the video tool |
| `GEMINI_WEB_VIDEO_TEMP_CHAT` | `0` | `1` runs video turns in Temporary Chat (then delayed Veo results cannot be collected) |
| `GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS` | `90000` | Cancel + retry a turn that receives no reply content in this window |
| `GEMINI_WEB_STALL_FALLBACK` | `gemini-4-hydrogen` | Model used once when the requested one stalls (`off` disables) |
| `GEMINI_WEB_DEBUG` | `0` | Set `1` for verbose redacted stderr logging |

---

## Further Reading

- [Agents & Developer Handoff (AGENTS.md)](AGENTS.md)
- [Reference: Commands & Environment Variables](docs/REFERENCE.md)
- [Models, Account Tiers & Quotas](docs/MODELS.md)
- [Image, Video, MCP & Refusal Behavior](docs/MEDIA.md)
- [Adapting to Gemini Web UI changes (both UIs, probe tool, checklist)](docs/UI-ADAPTATION.md)
- [Wire Protocol Specification](docs/PROTOCOL.md)
- [Troubleshooting Guide](docs/TROUBLESHOOTING.md)
- [Changelog](CHANGELOG.md)

## License

MIT — see [LICENSE](LICENSE).
