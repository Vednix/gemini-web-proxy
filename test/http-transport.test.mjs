import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  buildTurnMessages,
  cookieHeaderFor,
  fitsHttpTurn,
  modeCategoryFor,
  runHttpTurn,
  sapisidAuthorization,
  thinkingLevelFor,
  VARIABLES_JSON_MAX,
} from '../src/lib/http-transport.mjs';

const hydrogenHigh = { modelId: '56fdd199312815e2', thinkingKey: 'high', name: '4 Hydrogen' };
const cookies = [
  { name: 'SAPISID', value: 'abc', domain: '.google.com' },
  { name: '__Secure-1PAPISID', value: 'abc1', domain: '.google.com' },
  { name: '__Secure-3PAPISID', value: 'abc3', domain: '.google.com' },
  { name: 'OSID', value: 'host-only', domain: 'gemini.google.com' },
];

test('SAPISIDHASH and its 1P/3P variants follow sha1("<ts> <cookie> <origin>")', () => {
  const auth = sapisidAuthorization(cookies, { nowSec: 1000 });
  const h = (v) => crypto.createHash('sha1').update(`1000 ${v} https://gemini.google.com`).digest('hex');
  assert.equal(auth, `SAPISIDHASH 1000_${h('abc')} SAPISID1PHASH 1000_${h('abc1')} SAPISID3PHASH 1000_${h('abc3')}`);
  assert.throws(() => sapisidAuthorization([]), /not signed in/);
});

test('only cookies of the API host are sent (no gemini.google.com host-only cookies)', () => {
  assert.equal(cookieHeaderFor(cookies), 'SAPISID=abc; __Secure-1PAPISID=abc1; __Secure-3PAPISID=abc3');
});

test('a turn carries the model, its mode category and the thinking level the page sends', () => {
  assert.equal(modeCategoryFor(hydrogenHigh), 'MODE_CATEGORY_FAST');
  assert.equal(modeCategoryFor({ modelId: 'e6fa609c3fa255c0' }), 'MODE_CATEGORY_PRO');
  assert.equal(thinkingLevelFor(hydrogenHigh), 'THINKING_LEVEL_EXTENDED');
  assert.equal(thinkingLevelFor({ thinkingKey: 'low' }), 'THINKING_LEVEL_STANDARD');
  const { req0, req1 } = buildTurnMessages({ text: 'hello', model: hydrogenHigh, attestation: { botguardResponse: '!x', botguardSalt: 'ab' } });
  const vars = JSON.parse(req1.start.variablesJson);
  assert.equal(vars.input.request.query.text, 'hello', 'the text must be in variablesJson: the model reads it from there');
  assert.equal(vars.input.request.requestedModeId, '56fdd199312815e2');
  assert.equal(vars.input.request.requestedThinkingLevel, 'THINKING_LEVEL_EXTENDED');
  assert.equal(vars.input.request.botguardResponse, '!x');
  assert.equal(req0.sessionRequest.initialRequest.clientMetadata.modeId, '56fdd199312815e2');
});

test('prompts up to the 1 MiB variablesJson cap fit one HTTP turn', () => {
  assert.equal(fitsHttpTurn('x'.repeat(900_000)), true);
  assert.equal(fitsHttpTurn('x'.repeat(VARIABLES_JSON_MAX)), false);
});

function frame(seq, generate) {
  const payload = { subscriptionId: '1', event: { payloadJson: JSON.stringify({ data: { generate } }) } };
  const body = JSON.stringify([[seq, [payload]]]);
  return `${body.length}\n${body}`;
}
const gen = (phase, text, extra = {}) => ({
  phase,
  conversationId: 'c_1',
  requestId: 'r_1',
  turn: {
    response: {
      selectedResponseId: 'rc_1',
      modelAttributionName: '4 Hydrogen High',
      thinkingLevel: 'THINKING_LEVEL_EXTENDED',
      finalResponse: phase === 'COMPLETED',
      modelResponses: text == null ? [] : [{ responseId: 'rc_1', textResponse: { text }, completeness: { state: phase === 'COMPLETED' ? 'STATE_COMPLETE' : 'STATE_PARTIAL' } }],
      ...extra,
    },
  },
});

function fakeClient(backChunks) {
  const calls = [];
  return {
    calls,
    name: 'fake',
    streaming: true,
    async request({ method, url, body, onData }) {
      calls.push({ method, url, body });
      if (method === 'POST' && /X-HTTP-Session-Id/.test(url)) {
        const open = JSON.stringify([[0, ['c', 'SID123', '', 8, 14, 30000]]]);
        return { status: 200, headers: { 'x-http-session-id': 'GS1' }, text: `${open.length}\n${open}` };
      }
      if (method === 'POST') return { status: 200, headers: {}, text: '8\n[1,1,7]' };
      for (const c of backChunks.shift() || []) onData(c);
      return { status: 200, headers: {}, text: '' };
    },
  };
}

const context = { cookies, userAgent: 'UA', serverToken: 'ST', apiKey: 'KEY', authUser: '0', locale: 'en', extHeaders: { 'x-goog-ext-1-bin': 'Zm9v' }, attestation: null };

test('a whole HTTP turn: deltas streamed once, re-delivered frames skipped, served model reported', async () => {
  const client = fakeClient([
    [frame(1, gen('ROUTED', null)), frame(2, gen('STREAMING', 'Hello'))],
    // second poll re-delivers frame 2, then the rest
    [frame(2, gen('STREAMING', 'Hello')), frame(3, gen('STREAMING', 'Hello wor')), frame(4, gen('COMPLETED', 'Hello world'))],
  ]);
  let streamed = '';
  const turn = await runHttpTurn({ context, prompt: 'say hello', model: hydrogenHigh, client, onDelta: (d) => (streamed += d.contentDelta) });
  assert.equal(turn.text, 'Hello world');
  assert.equal(streamed, 'Hello world');
  assert.equal(turn.servedModelLabel, '4 Hydrogen High');
  assert.equal(turn.cid, 'c_1');
  assert.equal(turn.truncated, false);
  const [open, , sent] = client.calls;
  assert.match(decodeURIComponent(open.body), /x-goog-ext-1-bin:Zm9v/, 'session headers go in the open message');
  assert.match(sent.url, /gsessionid=GS1&SID=SID123/);
  assert.match(decodeURIComponent(sent.body), /"text":"say hello"/);
});

test('a GraphQL error (e.g. the 1 MiB cap) fails the turn with a clear message', async () => {
  const errPayload = { subscriptionId: '1', event: { payloadJson: JSON.stringify({ errors: [{ message: 'variablesJson exceeds 1 MiB limit' }] }) } };
  const body = JSON.stringify([[1, [errPayload]]]);
  const client = fakeClient([[`${body.length}\n${body}`]]);
  await assert.rejects(runHttpTurn({ context, prompt: 'x', model: hydrogenHigh, client }), (err) => err.statusCode === 413 && /1 MiB/.test(err.message));
});

test('Set-Cookie from the cookie rotation replaces the old value and keeps the rest', async () => {
  const { mergeSetCookies } = await import('../src/lib/http-session.mjs');
  const before = [
    { name: '__Secure-1PSIDTS', value: 'old', domain: '.google.com', path: '/' },
    { name: 'SID', value: 'keep', domain: '.google.com', path: '/' },
  ];
  const after = mergeSetCookies(before, ['__Secure-1PSIDTS=new; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=31536000']);
  assert.equal(after.find((c) => c.name === '__Secure-1PSIDTS').value, 'new');
  assert.equal(after.find((c) => c.name === 'SID').value, 'keep');
  assert.equal(after.length, 2);
});

test('transport and attestation settings', async () => {
  const { loadConfig } = await import('../src/lib/config.mjs');
  const c = loadConfig({ GEMINI_WEB_CONFIG_DIR: '/tmp/gwp-test-http', GEMINI_WEB_TRANSPORT: 'http', GEMINI_WEB_ATTESTATION: 'off' });
  assert.equal(c.transport, 'http');
  assert.equal(c.attestation, 'off');
  assert.equal(c.httpClient, 'https');
  const d = loadConfig({ GEMINI_WEB_CONFIG_DIR: '/tmp/gwp-test-http' });
  assert.equal(d.transport, 'page');
  assert.equal(d.attestation, 'auto');
});

test('attestation "auto" uses the browser (with human-like input) only for Neon', async () => {
  const { attestationFor } = await import('../src/lib/browser-engine.mjs');
  const neon = { modelId: 'e6fa609c3fa255c0' };
  const hydrogen = { modelId: '56fdd199312815e2' };
  assert.deepEqual(attestationFor('auto', neon), { attest: true, humanize: true });
  assert.deepEqual(attestationFor('auto', hydrogen), { attest: false, humanize: false });
  assert.deepEqual(attestationFor('on', hydrogen), { attest: true, humanize: false });
  assert.deepEqual(attestationFor('off', neon), { attest: false, humanize: false });
});

test('session headers built in Node match what the page sends', async () => {
  const { buildSessionExtHeaders } = await import('../src/lib/http-transport.mjs');
  // Reference captured from googleApiBridge.getBardBidiSessionMetadata (Hydrogen High, temporary chat),
  // with a synthetic device id.
  const h = buildSessionExtHeaders({ model: { modelId: '56fdd199312815e2', thinkingKey: 'high' }, locale: 'en', temporaryChat: true, build: 'boq_test', timeZone: 'UTC', deviceId: 'DEVICE' });
  const raw = Buffer.from(h['x-goog-ext-525001261-bin'], 'base64');
  assert.ok(raw.includes(Buffer.from('56fdd199312815e2')));
  assert.equal(raw[0], 0x08); // field 1, varint
  // field 15 (category FAST=1) and field 16 (thinking EXTENDED=2)
  assert.ok(raw.includes(Buffer.from([0x78, 0x01, 0x80, 0x01, 0x02])));
  assert.equal(h['x-goog-ext-525005358-bin'], 'CgAQAQ==');
});

test('the advertised context follows the transport (page ~100k, http 240k)', async () => {
  const { effectiveWindow, toOpenAIModelObject, KNOWN_MODELS_FALLBACK } = await import('../src/lib/models.mjs');
  const hydro = { ...KNOWN_MODELS_FALLBACK.find((m) => m.slugBase === 'gemini-4-hydrogen'), id: 'gemini-4-hydrogen' };
  assert.equal(effectiveWindow(hydro, 'page'), 100_000);
  assert.equal(effectiveWindow(hydro, 'http'), 240_000);
  assert.equal(toOpenAIModelObject(hydro, 'x', { transport: 'http' }).context_length, 240_000);
});

test('temporary chat is requested in the turn itself (default on)', async () => {
  const { buildTurnMessages } = await import('../src/lib/http-transport.mjs');
  const on = JSON.parse(buildTurnMessages({ text: 'x', model: { modelId: '56fdd199312815e2' } }).req1.start.variablesJson);
  assert.equal(on.input.request.isTemporaryChat, true);
  const off = JSON.parse(buildTurnMessages({ text: 'x', model: { modelId: '56fdd199312815e2' }, temporaryChat: false }).req1.start.variablesJson);
  assert.equal(off.input.request.isTemporaryChat, undefined);
});

test('a turn that stays in phase ROUTED is given up as stalled after the routed window', async () => {
  const routedOnly = { ...gen('ROUTED', null) };
  const client = {
    name: 'fake',
    streaming: true,
    async request({ method, url, onData, signal }) {
      if (method === 'POST' && /X-HTTP-Session-Id/.test(url)) {
        const open = JSON.stringify([[0, ['c', 'SID1', '', 8, 14, 30000]]]);
        return { status: 200, headers: { 'x-http-session-id': 'GS' }, text: `${open.length}\n${open}` };
      }
      if (method === 'POST') return { status: 200, headers: {}, text: '' };
      onData(frame(1, routedOnly));
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { status: 200, headers: {}, text: '' };
    },
  };
  const started = Date.now();
  await assert.rejects(
    runHttpTurn({ context, prompt: 'x', model: hydrogenHigh, client, routedStallMs: 600, firstContentTimeoutMs: 60000 }),
    (err) => err.code === 'gemini_no_response' && /did not start/.test(err.message),
  );
  assert.ok(Date.now() - started < 5000, 'gave up at the routed window, not the 60 s watchdog');
});
