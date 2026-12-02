# Experiment: Gemini turns over HTTP, the browser only for attestation

Branch `exp/cycletls-attestation`, started 2026-12-02. Goal: keep Chromium only for what needs a
real browser (BotGuard attestation) and send the turn itself over HTTP (later through CycleTLS
with Chrome's JA3), instead of driving the page (menus, paste, Send, reading the stream back).

Script: `scripts/exp/http-turn.mjs --profile <browser-profile dir of a running proxy Chrome>`.
It talks to the running proxy Chrome over DevTools only to read cookies, page tokens and (unless
`--no-attest`) one attestation, then opens the WebChannel session, sends the turn and reads the
reply with Node's `https`.

## How the new UI (base-ui) sends a turn

Captured 2026-12-02 from the proxy's own tab (`executeGraphqlStream`, WebChannel `VER=8`):

1. **Open**: `POST https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream?VER=8&$httpHeaders=<h>&RID=<n>&CVER=22&X-HTTP-Session-Id=gsessionid&zx=..&t=1`
   with body `headers=<session headers>&count=0`. The response carries `[[0,["c","<SID>",...]]]`
   and the `X-HTTP-Session-Id` header (`gsessionid`).
   - `$httpHeaders` (URL): `Authorization: SAPISIDHASH <ts>_<sha1> SAPISID1PHASH .. SAPISID3PHASH ..`
     (sha1 of `"<ts> <cookie> https://gemini.google.com"` with `SAPISID`, `__Secure-1PAPISID`,
     `__Secure-3PAPISID`), `X-Goog-AuthUser`, `X-Goog-Api-Key` (WIZ `d2zJAe`), `X-Server-Token`
     (WIZ `PI9WOb`).
   - `headers` (body): the same plus `X-WebChannel-Content-Type: application/json`, the
     `x-goog-ext-525001261-bin` / `-73010989-bin` / `-525005358-bin` / `-73010990-bin` headers and
     `x-gemini-mendel-flags` (WIZ `GruApd`). The page builds the `x-goog-ext` set with
     `googleApiBridge.getBardBidiSessionMetadata({modeId, modeCategory, thinkingLevel, isTemporaryChat})`:
     **the model and thinking level travel here**. Without these headers Gemini answered every
     model as `MODE_CATEGORY_AUTO` / `THINKING_LEVEL_STANDARD` with no `modelAttributionName`
     (a silent downgrade).
2. **Turn**: `POST ...?VER=8&$httpHeaders=..&gsessionid=..&SID=..&RID=<n+1>&AID=0&zx=..&t=1`, body
   `count=2&ofs=0&req0___data__=<sessionRequest JSON>&req1___data__=<start JSON>`:
   - `req0.sessionRequest.initialRequest`: `clientMetadata {locale, requestSource: 1, modeId, turnId}`
     and `sessionStart.bard.requestTemplate` = the request below.
   - `req1.start`: `subscriptionId "1"`, `persistedQueryId "2/5+VGYqHznmDz5pYN+dbuu+q6pTQtSfVt2rFq6/CkYEU="`,
     `operationName "graphqlSubscriptionChatTransportSubscription"`, `variablesJson`
     `{input: {request, clientTurnId}, isAgentDirectMessage: false}`.
   - The request: `requestedModeId` (hex model id), `requestedModeCategory`
     (Hydrogen `MODE_CATEGORY_FAST`, Neon `MODE_CATEGORY_PRO`, Auto `MODE_CATEGORY_AUTO`; others
     seen: `ULTRA`, `FLASH_PLUS`, `FLASH_LITE`, `FAST_DYNAMIC_THINKING`, `THINKING`),
     `requestedThinkingLevel` (`THINKING_LEVEL_STANDARD` = menu Low, `_MEDIUM`, `_EXTENDED` = High,
     `_DEEP_THINK`), `query.text`, `clientTurnId` (`client:chat:["document-<uuid>","attempt","<uuid>","1"]`),
     `clientCapabilities ["AST","SIMPLIFIED_CONVERSATION_TURN_CONTRACT","MULTI_MODE_PICKER"]`,
     and optionally `botguardResponse` + `botguardSalt`.
3. **Reply**: back channel `GET ...?VER=8&gsessionid=..&RID=rpc&SID=..&AID=<last seq>&CI=0&TYPE=xmlhttp`,
   the same frames the proxy already decodes (`decodeGraphqlFrame`); re-opened with the last
   sequence number until phase `COMPLETED`.

## Attestation on demand

The page registers bridges on `globalThis['__bbxboq-bard-web']` (24 of them). One is
`botguardBridge.attestTurn({queryText, conversationId, parentRequestId, parentResponseId})`, which
returns `{botguardResponse (~2,000 chars), botguardSalt (16 random bytes, hex)}` in **4-11 ms**. The
attestation is bound to `sha(queryText + salt)` plus the conversation ids, so the request must carry
exactly the attested text. Other useful bridges: `googleApiBridge` (auth and session headers),
`processFileBridge.processFile` (uploads), `webChannelBridge` (the page's own channel).

## Results (2026-12-02, account `default`, Windows, Node `https`)

| request | served (from the reply) | time |
| --- | --- | --- |
| Hydrogen, Low / Medium / High, attested | `4 Hydrogen` / `4 Hydrogen Medium` / `4 Hydrogen High` (`THINKING_LEVEL_STANDARD` / `_MEDIUM` / `_EXTENDED`) | 4.5-7 s (one 86 s outlier, Gemini's own slow start) |
| the same **without** attestation | the same models and levels, correct code | 4.5-6 s |
| Neon, attested or not | `4 Neon`, but Gemini's error banner | 2-4 s |
| Neon through the normal page path, same minute | the same error banner | |
| any model **without** the session headers | `MODE_CATEGORY_AUTO`, no model name (downgraded) | 3 s |

So, today:

- A turn sent over plain HTTP is served by the requested model and thinking level and returns
  the raw markdown, in a fraction of the page path's time (setup + paste + Send + read was
  10-20 s per turn).
- The attestation was **not** required for Hydrogen on this endpoint: the session headers decide
  the routing. It is cheap to get while a browser runs (4-11 ms) and may lower the risk score, so
  keep sending it when available. Google may start enforcing it at any time.
- Node's own TLS was accepted (no JA3 check seen yet); CycleTLS is not needed for this to work
  today but remains the way to look like Chrome on the wire.
- Neon failed on both paths for this account at the time (Gemini side).

### Long prompts over HTTP: read whole up to ~1 MiB

The page path is limited by its editor (32,000 characters) and by how Gemini treats an attached
file (read whole only up to ~100k tokens, searched above; see `docs/MODELS.md`). Over HTTP the
prompt goes in the request itself. The same measurement prompts (`scripts/measure-limits.mjs
--write-prompt`), sent inline with `--prompt-file`, Hydrogen Medium:

| prompt | answer | time |
| --- | --- | --- |
| 50k tokens (200k chars) | all five correct, missing markers included | 10 s |
| 100k tokens (400k chars) | all five correct | 14 s |
| 200k tokens (800k chars) | all five correct | 22 s |
| 240k tokens (960k chars) | all five correct | 26 s |
| 500k tokens (2M chars) | GraphQL error `variablesJson exceeds 1 MiB limit` | |

So inline text is read **whole** up to the 1 MiB cap of `variablesJson` (about 250k tokens of
English text); the page path only reads ~100k of an attachment. The text must be in
`variablesJson`: with it only in the session request, the model saw no text at all. Above 1 MiB a
request still needs an attachment.

## What still needs the browser, and how to drop it

| needed for | today | without Chromium |
| --- | --- | --- |
| attestation | `botguardBridge.attestTurn` | not required today (above); keep optional |
| cookies (rotated by Chrome) | `Network.getCookies` | `accounts.google.com/RotateCookies` over HTTP (to test) |
| page tokens (`PI9WOb`, `d2zJAe`, `GruApd`, `cfb2h`) | `WIZ_global_data` | `GET /app` HTML, already parsed by `extractWizTokens` |
| `x-goog-ext-*` session headers | `getBardBidiSessionMetadata` | rebuild the small protobuf (model, category, thinking level, locale, build, time zone, a UUID) |

## Next steps

1. Build the session headers in Node and confirm a turn with no browser call at all.
2. Cookie rotation over HTTP, so a browserless account stays signed in.
3. CycleTLS transport (`--transport cycletls`) with the JA3/headers of the Chrome version the
   cookies came from.
4. Attachments: the page uploads to `push.clients6.google.com/upload` (resumable) and references
   the file in the query; over HTTP they are only needed for prompts over 1 MiB, and for images
   and documents.
5. Old-UI accounts (`processSession`, protobuf, `f4` attestation): check whether the GraphQL
   endpoint serves them too.
6. Then a `GEMINI_WEB_TRANSPORT=http` engine mode next to the page-driving one, falling back to
   the page when the HTTP path fails.
