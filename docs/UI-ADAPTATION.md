# Adapting the proxy to Gemini Web UI changes

Gemini Web is not an API. The proxy drives the real page in Chromium the way a person would
(opens a new chat, picks the model and thinking level in the mode menu, enables a tool, pastes the
prompt, clicks Send) and reads the reply by intercepting the stream the page itself receives. Each
turn needs fresh BotGuard/WAA attestation from the live page, which is why the browser is involved
at all (plain HTTP calls were silently served by a weaker model).

So when Google changes the page, the proxy can break in two places:

1. **Driving the page**: selectors and interaction timing for menus, buttons and the editor.
2. **Reading the reply**: the stream URL and its payload format.

This guide records how both look today, how to find out what changed, and how to adapt without
dropping support for the previous UI. Google rolls new UIs out per account and per session, so the
proxy must keep working with **all** variants still in the field.

## The UIs in the field

| | `classic` | `base-ui` (rollout seen 2026-12-01) |
|---|---|---|
| Page shell | Angular | Angular, with React "islands" built on Base UI (scripts under `boq-bard-web/islands`) |
| Mode button | `button[data-test-id="bard-mode-menu-button"]` | same element, but `id="base-ui-..."` and StyleX classes (`x9f619 ...`) |
| Mode menu items | `gem-menu-item[data-test-id="bard-mode-option-<modelId>"]` | `div[role=menuitemradio][data-test-id="bard-mode-option-<modelId>"]` |
| Thinking level | `gem-menu-item[value="thinking_level"]`, submenu opens on ArrowRight | `div[role=menuitem]` "Thinking level", submenu opens on a **real** pointer hover |
| Tools button | `aria-label` "Upload & tools" | `aria-label` "Open input menu to select tools and upload types"; video and music sit under "More tools" |
| Aspect-ratio chip | `aria-label` "Aspect ratio[, 1:1]" | no aria-label until a ratio is picked; text "Aspect ratio"; options read "crop_square 1:1", "crop_9_16 9:16" |
| New chat | `gem-nav-list-item[data-test-id="new-chat-button"]` | `a[data-test-id="new-chat-button"]` |
| Conversation turns | `<user-query>`, `<model-response>` | `[data-test-id="user-query"]`, `[data-test-id="model-response"]` |
| Reply stream | XHR `.../processSession?...RID=rpc` | XHR `.../v1/executeGraphqlStream?...RID=rpc` |
| Payload | base64 protobuf (`decodeStreamFrame`) | JSON GraphQL subscription event (`decodeGraphqlFrame`) |

Both streams are Google **WebChannel** long polls on `geminiweb-pa.clients6.google.com`: the
response body is a sequence of `<length>\n[[seq,[payload]]]` frames, parsed by
`WebChannelStreamParser` (`src/lib/proto.mjs`). Only the payload differs, and `decodeAnyFrame()`
picks the decoder: a string goes to the protobuf decoder, an object to the GraphQL one.

### Which UI does an account get?

- Log line when a tab loads: `Gemini UI for this account: base-ui.` (or `classic`).
- `GET /health` -> `accounts[].uiVariant` (`classic` / `base-ui`) and `accounts[].replyTransport`
  (`processSession` / `executeGraphqlStream`, set by the last decoded reply frame).

The UI variant is **diagnostics only**. Do not branch the code on it unless there is no way to
write one selector or one interaction that serves every variant (see the principles below).

## Principles

1. **Match what is stable, not the component name.** `data-test-id`, ARIA roles and visible text
   survived the 2026-12 rewrite; Angular tag names (`gem-menu-item`, `model-response`) did not.
   Write selectors such as `[data-test-id^="bard-mode-option-"]` or
   `[role="menuitemradio"]:not([data-test-id^="bard-mode-option-"])` that hold in every UI.
2. **Add, never replace.** When a new UI needs a different selector, add it next to the old one
   (`'gem-menu-item[value="thinking_level"]' || [role=menuitem] with text "Thinking level"`).
   Keep a comment that says which UI each alternative is for.
3. **Branch only when the interaction itself differs**, and make the fallback order explicit: for
   example "real hover first (new UI); if the submenu did not open, ArrowRight (classic UI)".
4. **Fail with a clear error, not a timeout.** If a control truly is missing, say what was missing
   and what the page offered (see `createModelNotInMenuError`, `createSignedOutError`).
5. **Decode into one shape.** A new reply format gets its own decoder returning exactly the fields
   `decodeStreamFrame` returns (`text` cumulative, `thoughts`, `finished`, `cid`/`rid`/`rcid`,
   `mediaUrls`, `servedModelLabel`, `servedThinkingLevel`, `errorMessage`), so deltas, SSE,
   tool-call emulation, fallbacks and usage stay untouched.

## Timing pitfalls (seen on a GPU-less VM; invisible on a fast desktop)

- **Menus slide in.** Clicking the first rect you read hits the wrong item. Read the option until
  its rect is identical twice (`_readSettled`) before clicking.
- **The first click after a re-render can be swallowed.** Right after "New chat" the mode button,
  and right after enabling a tool the aspect chip, sometimes ignore the first click. Retry a few
  short times (`openMenu`, the chip loop in `_selectAspectRatio`) instead of one long wait.
- **Menu buttons toggle.** Clicking the mode button while its menu is still open closes it. Check
  `menuIsOpen()` first, and close every menu level before typing (one Escape only closes the
  thinking submenu).
- **React needs real input events.** Synthetic `pointerenter`/`mouseenter` from page JS did not
  open the new thinking submenu; `Input.dispatchMouseEvent` (`mouseMoved`) did.
- **Decorative animations burn CPU without a GPU.** Infinite CSS animations are paused by
  `PAUSE_INFINITE_ANIMATIONS_SCRIPT`; finite ones (menus) must keep running.
- **The chat box keeps at most 32,000 characters** (both UIs, measured 2026-12-01) and silently drops the rest. Longer prompts go as an attached `full-request.txt` with the tool definitions, format reminder and end of the prompt repeated inline (`overflowPromptToFile`, `GEMINI_WEB_INLINE_PROMPT_MAX`). Re-measure after a UI change: paste N characters into an idle editor and read back its length.
- **Large prompts are slow to paste.** CDP timeouts scale with the prompt size in
  `_insertPromptAndSend`.

`GEMINI_WEB_DEBUG=1` logs the step timings of each model switch
(`Model UI selection: ... steps=open=..,option=..,submenu=..,level=..,closed=..`) and the aspect-ratio
outcome, which is the fastest way to see which step waits out a timeout.

## When something breaks: investigation recipe

1. **Confirm it is the UI.** Check `/health` (`uiVariant`, `replyTransport`, `signedOut`) and the
   proxy log. Typical symptoms: `Could not switch Gemini Web to ...`, `... did not start answering
   within ...s` on every turn of one account while another works, tool/aspect controls "not found".
2. **Free the account's profile.** One profile cannot be open in two Chromes: keep the account out
   of the pool (`GEMINI_WEB_ACCOUNTS=` listing the others) or stop the proxy.
3. **Trace the reply.** Run
   `node scripts/ui-probe/trace-reply.mjs --account <id> --out ui-trace`. It prints the page's UI
   variant, every request after Send (marking those whose body contains a unique marker), saves
   the raw stream chunks hooked at XHR level (`stream-chunks.json`) and a screenshot. A new stream
   URL or a payload that is neither base64 nor `{event: {payloadJson}}` means a new decoder.
   The output contains conversation ids and auth headers: keep it local, never commit it.
4. **Inspect the controls.** With the tab idle, list what the page exposes instead of guessing:
   `[...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]')]`
   with `getAttribute('data-test-id')`, `aria-*` and `innerText`; open menus with
   `Input.dispatchMouseEvent` clicks; look for the element under a point with
   `document.elementFromPoint`. Check whether a click target sits inside the expected element.
5. **Adapt** following the principles above, keeping every previous selector.
6. **Test** (below) on an account with the new UI **and** one with the old UI.

## Verification checklist

Unit tests (`npm test`) cover both decoders with synthetic frames (`test/graphql-stream.test.mjs`
for the new format). Never commit captured traffic: build synthetic fixtures with the same shape.

Live, on each UI variant (`node test/smoke.mjs` covers part of it, `GEMINI_WEB_ACCOUNT=<id>`):

- [ ] Plain chat; consecutive chats keep `setup` around 2-3 s (log line `[setup ... (chat x, model y)]`).
- [ ] Markdown with a fenced code block comes back verbatim.
- [ ] `stream: true` returns several SSE content chunks.
- [ ] `reasoning_effort: high` is served with the High label (`gemini_web.served_model`).
- [ ] Switching Hydrogen -> Neon -> Hydrogen works without "did not switch" warnings.
- [ ] A request with `tools` returns `tool_calls`.
- [ ] Images in 1:1, 16:9 and 9:16 come back with matching dimensions.
- [ ] One video (16:9) completes (counts against the account's daily Veo allowance).
- [ ] `/health` shows the expected `uiVariant` and `replyTransport`.
