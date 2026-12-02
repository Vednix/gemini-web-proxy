/**
 * Gemini turns over HTTP (GEMINI_WEB_TRANSPORT=http): the request goes straight to the
 * WebChannel endpoint the new Gemini UI uses (`executeGraphqlStream`) instead of being typed
 * into the page. See docs/HTTP-TRANSPORT.md for the protocol and the measurements.
 *
 * A turn needs a context (cookies, page tokens, session headers, optionally a BotGuard
 * attestation); `runHttpTurn` takes it from a provider so it can come from a running browser
 * (today) or from plain HTTP calls. The network itself is pluggable too: Node's https by default,
 * CycleTLS (Chrome's TLS fingerprint) when GEMINI_WEB_HTTP_CLIENT=cycletls.
 */
import crypto from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { computeTextDelta, decodeGraphqlFrame, WebChannelStreamParser } from './proto.mjs';

export const GEMINI_ORIGIN = 'https://gemini.google.com';
export const GRAPHQL_STREAM_URL = 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream';
const PERSISTED_QUERY_ID = '2/5+VGYqHznmDz5pYN+dbuu+q6pTQtSfVt2rFq6/CkYEU=';
const OPERATION_NAME = 'graphqlSubscriptionChatTransportSubscription';
/** `variablesJson` is capped server-side ("variablesJson exceeds 1 MiB limit"). */
export const VARIABLES_JSON_MAX = 1024 * 1024;

/** The page's mode category per model id (captured 2026-12-02). */
export const MODE_CATEGORY = Object.freeze({
  '56fdd199312815e2': 'MODE_CATEGORY_FAST', // 4 Hydrogen
  e6fa609c3fa255c0: 'MODE_CATEGORY_PRO', // 4 Neon
  '95a4c0abcba24364': 'MODE_CATEGORY_ULTRA', // Carbon (not verified)
  '8c46e95b1a07cecc': 'MODE_CATEGORY_AUTO', // Auto
  cf41b0e0dd7d53e5: 'MODE_CATEGORY_FLASH_LITE', // 3.5 Flash-Lite
});

/** reasoning_effort -> the page's thinking level ("Low" in the menu is STANDARD, "High" EXTENDED). */
export const THINKING_LEVEL = Object.freeze({
  low: 'THINKING_LEVEL_STANDARD',
  medium: 'THINKING_LEVEL_MEDIUM',
  high: 'THINKING_LEVEL_EXTENDED',
});

export function modeCategoryFor(model) {
  return MODE_CATEGORY[model?.modelId] || 'MODE_CATEGORY_AUTO';
}

export function thinkingLevelFor(model) {
  return THINKING_LEVEL[model?.thinkingKey] || 'THINKING_LEVEL_STANDARD';
}

// ---- session headers (x-goog-ext-*), built without the page -----------------------------------

/** Protobuf enums inside x-goog-ext-525001261-bin (decoded from the page, 2026-12-02). */
const CATEGORY_CODE = Object.freeze({ MODE_CATEGORY_FAST: 1, MODE_CATEGORY_PRO: 3, MODE_CATEGORY_AUTO: 4 });
const THINKING_CODE = Object.freeze({ THINKING_LEVEL_STANDARD: 1, THINKING_LEVEL_EXTENDED: 2, THINKING_LEVEL_MEDIUM: 4 });
/** Field 9: a fixed packed list the page sends (header capabilities). */
const HEADER_CAPABILITIES = Buffer.from('04211605060810131426', 'hex');

function varint(n) {
  const out = [];
  let v = Number(n) >>> 0;
  while (v > 127) {
    out.push((v & 127) | 128);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}
const pbVarint = (field, n) => Buffer.concat([varint((field << 3) | 0), varint(n)]);
const pbBytes = (field, buf) => {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]);
};

/**
 * The x-goog-ext-* headers the page sends when it opens the channel
 * (googleApiBridge.getBardBidiSessionMetadata). They select the model: without them every request
 * was answered by the Auto router. `deviceId` is a per-install UUID (keep it stable per account).
 */
export function buildSessionExtHeaders({ model, locale = 'en', temporaryChat = true, build, timeZone, deviceId }) {
  const category = CATEGORY_CODE[modeCategoryFor(model)];
  const thinking = THINKING_CODE[thinkingLevelFor(model)];
  const parts = [
    pbVarint(1, 1),
    pbBytes(5, model.modelId),
    pbBytes(7, locale),
    pbVarint(8, temporaryChat ? 1 : 0),
    pbBytes(9, HEADER_CAPABILITIES),
    ...(category ? [pbVarint(15, category)] : []),
    ...(thinking ? [pbVarint(16, thinking)] : []),
    ...(deviceId ? [pbBytes(17, deviceId)] : []),
    ...(build ? [pbBytes(18, pbBytes(1, build))] : []),
    ...(timeZone ? [pbBytes(28, timeZone)] : []),
  ];
  return {
    'x-goog-ext-525001261-bin': Buffer.concat(parts).toString('base64'),
    'x-goog-ext-73010989-bin': '',
    'x-goog-ext-525005358-bin': Buffer.concat([pbBytes(1, ''), pbVarint(2, 1)]).toString('base64'),
    'x-goog-ext-73010990-bin': '',
  };
}

/**
 * `Authorization` for Google One Platform APIs: SAPISIDHASH and its 1P/3P variants, each
 * `<ts>_<sha1("<ts> <cookie> <origin>")>`.
 */
export function sapisidAuthorization(cookies, { origin = GEMINI_ORIGIN, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const value = (name) => cookies.find((c) => c.name === name)?.value;
  const parts = [];
  for (const [label, name] of [
    ['SAPISIDHASH', 'SAPISID'],
    ['SAPISID1PHASH', '__Secure-1PAPISID'],
    ['SAPISID3PHASH', '__Secure-3PAPISID'],
  ]) {
    const v = value(name);
    if (!v) continue;
    const hash = crypto.createHash('sha1').update(`${nowSec} ${v} ${origin}`).digest('hex');
    parts.push(`${label} ${nowSec}_${hash}`);
  }
  if (!parts.length) throw Object.assign(new Error('No SAPISID cookie: the account is not signed in.'), { code: 'session_signed_out', statusCode: 401 });
  return parts.join(' ');
}

/** Cookies that apply to geminiweb-pa.clients6.google.com (domain .google.com and the host). */
export function cookieHeaderFor(cookies, host = 'geminiweb-pa.clients6.google.com') {
  return cookies
    .filter((c) => {
      const d = String(c.domain || '').replace(/^\./, '');
      return !d || host === d || host.endsWith(`.${d}`);
    })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

export function newClientTurnId() {
  return `client:chat:${JSON.stringify([`document-${crypto.randomUUID()}`, 'attempt', crypto.randomUUID(), '1'])}`;
}

/** The two WebChannel messages of a turn: the session request and the GraphQL subscription. */
export function buildTurnMessages({ text, model, turnId = newClientTurnId(), attestation = null, locale = 'en', darkMode = true, temporaryChat = true }) {
  const modeId = model?.modelId;
  if (!modeId) throw new Error('HTTP transport: the model has no Gemini model id.');
  const request = {
    enableTokenStreaming: true,
    disableQuiz: false,
    clientCapabilities: ['AST', 'SIMPLIFIED_CONVERSATION_TURN_CONTRACT', 'MULTI_MODE_PICKER'],
    requestedModeId: modeId,
    requestedModeCategory: modeCategoryFor(model),
    requestedThinkingLevel: thinkingLevelFor(model),
    smartModelSelectionEnabled: true,
    memoryOptions: { retrievalMode: 'RETRIEVAL_MODE_ENABLED' },
    isPersonalContextDisabled: false,
    // Temporary chat: kept out of the account's history (what the page's "Turn on temporary chat"
    // sends; the session header flag alone still saved every chat).
    ...(temporaryChat ? { isTemporaryChat: true } : {}),
    clientTheme: darkMode ? 'CLIENT_THEME_DARK' : 'CLIENT_THEME_LIGHT',
    uiProperties: { darkModeEnabled: darkMode },
    query: { text: String(text ?? ''), isZeroStatePrompt: false },
    identifiers: {},
    clientTurnId: turnId,
    ...(attestation?.botguardResponse && attestation?.botguardSalt
      ? { botguardResponse: attestation.botguardResponse, botguardSalt: attestation.botguardSalt }
      : {}),
  };
  const variablesJson = JSON.stringify({ input: { request, clientTurnId: turnId }, isAgentDirectMessage: false });
  const req0 = {
    sessionRequest: {
      initialRequest: {
        clientSessionTimeUsec: '0',
        clientMetadata: { locale, requestSource: 1, modeId, turnId },
        sessionStart: { bard: { requestTemplate: request, interactionMode: 'BARD_INTERACTION_MODE_CLASSIC' } },
      },
    },
  };
  const req1 = { start: { subscriptionId: '1', persistedQueryId: PERSISTED_QUERY_ID, operationName: OPERATION_NAME, variablesJson } };
  return { req0, req1, variablesJsonLength: variablesJson.length, turnId };
}

/** Whether a prompt fits in one HTTP turn (the text travels inside `variablesJson`). */
export function fitsHttpTurn(text) {
  // JSON escaping of the text plus ~2 KB of request fields (and a possible 2 KB attestation).
  return JSON.stringify(String(text ?? '')).length + 8000 < VARIABLES_JSON_MAX;
}

// ---- network clients ---------------------------------------------------------------------------

// No keep-alive: a pooled connection left idle between turns (90 s) was closed silently on the way
// and the next request failed with ECONNRESET / ETIMEDOUT. A fresh TLS connection costs ~100 ms.
const connectionAgent = new https.Agent({ keepAlive: false, maxSockets: 32 });

/**
 * Node's https. Streams the response body to `onData`. The default client: Google accepted it
 * as of 2026-12-02 (no TLS fingerprint check seen).
 */
export function createNodeHttpClient() {
  return {
    name: 'https',
    streaming: true,
    request({ method, url, headers, body = null, signal, onData, timeoutMs = 300000 }) {
      return new Promise((resolve, reject) => {
        const req = https.request(
          url,
          {
            method,
            agent: connectionAgent,
            signal,
            headers: { ...headers, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
          },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              text += chunk;
              onData?.(chunk);
            });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)));
        if (body != null) req.write(body);
        req.end();
      });
    },
  };
}

/**
 * CycleTLS (Go sidecar, npm package `cycletls`): the request goes out with Chrome's TLS/JA3 and
 * HTTP/2 fingerprint instead of Node's. Optional: only loaded when GEMINI_WEB_HTTP_CLIENT=cycletls
 * and the package is installed next to the proxy (`npm install cycletls`). It returns whole
 * bodies, so the back channel runs in WebChannel's buffered mode (CI=1: one poll per chunk).
 * See docs/HTTP-TRANSPORT.md, "CycleTLS".
 */
export async function createCycleTlsClient({ ja3 = process.env.GEMINI_WEB_JA3 || DEFAULT_CHROME_JA3, userAgent } = {}) {
  let initCycleTLS;
  try {
    ({ default: initCycleTLS } = await import('cycletls'));
  } catch {
    throw new Error('GEMINI_WEB_HTTP_CLIENT=cycletls needs the optional package: run `npm install cycletls` in the proxy folder.');
  }
  const cycle = await initCycleTLS();
  return {
    name: 'cycletls',
    streaming: false,
    async request({ method, url, headers, body = null, signal, onData, timeoutMs = 300000 }) {
      if (signal?.aborted) throw new Error('aborted');
      const res = await cycle(
        url,
        { body: body ?? '', ja3, userAgent: userAgent || headers['User-Agent'], headers, timeout: Math.ceil(timeoutMs / 1000), disableRedirect: true },
        method.toLowerCase(),
      );
      const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
      if (text) onData?.(text);
      const lower = Object.fromEntries(Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
      return { status: res.status, headers: lower, text };
    },
    close: () => cycle.exit(),
  };
}

/** Chrome 13x-15x JA3 (TLS 1.3, GREASE-free form CycleTLS expects). Override with GEMINI_WEB_JA3. */
export const DEFAULT_CHROME_JA3 =
  '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0';

let sharedClient = null;
export async function getHttpClient(config = {}) {
  if (sharedClient) return sharedClient;
  const kind = String(config.httpClient || process.env.GEMINI_WEB_HTTP_CLIENT || 'https').toLowerCase();
  sharedClient = kind === 'cycletls' ? await createCycleTlsClient() : createNodeHttpClient();
  return sharedClient;
}

// ---- one turn ----------------------------------------------------------------------------------

function zx() {
  return Math.random().toString(36).slice(2, 14);
}

function httpError(message, { statusCode = 502, code = 'gemini_http_error' } = {}) {
  return Object.assign(new Error(message), { statusCode, code, errorCode: code });
}

/**
 * Runs one turn over HTTP and returns the same shape as GeminiTab.runTurn
 * ({text, thoughts, cid, rid, rcid, servedModelLabel, servedThinkingLevel, timings, mediaUrls, truncated}).
 *
 * `context`: { cookies, userAgent, serverToken, apiKey, authUser, locale, mendel, extHeaders, attestation }.
 */
export async function runHttpTurn({
  context,
  prompt,
  model,
  client,
  signal = null,
  onDelta = null,
  timeoutMs = 300000,
  firstContentTimeoutMs = 90000,
  outputIdleMs = 120000,
  log = null,
  turnId = newClientTurnId(),
  contextMs = null,
  temporaryChat = true,
  routedStallMs = 0,
}) {
  const startedAt = Date.now();
  const text = String(prompt ?? '');
  const { req0, req1, variablesJsonLength } = buildTurnMessages({ text, model, turnId, attestation: context.attestation, locale: context.locale || 'en', temporaryChat });
  if (variablesJsonLength > VARIABLES_JSON_MAX) {
    throw httpError(`Prompt too long for one Gemini request (${Math.round(variablesJsonLength / 1024)} KiB of the 1024 KiB allowed).`, { statusCode: 413, code: 'prompt_too_long' });
  }

  const auth = sapisidAuthorization(context.cookies);
  const urlHeaders = [`Authorization:${auth}`, `X-Goog-AuthUser:${context.authUser ?? '0'}`, `X-Goog-Api-Key:${context.apiKey}`, `X-Server-Token:${context.serverToken}`, ''].join('\r\n');
  const sessionHeaders = [
    `Authorization:${auth}`,
    `X-Goog-AuthUser:${context.authUser ?? '0'}`,
    `X-Goog-Api-Key:${context.apiKey}`,
    `X-Server-Token:${context.serverToken}`,
    'X-WebChannel-Content-Type:application/json',
    ...Object.entries(context.extHeaders || {}).map(([k, v]) => `${k}:${v}`),
    ...(context.mendel ? [`x-gemini-mendel-flags:${context.mendel}`] : []),
    '',
  ].join('\r\n');
  const baseHeaders = {
    'User-Agent': context.userAgent,
    Origin: GEMINI_ORIGIN,
    Referer: `${GEMINI_ORIGIN}/`,
    Cookie: cookieHeaderFor(context.cookies),
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept-Language': `${context.locale || 'en'},en-US;q=0.9,en;q=0.8`,
    ...(context.clientHints || {}),
  };
  const hh = encodeURIComponent(urlHeaders);
  let rid = Math.floor(Math.random() * 90000) + 10000;

  const turnAbort = new AbortController();
  const onOuterAbort = () => turnAbort.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const call = (method, url, body, onData) => client.request({ method, url, headers: baseHeaders, body, signal: turnAbort.signal, onData, timeoutMs });

  try {
    // 1. Open the channel. Its first message carries the session headers, which pick the model.
    const open = await call('POST', `${GRAPHQL_STREAM_URL}?VER=8&$httpHeaders=${hh}&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid&zx=${zx()}&t=1`, `headers=${encodeURIComponent(sessionHeaders)}&count=0`);
    if (open.status === 401 || open.status === 403) throw httpError(`Gemini rejected the session (HTTP ${open.status}); sign in again (menu 3).`, { statusCode: 401, code: 'session_signed_out' });
    if (open.status >= 400) throw httpError(`Gemini channel open failed: HTTP ${open.status} ${open.text.slice(0, 160)}`);
    const sid = /"c","([^"]+)"/.exec(open.text)?.[1];
    const gsessionid = open.headers['x-http-session-id'];
    if (!sid || !gsessionid) throw httpError('Gemini channel open returned no session id.');
    const openedAt = Date.now();

    // 2. Read the reply on the back channel (a long poll, re-opened with the last frame seen),
    //    then send the turn on the forward channel.
    let state = { text: '', thoughts: '', cid: null, rid: null, rcid: null, served: null, level: null, mediaUrls: new Set() };
    let finished = false;
    let truncated = false;
    let lastSeq = 0;
    let firstContentAt = null;
    let lastOutputAt = null;
    let failure = null;
    const seen = new Set();
    let pollAbort = null;
    // What the stream showed, for a turn that never answers (logged; raw frames with GEMINI_WEB_STALL_DUMP).
    const stats = { polls: 0, frames: 0, decoded: 0, phases: [], lastFrameAt: null, noops: 0 };
    const dumpDir = process.env.GEMINI_WEB_STALL_DUMP || '';
    const raw = dumpDir ? [] : null;

    const onItems = (items) => {
      for (const item of items) {
        stats.frames += 1;
        stats.lastFrameAt = Date.now();
        if (item.payload === 'noop' || (Array.isArray(item.payload) && item.payload[0] === 'noop')) stats.noops += 1;
        if (raw && raw.length < 500) raw.push({ t: Date.now(), seq: item.seq, payload: item.payload });
        const seq = Number(item.seq);
        if (Number.isFinite(seq)) {
          if (seen.has(seq)) continue;
          seen.add(seq);
          lastSeq = Math.max(lastSeq, seq);
        }
        const pj = item.payload?.event?.payloadJson;
        if (typeof pj === 'string' && pj.includes('"errors"') && !pj.includes('"generate"')) {
          let message = pj.slice(0, 300);
          try {
            message = JSON.parse(pj).errors?.map((e) => e.message).join('; ') || message;
          } catch {}
          failure = httpError(`Gemini rejected the request: ${message}`, { statusCode: /exceeds/.test(message) ? 413 : 502 });
          continue;
        }
        const f = decodeGraphqlFrame(item.payload);
        if (!f) continue;
        stats.decoded += 1;
        if (f.phase && stats.phases[stats.phases.length - 1] !== f.phase) {
          stats.phases.push(f.phase);
          if (f.phase === 'ROUTED' && !stats.routedAt) stats.routedAt = Date.now();
          if (f.phase === 'STREAMING' && !stats.streamingAt) stats.streamingAt = Date.now();
        }
        if (f.cid) state.cid = f.cid;
        if (f.rid) state.rid = f.rid;
        if (f.rcid) state.rcid = f.rcid;
        if (f.servedModelLabel) state.served = f.servedModelLabel;
        if (f.servedThinkingLevel) state.level = f.servedThinkingLevel;
        for (const u of f.mediaUrls || []) state.mediaUrls.add(u);
        if (f.errorMessage && !f.text) {
          failure = httpError(`Gemini reported an error: ${f.errorMessage}`, { statusCode: 503, code: 'gemini_error' });
          continue;
        }
        let thinkingDelta = '';
        let contentDelta = '';
        if (f.thoughts != null) {
          const r = computeTextDelta(state.thoughts, f.thoughts);
          thinkingDelta = r.delta;
          state.thoughts = r.nextText;
        }
        if (f.text != null) {
          const r = computeTextDelta(state.text, f.text);
          contentDelta = r.delta;
          state.text = r.nextText;
        }
        if ((thinkingDelta || contentDelta) && firstContentAt == null) firstContentAt = Date.now();
        if (contentDelta || thinkingDelta) lastOutputAt = Date.now();
        if ((thinkingDelta || contentDelta) && typeof onDelta === 'function') {
          try {
            onDelta({ thinkingDelta, contentDelta, frame: f });
          } catch {}
        }
        if (f.finished) finished = true;
      }
      if (finished || failure) pollAbort?.abort();
    };

    const buffered = client.streaming === false;
    const back = (async () => {
      while (!finished && !failure && !turnAbort.signal.aborted) {
        const parser = new WebChannelStreamParser();
        stats.polls += 1;
        pollAbort = new AbortController();
        const pollSignal = AbortSignal.any([pollAbort.signal, turnAbort.signal]);
        const url = `${GRAPHQL_STREAM_URL}?VER=8&gsessionid=${gsessionid}&RID=rpc&SID=${sid}&AID=${lastSeq}&CI=${buffered ? 1 : 0}&TYPE=xmlhttp&zx=${zx()}&t=1`;
        const res = await client
          .request({ method: 'GET', url, headers: baseHeaders, signal: pollSignal, timeoutMs, onData: (chunk) => onItems(parser.feed(chunk)) })
          .catch((err) => (finished || failure || turnAbort.signal.aborted ? null : Promise.reject(err)));
        if (res && res.status >= 400) {
          failure = httpError(`Gemini back channel failed: HTTP ${res.status}`, { statusCode: res.status === 401 ? 401 : 502 });
        }
      }
    })().catch((err) => {
      // Recorded, never left unhandled: the wait below turns it into the turn's error.
      failure = failure || err;
    });

    rid += 1;
    const body = `count=2&ofs=0&req0___data__=${encodeURIComponent(JSON.stringify(req0))}&req1___data__=${encodeURIComponent(JSON.stringify(req1))}`;
    const sent = await call('POST', `${GRAPHQL_STREAM_URL}?VER=8&$httpHeaders=${hh}&gsessionid=${gsessionid}&SID=${sid}&RID=${rid}&AID=0&zx=${zx()}&t=1`, body);
    if (sent.status >= 400) throw httpError(`Gemini did not accept the turn: HTTP ${sent.status} ${sent.text.slice(0, 160)}`);
    const sentAt = Date.now();

    // 3. Wait for the end: COMPLETED, an error, no first content in time, or silence mid-answer
    //    (Gemini stops long answers without a completion frame: returned as cut at the length limit).
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        const now = Date.now();
        if (finished || failure) return done();
        // Gemini accepts the turn (phase ROUTED) and either starts streaming within ~5-10 s or
        // never does (it ends the request minutes later with "Generation did not complete before
        // the stream deadline"; seen on Neon, now and then on Hydrogen). Give up on such a turn as
        // soon as the normal start time has clearly passed, so the single stall retry comes quickly.
        if (routedStallMs > 0 && !stats.streamingAt && !firstContentAt && now - sentAt > routedStallMs) {
          failure = Object.assign(
            httpError(`${model?.name || model?.id || 'The model'} accepted the request but did not start within ${Math.round(routedStallMs / 1000)}s (Gemini stalled it).`, { statusCode: 503, code: 'gemini_no_response' }),
            { waitedMs: routedStallMs },
          );
          log?.warn?.(`Gemini left the turn in phase ${stats.phases.join('>') || 'none'} for ${Math.round(routedStallMs / 1000)}s; treating it as stalled.`);
          return done();
        }
        if (!firstContentAt && now - sentAt > firstContentTimeoutMs) {
          failure = Object.assign(httpError(`${model?.name || model?.id || 'The model'} did not start answering within ${Math.round(firstContentTimeoutMs / 1000)}s.`, { statusCode: 503, code: 'gemini_no_response' }), { waitedMs: firstContentTimeoutMs });
          log?.warn?.(
            `No reply content over HTTP after ${Math.round(firstContentTimeoutMs / 1000)}s: ${stats.polls} polls, ${stats.frames} frames ` +
              `(${stats.noops} keep-alives), ${stats.decoded} turn frames, phases ${stats.phases.join('>') || 'none'}, ` +
              `last frame ${stats.lastFrameAt ? Math.round((now - stats.lastFrameAt) / 1000) + 's ago' : 'never'}, conversation ${state.cid || '-'}.`,
          );
          if (raw) {
            try {
              mkdirSync(dumpDir, { recursive: true });
              writeFileSync(path.join(dumpDir, `http-stall-${Date.now()}.json`), JSON.stringify({ model: model?.id, stats, frames: raw }));
            } catch {}
          }
          return done();
        }
        if (lastOutputAt && state.text && now - lastOutputAt > outputIdleMs) {
          truncated = true;
          log?.warn?.(`Gemini sent no new output for ${Math.round(outputIdleMs / 1000)}s after ${state.text.length} characters without finishing; returning the answer as cut at the length limit.`);
          return done();
        }
        if (now - startedAt > timeoutMs * 6) {
          failure = httpError('Gemini turn exceeded the time limit.', { statusCode: 504, code: 'gemini_timeout' });
          return done();
        }
      }, 250);
      const done = () => {
        clearInterval(timer);
        pollAbort?.abort();
        if (failure) reject(failure);
        else resolve();
      };
      back.then(() => {
        if (failure || finished) done();
      });
      turnAbort.signal.addEventListener('abort', () => {
        failure = failure || httpError('Generation aborted by client', { statusCode: 499, code: 'aborted' });
        done();
      }, { once: true });
    });

    const now = Date.now();
    return {
      text: state.text,
      thoughts: state.thoughts,
      cid: state.cid,
      rid: state.rid,
      rcid: state.rcid,
      servedModelId: null,
      servedModelLabel: state.served,
      servedModelNumber: null,
      servedThinkingLevel: state.level,
      firstFrameMs: firstContentAt ? firstContentAt - sentAt : null,
      timings: {
        setupMs: (contextMs ?? 0) + (openedAt - startedAt),
        prepareMs: contextMs,
        selectMs: null,
        sendMs: sentAt - openedAt,
        geminiMs: firstContentAt ? Math.max(0, firstContentAt - sentAt) : null,
        totalMs: now - startedAt + (contextMs ?? 0),
        promptChars: text.length,
        transport: client.name,
        routedMs: stats.routedAt ? stats.routedAt - sentAt : null,
        streamingMs: stats.streamingAt ? stats.streamingAt - sentAt : null,
      },
      mediaUrls: [...state.mediaUrls],
      truncated,
    };
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
    turnAbort.abort();
  }
}
