# Google Gemini Web Protocol Specification

This document describes the live wire protocol observed on `gemini.google.com` (build lineage `boq_gemini-web-uiserver_20261125.05_p0`) and explains how `gemini-web-proxy` handles authentication, account/model discovery, real-time generation, thinking levels, and media tools.

## 1. Transport & Header Limits

- Standard Undici `fetch()` in Node.js enforces a strict 16 KB response header cap and throws `UND_ERR_HEADERS_OVERFLOW` on `GET https://gemini.google.com/app`.
- All direct HTTPS requests in `gemini-web-proxy` use `node:https` with `maxHeaderSize: 131072` (128 KB).
- Cookie jars must preserve domain scoping:
  - `.google.com` cookies (`__Secure-1PSID`, `__Secure-1PSIDTS`, `SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, etc.) are sent to `.google.com` subdomains (`gemini.google.com`, `geminiweb-pa.clients6.google.com`, `content-push.googleapis.com` where applicable).
  - Host-specific `gemini.google.com` cookies (`OSID`, `__Secure-OSID`) must be attached on `gemini.google.com` requests.

## 2. Device Bound Session Credentials (DBSC) & Interactive Login

Chromium builds on Windows/macOS/Linux may bind Google session cookies to hardware TPM keys via DBSC. When launching Chrome/Chromium for interactive sign-in, pass:

```text
--disable-features=DeviceBoundSessions,BoundSessionCredentials,EnableBoundSessionCredentials
```

This keeps session cookies portable across headless restarts of the dedicated `--user-data-dir` profile and avoids single-session TPM lockouts.

## 3. WIZ Page Bootstrap Keys (`GET https://gemini.google.com/app`)

Parsing `WIZ_global_data` from the HTML shell provides the dynamic tokens required for `batchexecute` RPC calls:

| Key | Purpose |
| --- | --- |
| `SNlM0e` | XSRF action token (`at=...`) |
| `cfb2h` | Server build label (`bl=...`) |
| `FdrFJe` | Session ID (`f.sid=...`) |
| `TuX5cc` | UI language/locale tag (`hl=...`) |
| `qKIAYe` | Push identifier (`Push-ID`) |
| `d2zJAe` | Internal `X-Goog-Api-Key` |
| `PI9WOb` | `X-Server-Token` |

## 4. Account & Model Discovery (`batchexecute`)

RPC endpoint: `POST https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=<ID>&source-path=/app&bl=<bl>&f.sid=<sid>&hl=en&rt=c`

| RPC ID | Role |
| --- | --- |
| `otAQ7b` | Full model list, thinking modes, subscription policy, tool capabilities, and quota states |
| `jSf9Qc` | Account tier / subscription entitlement details |
| `ESY5D` | User preferences & account settings |
| `qpEbW` | Feature flags & UI policy gates |
| `PCck7e`, `MaZiqc`, `L5adhe` | Conversation history, turn lookup, and metadata queries |

### `otAQ7b` Schema Highlights (Gemini 4 Era)

- `otAQ7b[15]`: Available model descriptors. Observed model IDs and numeric codes:
  - `Auto`: id `8c46e95b1a07cecc`, `model_number = 6`
  - `4 Hydrogen`: id `56fdd199312815e2`, `model_number = 1`
  - `Neon` / `4 Neon`: id `e6fa609c3fa255c0`, `model_number = 3`
  - `Carbon`: id `95a4c0abcba24364`, `model_number = 8` (gated unless unlocked by subscription tier, e.g. Ultra vs AI Pro)
- `otAQ7b[19]`: Interactive media and search tools:
  - `1`: Sources / grounding
  - `14`: Image / GIF generation (aspect ratios: `1:1=61`, `9:16=59`, `3:4=60`, `4:3=62`, `16:9=63`; formats: `Image=65`, `GIF=64`)
  - `11`: Video / GIF generation (aspect ratios: `16:9=16`, `9:16=17`; formats: `Video=67`, `GIF=66`)
  - `21`: Music / Lyria generation
- `otAQ7b[24]`: Subscription policy block (e.g. `["neon_pro_policy", ...]`) enumerating unlocked models and thinking level enum values:
  - `1` = `Low`
  - `4` = `Medium`
  - `2` = `High`

## 5. Why `StreamGenerate` Is Insufficient for Gemini 4 & Why `processSession` Requires Chromium

- The legacy `POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate` endpoint silently downgrades Gemini 4 parameterized requests (`Hydrogen Medium/High`, `Neon Low/Medium`) to `"3.5 Flash-Lite"` (`cf41b0e0dd7d53e5`).
- The live Gemini 4 web client submits all chat, reasoning, image, and video turns through Google WebChannel (`VER=8`):
  - `POST https://geminiweb-pa.clients6.google.com/v1/processSession`
- `processSession` validates a single-use first-party WAA/BotGuard attestation payload (`f4 = "!"...`, ~2.6 KB) generated inside Chromium's JS runtime; requests lacking a valid WAA payload return an empty `ChatResponseProcessor` stream terminating in `[[7,["IgA="]]]`.
- Therefore, `gemini-web-proxy` executes generation inside a persistent headless Chromium instance (`--headless=new --user-data-dir=<configDir>/browser-profile`) driven over CDP WebSocket, hooking `XMLHttpRequest` / `fetch` on `geminiweb-pa.clients6.google.com/v1/processSession?RID=rpc` via `Runtime.addBinding({ name: '__geminiChunk' })` to stream live WebChannel Protobuf frames directly into Node.js.

## 6. `processSession` WebChannel Protobuf Framing

### Outbound Request Fields

Form body parameters include `req0___data__`, `req1___data__`, and `req2___data__` (`"IgIIAQ=="`). `req0___data__` and `req1___data__` are standard Base64-encoded binary Protobuf messages:

- `req0` (`f1`):
  - `f1.f2`: model identifier hex string (e.g. `56fdd199312815e2` or `e6fa609c3fa255c0`)
  - `f1.f8.f5.f1.f46`: `1` when Temporary Chat mode is enabled
  - `f1.f8.f5.f1.f50`: selected tool enum (`14` = Image/GIF, `11` = Video/GIF, `21` = Music)
  - `f1.f8.f5.f1.f72.f1`: conversation ID (`cid`) when continuing a multi-turn thread
  - `f1.f8.f5.f1.f80`: `model_number` (`6` Auto, `1` Hydrogen, `3` Neon, `8` Carbon)
  - `f1.f8.f5.f1.f81`: `thinking_level` (`1` Low, `4` Medium, `2` High)
  - `f1.f10.f7.f2.f2`: requested aspect ratio string (e.g. `"1:1"`, `"16:9"`)
  - `f1.f10.f7.f11`: `3` for image generation parameters
- `req1`: prompt text & attachment references.

### Inbound Response Stream (`RID=rpc`)

WebChannel emits length-prefixed JSON chunk arrays, where inner payloads contain Base64-encoded Protobuf packets:

- Envelope path: `f2.f7.f1.f4.f4`
  - `f2`: `[cid, rid]` conversation & response identifiers
  - `f5` (candidate):
    - `f1`: response candidate ID (`rcid`)
    - `f2.f1`: cumulative assistant response text
    - `f9.f1`: finish status (`2` = completed)
    - `f13`: rich content payload (generated images, videos, media URLs, metadata)
    - `f38.f1.f1`: cumulative reasoning / thoughts text
  - `f40`: actual served model identifier hex
  - `f43`: human-readable served model label (e.g. `"4 Hydrogen High"`, `"4 Neon High"`)
  - `f59`: served `model_number`
  - `f60`: served `thinking_level`
- End-of-stream WebChannel marker frame decodes to `[[7,["IgA="]]]`.

## 7. File Upload & Media Assets

- User attachments (images, PDFs, documents) upload via `https://content-push.googleapis.com/upload` (verified for multimodal image & document inspection) or clipboard/file-input injection in the browser engine.
- Generated full-resolution images/videos returned in `f13` rich content or DOM `lh3.googleusercontent.com` / media URLs are fetched using the active authenticated session cookies or browser context and exposed via OpenAI routes (`/v1/images/*`, `/v1/videos/*`) and MCP tools.

## 8. `executeGraphqlStream` (new Gemini UI, rolled out from 2026-12-01)

Accounts that receive the React/Base UI Gemini (see `docs/UI-ADAPTATION.md`) no longer use
`processSession`. The reply arrives on another WebChannel long poll on the same host:

- Forward channel: `POST https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream?VER=8&$httpHeaders=...&RID=<n>&CVER=22&X-HTTP-Session-Id=gsessionid&t=1`
  (`$httpHeaders` carries `Authorization: SAPISIDHASH ...`, `X-Goog-AuthUser`, `X-Goog-Api-Key` and a per-turn `X-Server-Token`).
- Back channel (the reply): `GET .../v1/executeGraphqlStream?gsessionid=...&RID=rpc&SID=...&TYPE=xmlhttp`, framed like `processSession`
  (`<length>\n[[seq,[payload]]]`), opened with `[[0,["c","<SID>","",8,15,30000]]]` and `[[1,["noop"]]]`.

Each payload is a JSON object, not base64 protobuf:

```json
{ "subscriptionId": "1", "event": { "payloadJson": "<JSON string>" } }
```

`payloadJson` parses to `{ "data": { "generate": { ... } } }`:

| Field | Meaning |
|---|---|
| `phase` | `ROUTED` (no text yet) -> `STREAMING` (several frames) -> `COMPLETED` |
| `conversationId` / `requestId` | `c_...` / `r_...` |
| `turn.request.query.text` | the prompt as sent |
| `turn.response.modelResponses[].textResponse.text` | reply as **raw markdown**, cumulative across frames |
| `turn.response.modelResponses[].thoughts` / `structuredThought` | thinking content when exposed |
| `turn.response.modelResponses[].completeness.state` | `STATE_PARTIAL` / `STATE_COMPLETE` |
| `turn.response.selectedResponseId` | `rc_...`, the candidate shown |
| `turn.response.finalResponse` | `true` once the text is final |
| `turn.response.modelAttributionName` | served model label, e.g. `4 Hydrogen`, `4 Hydrogen High`, `Nano Banana 2.1` |
| `turn.response.thinkingLevel` | `THINKING_LEVEL_STANDARD` / `THINKING_LEVEL_EXTENDED` |
| `error`, `turn.response.responseFailed`, `responseAborted` | failure reporting |

`decodeGraphqlFrame()` in `src/lib/proto.mjs` maps this to the same frame shape as the protobuf
decoder; `decodeAnyFrame()` chooses per payload type.
