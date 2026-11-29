# Models, Subscription Tiers & Quotas

`gemini-web-proxy` discovers models, thinking levels, media tools, and live compute quotas dynamically from your signed-in Google account via `batchexecute` RPCs **`otAQ7b`** and **`jSf9Qc`**.

---

## Primary Focus: Gemini 4 Family

While `models.mjs` also recognizes smaller legacy/fallback entries such as `3.5 Flash-Lite` (`cf41b0e0dd7d53e5`, `gemini-3.5-flash-lite`) if surfaced by `otAQ7b` on Free accounts, **Gemini 4** is the primary supported family:

| Model ID (OpenAI / OpenCode) | Internal Family | Model # | Thinking Level | Code | Notes |
| --- | --- | --- | --- | --- | --- |
| `gemini-4-auto` | Auto | `6` | Adaptive | — | Default fast adaptive routing |
| `gemini-4-hydrogen-low` | 4 Hydrogen | `1` | Low | `1` | Fast & efficient |
| `gemini-4-hydrogen-medium` | 4 Hydrogen | `1` | Medium | `4` | Balanced everyday depth |
| `gemini-4-hydrogen-high` | 4 Hydrogen | `1` | High | `2` | Extra thorough reasoning |
| `gemini-4-neon-low` | 4 Neon | `3` | Low | `1` | Deeper capability, light thinking |
| `gemini-4-neon-medium` | 4 Neon | `3` | Medium | `4` | Deeper capability, balanced thinking |
| `gemini-4-neon-high` | 4 Neon | `3` | High | `2` | Maximum Pro reasoning (`reasoning_content` streamed live) |
| `gemini-4-carbon-low` | 4 Carbon | `8` | Low | `1` | Ultra tier only (locked on Free/Pro -> HTTP 403) |
| `gemini-4-carbon-medium` | 4 Carbon | `8` | Medium | `4` | Ultra tier only |
| `gemini-4-carbon-high` | 4 Carbon | `8` | High | `2` | Ultra tier only |

You can also pass a base family alias (e.g. `gemini-4-neon`) alongside OpenAI `reasoning_effort` (`"minimal" | "low" | "medium" | "high"`) and the proxy resolves the corresponding thinking variant automatically.

Models marked locked for your subscription tier in `otAQ7b[24]` (for example `4 Carbon` on Google AI Pro accounts) are hidden from `GET /v1/models` and return HTTP `403 permission_error` if explicitly requested.

---

## Account Tier Comparison & Compute Limits

Google Gemini Web does **not** enforce simple flat message counts per day. Instead, it uses **dynamic compute-unit metering** reported live by RPC **`jSf9Qc`** across **two simultaneous rolling windows**:

1. **5-Hour Rolling Window** (`windowCode = 1`) — refills continuously / on rolling 5-hour resets.
2. **7-Day Weekly Cap** (`windowCode = 2`) — overall weekly ceiling.

Complex prompts, large PDFs, extended `Neon High` thinking, image generation, and especially **video generation** consume compute units much faster than short text turns.

| Account Tier | Context Window | Unlocked Gemini 4 Models | 5-Hour Compute Window | 7-Day Compute Cap | Image / Video Generation |
| --- | --- | --- | --- | --- | --- |
| **Free / Standard** | ~32K tokens (app default) | `Auto`, `4 Hydrogen` (plus fallback `3.5 Flash-Lite`) | 1× baseline (~600 units est.) | Lower weekly ceiling | Limited image generation; Veo video restricted or unavailable |
| **Google AI Plus** | Expanded | `Auto`, `4 Hydrogen`, entry Pro features | Higher than Free | Medium weekly cap | Higher image quota; partial media tools depending on region/rollout |
| **Google AI Pro** _(verified live)_ | **1,000,000 tokens** | `Auto`, `4 Hydrogen` (`Low/Med/High`), `4 Neon` (`Low/Med/High`) | **2,400 units / 5h** (~4× Free, observed live in `jSf9Qc`) | **48,384 units / 7d** (observed live in `jSf9Qc`) | Full Image (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`), Video/Veo (`16:9`, `9:16`), Music, plus ~1,000 monthly Google Flow credits |
| **Google AI Ultra** | **1,000,000 tokens** | Everything in Pro + **`4 Carbon` (`Low/Med/High`)** | **5× to 20× Pro** | Substantially higher | Priority image + heavy Veo video production + 10,000–25,000+ Flow credits/month |

> Note: Google treats compute weights and tier multipliers as dynamic and may adjust them based on server load or regional policies.

---

## Inspecting Your Live Quota

Query your exact remaining units, percentage left, and next reset timestamp at any time:

```bash
curl http://127.0.0.1:3458/v1/quota
```

Example response from a verified Google AI Pro account:

```json
{
  "tier": "Google AI Pro",
  "updatedAt": "2026-11-29T20:43:32.000Z",
  "quota": {
    "tierCode": 2,
    "fiveHour": {
      "windowCode": 1,
      "remaining": 1928,
      "total": 2400,
      "usedFraction": 0.2,
      "remainingPercent": 80.3,
      "resetAt": "2026-11-29T21:14:24.000Z"
    },
    "weekly": {
      "windowCode": 2,
      "remaining": 47473,
      "total": 48384,
      "usedFraction": 0.01881151,
      "remainingPercent": 98.1,
      "resetAt": "2026-12-06T01:14:24.000Z"
    }
  },
  "tools": {
    "image": true,
    "video": true,
    "music": true
  }
}
```

You can also view this inside `node src/doctor.mjs`, `node src/accounts.mjs --list`, or the `list_media_capabilities` MCP tool.

---

## Usage Tracking & Rate-Limit Headers (`GET /v1/usage`, `GET /v1/accounts`)

Every completed chat, tool-call, image, video, and refusal turn updates an account-scoped persistent ledger (`usage.json`):

```bash
curl http://127.0.0.1:3458/v1/usage
```

Tracked counters per account and per model include:
- `requests`, `chatRequests`, `toolCallRequests`, `imageRequests`, `videoRequests`
- `errors`, `policyRefusals`, `quotaErrors`
- `promptTokens`, `completionTokens`, `reasoningTokens`
- `observedComputeUnitsUsed` (delta between consecutive live `jSf9Qc` quota snapshots)

In addition, every `/v1/chat/completions`, `/v1/images/*`, and `/v1/videos/*` HTTP response attaches live headers for downstream UIs/clients:

| Header | Example | Meaning |
| --- | --- | --- |
| `x-gemini-account` | `default` / `work` | Account that served the request |
| `x-gemini-tier` | `Google AI Pro` | Account subscription tier |
| `x-ratelimit-limit` | `2400` | 5-hour rolling compute unit total |
| `x-ratelimit-remaining` | `2135` | Remaining 5-hour compute units |
| `x-ratelimit-reset` | `1796004864` | Unix epoch seconds when the 5-hour window resets |
