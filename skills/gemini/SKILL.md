---
name: gemini
description: Generate or edit images (and short Veo videos) with the user's Google Gemini account through a Gemini Web Proxy, check its quota, list its models, or send an explicit Gemini text request. Use when the user asks to use Gemini, Gemini Web, Nano Banana or Veo for a picture, video or model.
---

# Gemini Web

Run [scripts/gemini_media.py](scripts/gemini_media.py) (Python 3.9+, standard library only; resolve the path from this skill's folder). It talks to the user's [Gemini Web Proxy](https://github.com/Vednix/gemini-web-proxy) directly. Files are saved on this machine, in the user's project; the proxy keeps nothing.

Answer in the conversation's language; keep commands, flags, URLs, model ids and status codes literal.

## First use

The default address is `http://127.0.0.1:4458/v1`. If the proxy runs elsewhere, ask for its address (IP or hostname and port) and whether it needs an API key, then run `configure --url <proxy-url> --auth none` or `--auth bearer`. Keys never go into the chat or into tool arguments: the user sets `GEMINI_PROXY_API_KEY` or runs `configure --save-key` in their own terminal. `GEMINI_PROXY_URL` in the environment overrides the saved configuration. Run `health` once to check the connection (it lists the pooled Google accounts and their summed quota).

## Pictures

1. **Run it.**
   - Generate: `generate --prompt "<prompt>"` with optional `--aspect-ratio 1:1|9:16|3:4|4:3|16:9`.
   - Edit: `edit --image <path> --prompt "<the change>"` (PNG, JPEG, WebP or GIF; Gemini redraws the whole picture, so a small change can still alter the rest).
   - Pictures go to `./generated-images/` unless `--output <file or folder>` says otherwise. Gemini returns JPEG.
2. **Show it in the chat.** The script prints each saved path (and the model that drew it, for example `Nano Banana 2.1`), then one Markdown image line per picture. When a `view_image` tool is available, call it on every saved path so the picture appears in the conversation and you can check it. Then put the Markdown lines in your reply, exactly as printed. Do not describe a picture you have not looked at.
3. **Check it.** Look at the framing and the details that were asked for. If something is off, say so and offer a retry with a clearer prompt.

**Refusals.** `Gemini refused this request (HTTP 400, content_policy_violation)` means Google's filter declined the prompt (or returned a blank picture). Retry once only if a passing failure is plausible, then tell the user. Never reword a prompt to slip past the filter. Exit code 3 marks a refusal.

**Quota.** Each picture spends units from the account's 5-hour window. `quota` shows what is left (summed across the proxy's accounts). An HTTP 429 means the window is used up; report the reset time it gives.

## Videos

`video --prompt "<prompt>" [--aspect-ratio 16:9|9:16] [--image <reference>]` saves an MP4 to `./generated-videos/`. Video generation is slow (minutes) and uses a small daily video allowance: run it only when the user asks for a video.

## Text models and health

- `health`, `quota`, `text-models` (ids, context, reasoning efforts), `chat --model <id> [--effort low|medium|high] --prompt "<text>"` (one non-streaming request; the model Gemini actually used is printed on stderr).
- If a reply names a different served model than requested (for example `4 Hydrogen` for `gemini-4-neon`), the proxy fell back because the requested model stalled; mention it.

Report proxy errors as they are. Use another provider only when the user says so.
