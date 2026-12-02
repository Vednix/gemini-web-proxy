# HTTP transport: Gemini turns without driving the page

By default the proxy drives the Gemini page in Chromium: it opens a chat, picks the model,
pastes the prompt, clicks Send and reads the page's own stream. With **`GEMINI_WEB_TRANSPORT=http`**
it sends the request itself to the endpoint the Gemini page uses and reads the reply directly.
Measured 2026-12-02 (details below):

| | page (default) | http |
| --- | --- | --- |
| setup per turn (new chat, model switch, paste) | 2-7 s | 0.2-0.3 s |
| longest prompt read whole | ~100k tokens (32,000 characters in the chat box, the rest as an attached file that Gemini only searches above ~100k) | ~250k tokens (the 1 MiB `variablesJson` cap), inline |
| browser needed | always | only with attestation on (and for images/video) |
| UI breakage risk | menus, buttons and selectors | none (no clicks) |

## Settings (menu 13, Advanced settings, or `<configDir>/env`)

| variable | values | effect |
| --- | --- | --- |
| `GEMINI_WEB_TRANSPORT` | `page` (default) / `http` | how text turns reach Gemini |
| `GEMINI_WEB_ATTESTATION` | `auto` (default) / `on` / `off` | with `http`: `auto` uses Chromium only for Neon turns (below), every other text turn runs with no browser; `on` attests every turn; `off` never starts Chromium for text (Neon is then refused) |
| `GEMINI_WEB_HTTP_CLIENT` | `https` (default) / `cycletls` | network client for HTTP turns (see "CycleTLS") |

### Neon needs a browser (attestation `auto`)

Measured 2026-12-02: Gemini answers Hydrogen and Auto without any attestation, but **refuses Neon**
("I'm having a hard time fulfilling your request", "I seem to be encountering an error", "Sou
apenas uma IA com base em texto...") unless the BotGuard attestation was taken after
**human-like interaction** on the page. In a normal Chrome, the same prompt was answered when
typed at ~150 ms per key with the mouse moving, and refused when inserted at once or typed in a
burst; it was refused from the proxy every time before this. So in `auto` (and `on`), a Neon turn
first gets real mouse movement and a short phrase typed at a human pace into the composer
(cleared afterwards, ~4-6 s), then the attestation, then the HTTP request. Neon then answered on
both test accounts.

**Neon stalls and rate.** A Neon turn either starts streaming 5-10 s after Gemini routes it
(phase `ROUTED` -> `STREAMING`) or never does: Gemini ends it minutes later with "Generation did not
complete before the stream deadline". Measured 2026-12-02: ~30% of Neon turns stalled when spaced
2.5 minutes apart, 60-70% in bursts of 10, and after ~20 Neon turns in a few minutes one account
switched from stalling to refusing ("Sorry, something went wrong"). Hydrogen stalled once in the
same period. So Google tolerates a limited rate of automated Neon turns per account. The proxy:

- gives up on a turn still in `ROUTED` after 15 s + 1 s per 15k prompt characters (successful turns
  stream within ~10 s even with 200k characters), so the single stall retry comes in seconds;
- retries once on another pooled account; with `GEMINI_WEB_STALL_FALLBACK=off` the retry stays on
  Neon, otherwise it uses the fallback model (Hydrogen by default);
- spreading Neon turns over several accounts lowers the per-account rate; avoid bursts of Neon
  turns when testing.

The attestation comes from the page's `botguardBridge` on the new UI. The old UI registers no
bridges, but the same BotGuard code sits in its app namespace; the proxy finds the hash and the
BotGuard getter by their shape (minified names change with every build) and builds the session
headers in Node.

### One cookie jar per account

Cookies renewed over HTTP (browserless turns) go to `session.json` with `cookiesSource: "http"`;
the next Chromium start loads them into the profile before any page. Without that, a browser
presenting the pre-rotation cookies looked like a stolen session and **Google signed the account
out** (three sessions on 2026-12-02). Never let two clients renew the same session's cookies
independently.

### What still goes through the page

Image/video/music generation (`tool`) and requests with attachments (images, PDFs) use the page
path even with `GEMINI_WEB_TRANSPORT=http`; so does a prompt over the 1 MiB request cap. This is a
routing rule, not a fallback: an HTTP turn that fails returns its error (no silent retry on the
page, another account or another model inside the transport).

### Hardware

| mode | per account | notes |
| --- | --- | --- |
| `http` + attestation `off` | Node only: ~80 MB RSS measured on Windows, no idle CPU | a browser only during sign-in and for media turns; Neon refused |
| `http` + attestation `auto` | Node only, plus one headless Chromium while Neon turns run (it hibernates when idle) | the default |
| `http` + attestation `on` | + one headless Chromium (~0.9 GB Windows, ~1.6 GB Linux measured) | the tab stays idle; no page animations, menus or pasting |
| `page` | + one headless Chromium per active account, more CPU per turn | see README, "Hardware Requirements" |

### How the browserless context works

`src/lib/http-session.mjs`: the account's `session.json` cookies (Chromium saves its live cookies
there before hibernating), renewed every 10 minutes through `accounts.google.com/RotateCookies`
(what the signed-in page does), the page tokens (`PI9WOb` server token, `d2zJAe` API key, `GruApd`
experiment flags, `cfb2h` build) from `GET /app`, and the `x-goog-ext-*` session headers built by
`buildSessionExtHeaders()` (byte-identical to the page's for every model and level tried). A
stable per-account device id is kept in `session.json` (`httpDeviceId`).

## CycleTLS (Chrome's TLS fingerprint)

Node's TLS handshake does not look like Chrome's (JA3/JA4, HTTP/2 settings). Google accepted it as
of 2026-12-02. If that changes (connection resets, 403s or captchas on `geminiweb-pa.clients6.google.com`
while the same account works in a browser), switch the network client:

1. In the proxy folder (`%LOCALAPPDATA%\gemini-web-proxy` or `~/.local/share/gemini-web-proxy`):
   `npm install cycletls` (downloads its Go sidecar binary).
2. Set `GEMINI_WEB_HTTP_CLIENT=cycletls` (menu 13) and restart.
3. Optionally set `GEMINI_WEB_JA3` to the JA3 string of the Chrome version the account signed in
   with (`DEFAULT_CHROME_JA3` in `src/lib/http-transport.mjs` is a recent Chrome); keep the
   User-Agent consistent with it (the session's `userAgent`).

`createCycleTlsClient()` returns whole response bodies, so the back channel switches to
WebChannel's buffered mode (`CI=1`, one poll per chunk): replies arrive in larger steps. The
adapter is in the code but was **not exercised live** when it was written (the package was not
installed); test it before relying on it.

## If Google starts blocking

Check in this order, one change at a time (each is a setting, no code change):

1. Served model wrong or replies empty: `GEMINI_WEB_ATTESTATION=on` (Neon refused: check it is not `off`).
2. Connection-level refusals (TLS resets, 403 before any frame): `GEMINI_WEB_HTTP_CLIENT=cycletls`.
3. Request shape rejected (GraphQL errors such as an unknown `persistedQueryId`): Google changed the
   page's query; capture a turn from the page (`scripts/exp/http-turn.mjs` documents the fields,
   `docs/UI-ADAPTATION.md` the capture method) and update `buildTurnMessages()`.
4. Meanwhile `GEMINI_WEB_TRANSPORT=page` keeps the proxy working the old way.

## Protocol notes and measurements

### How the Gemini page sends a turn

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

### Attestation on demand

The page registers bridges on `globalThis['__bbxboq-bard-web']` (24 of them). One is
`botguardBridge.attestTurn({queryText, conversationId, parentRequestId, parentResponseId})`, which
returns `{botguardResponse (~2,000 chars), botguardSalt (16 random bytes, hex)}` in **4-11 ms**. The
attestation is bound to `sha(queryText + salt)` plus the conversation ids, so the request must carry
exactly the attested text. Other useful bridges: `googleApiBridge` (auth and session headers),
`processFileBridge.processFile` (uploads), `webChannelBridge` (the page's own channel).

### First results (2026-12-02, account `default`, Windows, Node `https`)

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

#### Long prompts over HTTP: read whole up to ~1 MiB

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

### Status (2026-12-02)

- Done: HTTP turns in the proxy (`src/lib/http-transport.mjs`), browserless context
  (`src/lib/http-session.mjs`), settings in menu 13. Both test accounts (one on the new Gemini UI,
  one on the old) are served by the same endpoint, so the HTTP path does not depend on the UI.
- Open: images and documents over HTTP (the page uploads to `push.clients6.google.com/upload` and
  references the file in the query), the CycleTLS client exercised live, and whether `http` +
  attestation `off` should become the default after a few days of real use.
