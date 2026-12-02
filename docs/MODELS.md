# Models

What each **Google Gemini Web** model really does through `gemini-web-proxy`, measured live against real web sessions (November 2026; context and output limits 2026-12-01). See [README.md](../README.md) for setup and [PROTOCOL.md](PROTOCOL.md) for wire details.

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

Every chat model unlocked on your account supports **text**, **images** (`image_url`), **PDF / document uploads** (`file` / `input_file`), and **tool calls** (`tools` via strict JSON envelope emulation). `GET /v1/models` returns these capabilities (`capabilities`, `architecture`, `supported_parameters`, `context_length`, `max_output_tokens`).

| Model ID | Catalogue context | `context_length` (measured, see below) | `max_output_tokens` | Reasoning | Vision & PDF | Tools | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `gemini-4-hydrogen` | `1,000,000` | **`100,000`** | `20,000` | Yes (`low`/`medium`/`high`) | Yes | Yes | Fast general & coding workhorse; the most reliable with long prompts |
| `gemini-4-neon` | `1,000,000` | **`100,000`** | `20,000` | Yes (`low`/`medium`/`high`) | Yes | Yes | Strongest reasoning on AI Pro; often does not start on long attached prompts (below) |
| `gemini-4-carbon` | `1,000,000` | **`100,000`** | `20,000` | Yes (`low`/`medium`/`high`) | Yes | Yes | Requires Google AI Ultra (`403` if locked); not measured |
| `gemini-4-auto` | `1,000,000` | **`100,000`** | `20,000` | Yes (auto) | Yes | Yes | Google-side router; what it reads depends on the model it picks |
| `gemini-3.5-flash-lite` | `128,000` | `105,000` | `8,192` | No | Yes | Yes | No longer in the model menu of the measured accounts (2026-12-01) |

## Measured limits (2026-12-01)

Measured through the proxy with `scripts/measure-limits.mjs` on two Google AI Pro accounts, one on each Gemini UI (`base-ui` and `classic`, see [UI-ADAPTATION.md](UI-ADAPTATION.md)). Gemini Web reports no token counts: sizes are the proxy's own estimate (characters / 4, what clients compact on).

**How a long prompt reaches Gemini.** The chat box keeps at most 32,000 characters, so a longer request travels as an attached `full-request.txt`, with the end of the request, the tool definitions and the response format repeated in the box. What Gemini reads of a long prompt is therefore what it reads of an attached file.

### Context: read whole up to ~100k tokens, searched above

The prompt: a code word on the first line, a `=== MARKER nnnn ===` line every ~5k tokens with two numbers left out (about 37% and 71% in), numbered records in between. The question at the end asks for the code word, the first and last marker seen, one record about 3% in copied word for word, and the marker numbers left out. A search through the file finds the first four; only reading the whole text names what is absent.

| model | read whole (missing markers named) | found by search (code word, first/last marker, record) |
| --- | --- | --- |
| `gemini-4-hydrogen` | 50k, 100k (3 of 3) | every size tried: 50k to **3M tokens** (12M characters), both UIs |
| | not at 120k, 150k, 200k, 300k-3M (`null`), 175k and 250k (wrong numbers) | |
| `gemini-4-auto` | 20k, 50k, 100k (another 100k run read only the part in the chat box) | 300k: code word and record yes, markers no; 500k and 1M: only the first ~100k tokens of the file (last marker seen 20 of 100/200) |
| `gemini-4-neon` | not measured: on the measured account it did not start answering on 50k-300k attached prompts (stall, then the Hydrogen fallback answered) | 500k and 1M: all correct (97 s, 160 s) |

**Same in a normal Chrome (2026-12-02).** The 100k-token prompt attached by hand in the user's own Chrome (no proxy): Neon failed on both accounts ("I seem to be encountering an error" after 56 s on the new UI, "I encountered an error doing what you asked" after 14 s on the old UI; Gemini titled both chats "File Processing Error"), so Neon's trouble with large attachments is Gemini's, not the proxy's. Hydrogen on the old UI answered that the file was "truncated after Record 004088 (MARKER 0022)": it had read ~390k of the 400k characters and missed the questions at the end. Through the proxy that cut does not lose the request, because its end is repeated in the chat box.

So above ~100k tokens Gemini Web no longer reads an attached request as a whole: it looks things up in it. A specific function or error message from early in a long agent session is still found; anything that needs the whole history at once (what changed overall, what is missing, consistency across files) is not. This is why `context_length` is **100,000**: clients that compact on it (Codex, OpenCode) summarize the conversation before Gemini starts searching it. The Gemini 4 catalogue's 1M figure is the model's, not what the web app gives an attached file.

Other observations on long prompts:

- **Neon** thinks for minutes on large attachments. On the new UI such a turn sometimes moves to phase `RESUMABLE` (Gemini finishes it in the background and closes the stream) or ends with "Sorry, something went wrong"; the proxy then retries once on `GEMINI_WEB_STALL_FALLBACK` (Hydrogen). A turn that reports phase `STREAMING` without output gets a second watchdog window before that.
- **Time to answer** with Hydrogen: 15-30 s for most sizes up to 3M tokens; occasionally 60-150 s (Gemini's own slow start, not the size).

### Output: one answer stops at ~24k characters (new UI) / ~65k (old UI)

Asked to write every number from 1 to 40,000 on one line (Gemini splits digits into single tokens, so this is close to one token per character):

| UI | model | where it stopped | how |
| --- | --- | --- | --- |
| new (`base-ui`) | `gemini-4-hydrogen` low / medium / high | 24,507 / 24,257 / 24,245 characters (numbers 1-5,123 / 5,073 / 5,070, all in order) | the stream goes quiet without a completion frame |
| new (`base-ui`) | `gemini-4-auto` | 28,357 characters (1-5,893), then a WebChannel error | |
| old (`classic`) | `gemini-4-hydrogen` | ~65,000 characters (1-12,713), then Gemini's own "an error doing what you asked" banner | |

A numbered list (`1. apple` per line) stopped much earlier on the new UI (518-1,168 lines): the new UI re-sends the whole answer as a formatted tree with every stream update (a node per list item), which reached ~270 MB per long poll and stalled the page itself. Requests to repeat a sentence thousands of times were refused by both models ("I cannot output 4,000 repetitions...").

What the proxy does: when an answer stops mid-way without finishing (`GEMINI_WEB_OUTPUT_IDLE_MS`, 120 s of silence after some output), the turn ends with what arrived and `finish_reason: "length"`, and the tab is stopped and reloaded. `max_output_tokens` is 20,000, a fifth of the context window (clients compact at context minus output).

### Reproduce

```bash
node scripts/measure-limits.mjs context --model gemini-4-hydrogen --tokens 50000,100000,150000 --account <id>
node scripts/measure-limits.mjs output  --model gemini-4-hydrogen --format numbers --lines 40000 --account <id>
node scripts/measure-limits.mjs context --tokens 100000 --write-prompt request.txt   # to attach by hand in a browser
```

Every run spends the account's quota; a 3M-token prompt is a 12 MB upload. `--out file.jsonl` keeps one JSON line per run.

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
