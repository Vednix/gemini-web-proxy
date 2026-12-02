#!/usr/bin/env node
/**
 * EXPERIMENT (branch exp/cycletls-attestation): one Gemini turn sent over plain HTTP, with the
 * browser used only for the BotGuard attestation.
 *
 * The new Gemini UI (base-ui) sends a turn as a WebChannel `executeGraphqlStream` request whose
 * body carries `botguardResponse` + `botguardSalt`. The page exposes the generator as
 * `globalThis['__bbxboq-bard-web'].botguardBridge.attestTurn({queryText, conversationId,
 * parentRequestId, parentResponseId})`; the attestation is bound to sha(queryText + salt), so the
 * request must carry exactly the attested text.
 *
 *   node scripts/exp/http-turn.mjs --profile <browser-profile dir of a running proxy Chrome>
 *        [--prompt "Reply with exactly: PONG"] [--model 56fdd199312815e2] [--thinking MEDIUM]
 *        [--no-attest] [--transport https|cycletls]
 *
 * Needs a proxy Chrome already on gemini.google.com with that profile (DevToolsActivePort).
 * Prints the decoded reply. Never commit its output: it holds cookies-derived headers.
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { decodeGraphqlFrame, WebChannelStreamParser } from '../../src/lib/proto.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const profile = opt('profile');
if (!profile) {
  console.error('usage: http-turn.mjs --profile <browser-profile dir> [--prompt text] [--model id]');
  process.exit(2);
}
const promptText = opt('prompt-file') ? readFileSync(opt('prompt-file'), 'utf8') : opt('prompt', 'Reply with exactly: PONG');
const modeId = opt('model', '56fdd199312815e2'); // 4 Hydrogen
// What the page sends per model (captured 2026-12-02): Hydrogen FAST, Neon PRO, Auto AUTO; the
// thinking menu's High is THINKING_LEVEL_EXTENDED.
const CATEGORY = { '56fdd199312815e2': 'MODE_CATEGORY_FAST', e6fa609c3fa255c0: 'MODE_CATEGORY_PRO', '8c46e95b1a07cecc': 'MODE_CATEGORY_AUTO' };
const THINKING = { low: 'THINKING_LEVEL_STANDARD', medium: 'THINKING_LEVEL_MEDIUM', high: 'THINKING_LEVEL_EXTENDED' };
const thinking = THINKING[String(opt('thinking', 'medium')).toLowerCase()] || 'THINKING_LEVEL_MEDIUM';
const category = opt('category', CATEGORY[modeId] || 'MODE_CATEGORY_AUTO');
const transport = opt('transport', 'https');
const ORIGIN = 'https://gemini.google.com';
const HOST = 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream';

// ---- 1. The browser: attestation, cookies and page tokens only ---------------------------------
const port = readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim();
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === 'page' && /gemini\.google\.com/.test(t.url));
if (!page) throw new Error('No Gemini tab in that browser.');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener('open', r);
  ws.addEventListener('error', j);
});
let seq = 0;
const waiting = new Map();
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
  }
});
const cdp = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 30000 });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};

const queryText = promptText;
const t0 = Date.now();
const page_ = await evaluate(`(async () => {
  const w = window.WIZ_global_data || {};
  const key = Object.keys(globalThis).find((k) => k.startsWith('__bbx') && globalThis[k]?.botguardBridge);
  let att = null;
  if (${flag('no-attest') ? 'false' : 'true'} && key) {
    att = await globalThis[key].botguardBridge.attestTurn({ queryText: ${JSON.stringify(queryText)}, conversationId: '', parentRequestId: '', parentResponseId: '' });
  }
  // Session headers the page sends when it opens the channel: x-goog-ext-* (model, locale,
  // build, time zone) from its googleApiBridge, and the experiment flags (WIZ GruApd).
  const meta = key ? await globalThis[key].googleApiBridge.getBardBidiSessionMetadata({ modeId: ${JSON.stringify(modeId)}, modeCategory: ${JSON.stringify(category)}, thinkingLevel: ${JSON.stringify(thinking)}, isTemporaryChat: true }) : null;
  return { serverToken: w.PI9WOb, apiKey: w.d2zJAe, authUser: w.QrtxK || '0', build: w.cfb2h, hl: w.TuX5cc || 'en',
           mendel: w.GruApd || '', extHeaders: meta?.headers || {}, ua: navigator.userAgent, att };
})()`);
const attestMs = Date.now() - t0;
const { cookies } = await cdp('Network.getCookies', { urls: [`${HOST}`, `${ORIGIN}/`] });
ws.close();
console.error(`attestation: ${page_.att?.botguardResponse ? `${page_.att.botguardResponse.length} chars in ${attestMs} ms` : 'none'}`);

// ---- 2. Everything else over HTTP ------------------------------------------------------------
const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
const cookieVal = (name) => cookies.find((c) => c.name === name)?.value;
const ts = Math.floor(Date.now() / 1000);
const hashFor = (v) => `${ts}_${crypto.createHash('sha1').update(`${ts} ${v} ${ORIGIN}`).digest('hex')}`;
const auth = [
  ['SAPISIDHASH', cookieVal('SAPISID')],
  ['SAPISID1PHASH', cookieVal('__Secure-1PAPISID')],
  ['SAPISID3PHASH', cookieVal('__Secure-3PAPISID')],
]
  .filter(([, v]) => v)
  .map(([k, v]) => `${k} ${hashFor(v)}`)
  .join(' ');
const httpHeaders = [
  `Authorization:${auth}`,
  `X-Goog-AuthUser:${page_.authUser}`,
  `X-Goog-Api-Key:${page_.apiKey}`,
  `X-Server-Token:${page_.serverToken}`,
  '',
].join('\r\n');

const uuid = () => crypto.randomUUID();
const turnId = `client:chat:${JSON.stringify([`document-${uuid()}`, 'attempt', uuid(), '1'])}`;
const request = {
  enableTokenStreaming: true,
  disableQuiz: false,
  clientCapabilities: ['AST', 'SIMPLIFIED_CONVERSATION_TURN_CONTRACT', 'MULTI_MODE_PICKER'],
  requestedModeId: modeId,
  requestedModeCategory: category,
  requestedThinkingLevel: thinking,
  smartModelSelectionEnabled: true,
  memoryOptions: { retrievalMode: 'RETRIEVAL_MODE_ENABLED' },
  isPersonalContextDisabled: false,
  clientTheme: 'CLIENT_THEME_DARK',
  uiProperties: { darkModeEnabled: true },
  query: { text: queryText, isZeroStatePrompt: false },
  identifiers: {},
  clientTurnId: turnId,
  ...(page_.att?.botguardResponse ? { botguardResponse: page_.att.botguardResponse, botguardSalt: page_.att.botguardSalt } : {}),
};
const req0 = {
  sessionRequest: {
    initialRequest: {
      clientSessionTimeUsec: '0',
      clientMetadata: { locale: page_.hl, requestSource: 1, modeId, turnId },
      sessionStart: { bard: { requestTemplate: request, interactionMode: 'BARD_INTERACTION_MODE_CLASSIC' } },
    },
  },
};
const req1 = {
  start: {
    subscriptionId: '1',
    persistedQueryId: '2/5+VGYqHznmDz5pYN+dbuu+q6pTQtSfVt2rFq6/CkYEU=',
    operationName: 'graphqlSubscriptionChatTransportSubscription',
    // --text-in session: the query text only in the session request (variablesJson has a 1 MiB cap).
    variablesJson: JSON.stringify({
      input: { request: opt('text-in', 'both') === 'session' ? { ...request, query: { ...request.query, text: '' } } : request, clientTurnId: turnId },
      isAgentDirectMessage: false,
    }),
  },
};

const baseHeaders = {
  'User-Agent': page_.ua,
  Origin: ORIGIN,
  Referer: `${ORIGIN}/`,
  Cookie: cookieHeader,
  'Content-Type': 'application/x-www-form-urlencoded',
  'Accept-Language': 'en-US,en;q=0.9',
};
const zx = () => Math.random().toString(36).slice(2, 14);

function httpsCall(method, url, body, onChunk, signal) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, signal, headers: { ...baseHeaders, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        onChunk?.(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.setTimeout(300000, () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}
if (transport !== 'https') throw new Error(`transport ${transport} not wired yet`);

let rid = Math.floor(Math.random() * 90000) + 10000;
const hh = encodeURIComponent(httpHeaders);

// 2a. Open the WebChannel session. Its first message carries the session headers ("headers"
// field), as the page's openSession does.
const sessionHeaders = [
  `Authorization:${auth}`,
  `X-Goog-AuthUser:${page_.authUser}`,
  `X-Goog-Api-Key:${page_.apiKey}`,
  `X-Server-Token:${page_.serverToken}`,
  'X-WebChannel-Content-Type:application/json',
  ...Object.entries(page_.extHeaders).map(([k, v]) => `${k}:${v}`),
  ...(page_.mendel ? [`x-gemini-mendel-flags:${page_.mendel}`] : []),
  '',
].join('\r\n');
const openBody = flag('no-session-headers') ? 'count=0' : `headers=${encodeURIComponent(sessionHeaders)}&count=0`;
const open = await httpsCall('POST', `${HOST}?VER=8&$httpHeaders=${hh}&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid&zx=${zx()}&t=1`, openBody);
const gsessionid = open.headers['x-http-session-id'];
const sid = /"c","([^"]+)"/.exec(open.text)?.[1];
console.error(`open: HTTP ${open.status}, SID ${sid ? 'ok' : 'missing'}, gsessionid ${gsessionid ? 'ok' : 'missing'}`);
if (!sid || !gsessionid) {
  console.error(open.text.slice(0, 500));
  process.exit(1);
}

// 2b. Back channel first (the reply streams here), then the forward request with the turn.
let text = '';
let finished = false;
let served = null;
let phases = [];
let servedRaw = null;
let graphqlError = null;
let lastSeq = 0;
const onFrames = (chunk, parser) => {
  for (const item of parser.feed(chunk)) {
    if (Number.isFinite(Number(item.seq))) lastSeq = Math.max(lastSeq, Number(item.seq));
    const f = decodeGraphqlFrame(item.payload);
    if (!f) {
      const pj = item.payload?.event?.payloadJson;
      if (typeof pj === 'string' && /"errors"/.test(pj)) {
        graphqlError = pj.slice(0, 600);
        console.error('GraphQL error:', graphqlError.replace(/\s+/g, ' '));
        finished = true;
        backAbort?.abort();
      }
      continue;
    }
    try {
      const g = JSON.parse(item.payload.event.payloadJson).data.generate;
      const resp = g?.turn?.response || {};
      if (resp.modelAttributionName || resp.thinkingLevel || resp.resolvedModeCategory) {
        servedRaw = { attribution: resp.modelAttributionName ?? servedRaw?.attribution ?? null, thinkingLevel: resp.thinkingLevel ?? servedRaw?.thinkingLevel ?? null, category: resp.resolvedModeCategory ?? servedRaw?.category ?? null, smart: resp.isSmartModelSelectionResponse ?? null };
      }
    } catch {}
    if (f.phase && phases[phases.length - 1] !== f.phase) phases.push(f.phase);
    if (f.text != null) text = f.text;
    if (f.servedModelLabel) served = `${f.servedModelLabel}${f.servedThinkingLevel ? ` (${f.servedThinkingLevel})` : ''}`;
    if (f.errorMessage) console.error('Gemini error:', f.errorMessage);
    if (f.finished) {
      finished = true;
      backAbort?.abort();
    }
  }
};
let backAbort = null;
// The back channel is a long poll that the server closes after a while (or after a frame):
// re-open it with AID = last frame seen until the turn completes, as the page does.
const backLoop = (async () => {
  const deadline = Date.now() + 600000;
  let polls = 0;
  while (!finished && Date.now() < deadline) {
    polls += 1;
    const p = new WebChannelStreamParser();
    backAbort = new AbortController();
    const r = await httpsCall('GET', `${HOST}?VER=8&gsessionid=${gsessionid}&RID=rpc&SID=${sid}&AID=${lastSeq}&CI=0&TYPE=xmlhttp&zx=${zx()}&t=1`, null, (c) => onFrames(c, p), backAbort.signal).catch((e) => {
      if (!finished) console.error('back channel:', e.message);
      return null;
    });
    if (flag('debug') && r) console.error(`poll ${polls}: HTTP ${r.status}, ${r.text.length} chars, last seq ${lastSeq}, phases ${phases.join('>')}: ${r.text.slice(0, 160).replace(/\s+/g, ' ')}`);
    if (r && r.status >= 400) break;
  }
  return polls;
})();
rid += 1;
const body = `count=2&ofs=0&req0___data__=${encodeURIComponent(JSON.stringify(req0))}&req1___data__=${encodeURIComponent(JSON.stringify(req1))}`;
const sent = await httpsCall('POST', `${HOST}?VER=8&$httpHeaders=${hh}&gsessionid=${gsessionid}&SID=${sid}&RID=${rid}&AID=0&zx=${zx()}&t=1`, body);
console.error(`turn sent: HTTP ${sent.status} ${sent.text.slice(0, 80).replace(/\s+/g, ' ')}`);
const polls = await backLoop;
console.error(`back-channel polls: ${polls}`);
console.log(JSON.stringify({ transport, attested: Boolean(page_.att?.botguardResponse), phases, finished, served, servedRaw, totalMs: Date.now() - t0, text }));
process.exit(0);
