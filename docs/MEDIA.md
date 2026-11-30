# Image Generation, Video Generation, MCP Tools & Safety Refusals

`gemini-web-proxy` exposes Gemini Web's built-in image and video tools both as OpenAI-compatible HTTP routes and as a Model Context Protocol (`stdio`) server for OpenCode and Codex.

---

## Image Generation & Editing

### `GET /v1/images/models`
Returns unlocked image capabilities (`gemini-image`, plus aliases `nano-banana`, `nano-banana-2`, `nano-banana-pro`, `imagen-3`, `gpt-image-1`, `dall-e-3`) in both OpenAI `data` and structured `generation` / `edit` catalog sections with explicit `controls` (`aspect_ratio`, `size`, `response_format`, `model`, `image`).

### `POST /v1/images/generations`
Request JSON:
```json
{
  "prompt": "A minimalist flat blue hexagon icon on a pure white background",
  "size": "1024x1024",
  "aspect_ratio": "1:1",
  "response_format": "b64_json"
}
```

OpenAI `size` mappings:
- `1024x1024`, `512x512` -> `1:1`
- `1792x1024`, `1536x1024`, `1280x720` -> `16:9`
- `1024x1792`, `1024x1536`, `720x1280` -> `9:16`
- `1024x768` -> `4:3`
- `768x1024` -> `3:4`

Response is **stateless** on the proxy server (nothing is written to disk): it returns `b64_json` + `mime_type` by default, or an in-memory `data:<mime>;base64,...` `url` when `response_format: "url"` is requested.

### `POST /v1/images/edits`
Video (`POST /v1/videos/generations`): Veo can answer "I'm generating your video... check back later" and deliver the MP4 later in the same conversation; the proxy waits for it (`GEMINI_WEB_VIDEO_WAIT_MS`, default 600000) and returns `video/mp4` (1280x720, ~10s, ~5 MB as `b64_json`). Video turns use a normal (saved) Gemini chat, so they appear in the account history. Expect `503 gemini_capacity` when Veo is at full capacity.

`aspect_ratio` is applied through Gemini's "Aspect ratio" chip (verified 2026-11-30: `1:1` -> 1024x1024, `9:16` -> 768x1376). Images come back as JPEG (`image/jpeg`) regardless of the requested name. Responses carry `X-Gemini-Served-Model` (for example `Nano Banana 2.1`).

Accepts either `multipart/form-data` (`image`, `prompt`, `size`) or JSON (`image` base64/data URL, `prompt`, `aspect_ratio`).

---

## Video Generation

### `GET /v1/videos/models`
Returns `gemini-video` with supported ratios (`16:9`, `9:16`) when enabled for your account tier (e.g. Google AI Pro / Ultra). Returns an empty list if locked on Free accounts.

### `POST /v1/videos/generations`
Request JSON:
```json
{
  "prompt": "Slow aerial camera glide over misty pine mountains at sunrise",
  "aspect_ratio": "16:9",
  "response_format": "b64_json"
}
```
Optionally accepts `image` (base64 data URL) for image-to-video guidance. Videos are fetched in memory via authenticated session cookies / page context and returned directly (`b64_json` or `data:video/mp4;base64,...` when `response_format: "url"`), storing zero media files on the proxy server.

---

## Content Policy Refusals, Limitations & Error Handling

When Gemini Web rejects an image or video prompt, its WebChannel `processSession` response contains `mediaUrls: []` and a textual explanation in `turn.text`. Common refusal triggers include:

- **NSFW / Sexually Explicit / Graphic Violence**: Strictly blocked on all Google Gemini Web tiers (including Pro and Ultra). Attempting explicit prompts produces a safety policy explanation instead of media.
- **Identifiable Real People / Public Figures**: Depending on prompt framing and regional safety filters, photorealistic depictions of politicians, celebrities, or private individuals may be refused.
- **Copyrighted Characters / Brands / Deepfakes**: Trademarks or likeness requests can trigger content-policy refusals.
- **Non-visual / Ambiguous Prompts**: Asking questions or providing ambiguous instructions while the Image/Video tool is active may cause Gemini to ask clarifying questions instead of generating an asset.
- **Compute Quota Exhaustion**: Exceeding the 5-hour window (`2,400` compute units on AI Pro) or 7-day weekly cap triggers temporary rate limits (`Try again later` / quota exhausted).

### How `gemini-web-proxy` Surfaces Refusals (`src/lib/refusal.mjs`)

Instead of failing with an opaque `500 Internal Server Error`, the proxy inspects `turn.text` whenever zero media URLs are returned and maps the condition to a structured OpenAI-style error response (also surfaced with `[error_code]` prefixes in MCP tool calls):

| Condition | HTTP Status | `error.type` | `error.code` | `error.gemini_message` |
| --- | --- | --- | --- | --- |
| **Safety / NSFW / Policy Refusal** | `400` | `image_generation_user_error` / `video_generation_user_error` | `content_policy_violation` | Preserves Gemini's exact explanation |
| **5h or Weekly Quota Exhausted** | `429` | `rate_limit_error` | `usage_limit_exceeded` | Preserves Gemini's limit message |
| **Model Asked for Clarification / No Media** | `422` | `invalid_request_error` | `no_media_generated` | Preserves Gemini's text response |
| **Feature Locked by Subscription Tier** | `403` | `permission_error` | `null` | States required tier (`Free` vs `Pro`/`Ultra`) |

Example HTTP `400` response body on an NSFW image refusal:

```json
{
  "error": {
    "message": "Gemini refused image generation due to content safety policy. Reason: I cannot generate explicit or NSFW (Not Safe for Work) images...",
    "type": "image_generation_user_error",
    "code": "content_policy_violation",
    "gemini_message": "I cannot generate explicit or NSFW (Not Safe for Work) images..."
  }
}
```

---

## MCP Media Server (`gemini-web-mcp`)

The MCP server runs on your **client/agent workstation** over `stdio` JSON-RPC 2.0, returning MCP `image` base64 content blocks and saving generated files locally on that **client machine** (`output_path` or `<output_dir>/gemini-*.png`, default `generated-images/`, matching `venice-web-proxy`; set `GEMINI_WEB_MCP_OUTPUT_DIR=none` for pure in-memory blocks). The **`gemini-web-proxy` HTTP server itself stores zero media files on disk**.

Run directly over `stdio` (set `GEMINI_WEB_MCP_BASE_URL` / `GEMINI_WEB_MCP_API_KEY` when targeting a remote proxy):
```bash
node src/mcp-media.mjs
```

Print Codex CLI snippet (`config.toml` with `tool_timeout_sec = 300`):
```bash
node src/mcp-media.mjs --codex-config
```

Available MCP tools:
1. `list_image_models` — returns `GET /v1/images/models` (`generation` + `edit` controls, aliases, and defaults).
2. `list_media_capabilities` — returns unlocked image/video models, aspect ratios, account tier, and live 5h/weekly `quota`.
3. `generate_image` — `prompt`, optional `aspect_ratio`, `size`, `model`, `output_path`, `output_dir`.
4. `edit_image` — `prompt`, `image` / `image_path` or `image_base64`, `aspect_ratio`, `output_path`, `output_dir`.
5. `generate_video` — `prompt`, `aspect_ratio` (`16:9` / `9:16`), optional `image_path`, `output_path`, `output_dir`.
