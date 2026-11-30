# Models

What each **Google Gemini Web** model really does through `gemini-web-proxy`, measured live in November 2026 against real web sessions (`processSession` WebChannel). See [README.md](../README.md) for setup and [PROTOCOL.md](PROTOCOL.md) for wire details.

## Canonical Model IDs & Thinking Levels

Instead of exposing separate OpenAI model IDs per thinking depth (`-low`, `-medium`, `-high`), `gemini-web-proxy` exposes **one canonical ID per model family**. Control reasoning depth with standard `reasoning_effort` (`low` | `medium` | `high`), OpenCode model `variants`, or legacy `-low`/`-medium`/`-high` aliases (still accepted on requests for backwards compatibility).

| Family | Canonical Model ID | Default `reasoning_effort` | Supported `reasoning_effort` | Tier Required |
| --- | --- | --- | --- | --- |
| **Auto** | `gemini-4-auto` | _(fixed)_ | `—` | Free / Plus / Pro / Ultra |
| **Gemini 4 Hydrogen** | `gemini-4-hydrogen` | `medium` | `low`, `medium`, `high` | Plus / Pro / Ultra _(low on Free, unverified)_ |
| **Gemini 4 Neon** | `gemini-4-neon` | `medium` | `low`, `medium`, `high` | Plus / Pro / Ultra |
| **Gemini 4 Carbon** | `gemini-4-carbon` | `medium` | `low`, `medium`, `high` | **Google AI Ultra** _(403 on Pro)_ |
| **Gemini 3.5 Flash-Lite** | `gemini-3.5-flash-lite` | _(fixed)_ | `—` | Fallback / when listed by `otAQ7b` |

> **Served thinking level codes**: `gemini_web.served_thinking_level` is Google's internal enum, not an ordinal: `1` = Low, `4` = Medium, `2` = High (`THINKING_LEVELS` in `src/lib/models.mjs`). `reasoning_content` is streamed only when Gemini Web exposes its thoughts, which in practice happens at `high`; `low`/`medium` replies usually carry no thoughts even though the model reasons.

> **Accepted Reasoning Aliases on Requests**: `reasoning_effort`, `reasoningEffort`, `reasoning.effort`, `thinking_level`, `thinking.level`, `thinking.budget_tokens` (`<=2048` -> `low`, `<=12000` -> `medium`, `>12000` -> `high`), plus `-low` / `-medium` / `-high` ID suffixes (e.g. `gemini-4-neon-high`).

---

## Context Windows, Output Limits & Capabilities

Every chat model unlocked on your account supports **text**, **images** (`image_url`), **PDF / document uploads** (`file` / `input_file`), and **tool calls** (`tools` via strict JSON envelope emulation). `GET /v1/models` returns these real capabilities (`capabilities`, `architecture`, `supported_parameters`, `context_length`, `max_output_tokens`).

| Model ID | Catalogue Context | Advertised Safe Window (`context_length`) | Max Output (`max_output_tokens`) | Reasoning | Vision & PDF | Tools | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `gemini-4-hydrogen` | `1,000,000` | **`500,000`** | `65,536` | Yes (`low`/`medium`/`high`) | Yes | Yes | Fast general & coding workhorse |
| `gemini-4-neon` | `1,000,000` | **`500,000`** | `65,536` | Yes (`low`/`medium`/`high`) | Yes | Yes | Strongest reasoning model on AI Pro |
| `gemini-4-carbon` | `1,000,000` | **`500,000`** | `65,536` | Yes (`low`/`medium`/`high`) | Yes | Yes | Requires Google AI Ultra (`403` if locked) |
| `gemini-4-auto` | `1,000,000` | **`128,000`** | `65,536` | Yes (auto) | Yes | Yes | Google-side dynamic router |
| `gemini-3.5-flash-lite` | `128,000` | **`105,000`** _(live verified)_ | `8,192` | No | Yes | Yes | Fast fallback; zero compaction up to `420,000` chars (`~105k` tokens) |

### Why Gemini 4 Advertises `500,000` (`window`) Instead of `1,000,000`
OpenCode, Codex, and similar coding harnesses trigger client-side conversation compaction near `context_length - max_output_tokens`. Advertising a `500,000`-token working window keeps headroom for Chromium DOM paste/WebChannel serialization, system prompt framing, and large multi-file tool results before hitting slow composer insertion or server limits.

- **Empirical `3.5 Flash-Lite` Needle-in-Haystack Measurement (2026-11-30)**: Prompts tested live at `60,000` chars (~15k tokens), `240,000` chars (~60k tokens), and `420,000` chars (~105k tokens) accurately recalled exact start, middle, and end markers (`K_START_777`, `K_MID_888`, `K_END_999`) with zero silent truncation. Large prompts (`> 4,000` chars) use fast DOM paste in `BrowserEngine`.

---

## Silent Quota Downgrade Behavior

Google AI Pro accounts carry rolling quotas (`jSf9Qc` windows: **5-hour (`2,400` compute units)** and **7-day (`48,384` compute units)**).

When an account's **5-hour quota reaches `0`**, Gemini Web continues answering chat requests without returning HTTP `429`, but **silently routes requests (`gemini-4-hydrogen` / `gemini-4-neon`) to `3.5 Flash-Lite`**.

How the proxy exposes this:
- Response body (`gemini_web.served_model`) and response header **`X-Gemini-Served-Model`** report the actual model served by WebChannel (`servedModelLabel`).
- Rate-limit headers (`X-RateLimit-Remaining-Requests`, `X-Gemini-Weekly-Remaining`) reflect the current quota snapshot.
- Proxy logs emit a warning (`Gemini silently downgraded gemini-4-neon -> "3.5 Flash-Lite" ...`) whenever a Gemini 4 request is served as Flash-Lite.
- **Avoid downtime**: Pool two or more Google accounts (`GEMINI_WEB_ACCOUNTS=default,work`) so `quota-aware` routing automatically shifts to an account with remaining 5h quota and runs concurrent turns when `GEMINI_WEB_MAX_ACTIVE_BROWSERS >= 2`.

---

## System Prompts (`prepend` / `fallback` / `override`)

Configure proxy-level system prompts via menu option `7) Set a system prompt` (`src/set-system-prompt.mjs`) or `<configDir>/env`:
- **`prepend`** _(default)_: Places `GEMINI_WEB_SYSTEM_PROMPT(_<MODEL>)` **before** the client's system prompt and tool instructions — preserves OpenCode/Codex/Traycer tool reliability while still enforcing custom rules.
- **`fallback`**: Applies the proxy prompt **only** when the client request includes no `system` / `developer` messages.
- **`override`**: Replaces client `system` / `developer` messages with the proxy prompt (tool JSON protocol instructions still stay active when `tools` are provided).

The proxy serializes system sections under `### Active Session Rules & Instructions` rather than XML tags like `<system_instructions>`, which Gemini Web models occasionally ignore or reject.

---

## Media Models (`GET /v1/images/models` & `GET /v1/videos/models`)

| Capability | Canonical Model ID | Accepted Aliases | Controls / Aspect Ratios | Tier Status |
| --- | --- | --- | --- | --- |
| **Image Generation & Editing** | `gemini-image` | `nano-banana`, `nano-banana-2`, `nano-banana-pro`, `imagen-3`, `gpt-image-1`, `dall-e-3` | `1:1`, `9:16`, `3:4`, `4:3`, `16:9`; `response_format`: `b64_json` / `url`; stateless in-memory | Verified live on Google AI Pro |
| **Video Generation (Veo)** | `gemini-video` | `veo`, `veo-2`, `veo-3` | `16:9`, `9:16`; optional reference start-frame `image` | Implemented; live Veo end-to-end run pending post-quota verification |

> **Free-Tier Verification Note**: Live captures so far come from **Google AI Pro** accounts (`tierCode: 2`). Exact `otAQ7b` lock flags and thinking availability on a **Free** Google account remain to be captured live.
