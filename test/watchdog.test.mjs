import assert from 'node:assert/strict';
import test from 'node:test';
import { contentWatchdogWindow, createNoResponseError, modeButtonToken } from '../src/lib/browser-engine.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { claimsToolCallLimit, isGeminiServerExtensionError, parseEmulatedResponse } from '../src/lib/emulate.mjs';
import { resolveStallFallback } from '../src/lib/server.mjs';

function proCatalog({ neonUnlocked = true } = {}) {
  const ot = new Array(25).fill(null);
  ot[15] = [
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []],
    ['e6fa609c3fa255c0', 'Neon', '4 Neon', []],
  ];
  ot[24] = [
    'neon_pro_policy',
    [
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
      [['', 3, !neonUnlocked, null, 'Neon', '4 Neon', null], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
    ],
  ];
  return parseAccountModels(ot, [2, [[2400, 0, 1, [[1795986864, 0]], null, null, 2400]], false]);
}

test('contentWatchdogWindow scales with prompt size, doubles for images and skips video/music', () => {
  assert.equal(contentWatchdogWindow(75000), 75000);
  assert.equal(contentWatchdogWindow(75000, { promptChars: 40000 }), 85000);
  assert.equal(contentWatchdogWindow(75000, { promptChars: 10_000_000 }), 75000 + 120000);
  assert.equal(contentWatchdogWindow(75000, { tool: 'image' }), 150000);
  assert.equal(contentWatchdogWindow(75000, { tool: 'video' }), 0);
  assert.equal(contentWatchdogWindow(75000, { tool: 'music' }), 0);
  assert.equal(contentWatchdogWindow(0, { promptChars: 400000 }), 0);
});

test('modeButtonToken maps model families to the word shown on the Gemini mode button', () => {
  assert.equal(modeButtonToken({ family: '4 Neon' }), 'neon');
  assert.equal(modeButtonToken({ family: '4 Hydrogen' }), 'hydrogen');
  assert.equal(modeButtonToken({ family: 'Carbon' }), 'carbon');
  assert.equal(modeButtonToken({ family: 'Auto' }), null);
  assert.equal(modeButtonToken(null), null);
});

test('createNoResponseError is a retryable 503 with a stable error code', () => {
  const err = createNoResponseError({ name: 'Gemini 4 Neon' }, 75000);
  assert.equal(err.statusCode, 503);
  assert.equal(err.code, 'gemini_no_response');
  assert.equal(err.errorCode, 'gemini_no_response');
  assert.match(err.message, /Gemini 4 Neon did not start answering within 75s/);
});

test('loadConfig exposes watchdog and stall-fallback settings with safe defaults', () => {
  const base = loadConfig({ GEMINI_WEB_CONFIG_DIR: '/tmp/gwp-test' });
  assert.equal(base.firstFrameTimeoutMs, 90000);
  assert.equal(base.stallFallback, 'gemini-4-hydrogen');
  const off = loadConfig({
    GEMINI_WEB_CONFIG_DIR: '/tmp/gwp-test',
    GEMINI_WEB_STALL_FALLBACK: 'off',
    GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS: '0',
  });
  assert.equal(off.stallFallback, '');
  assert.equal(off.firstFrameTimeoutMs, 0);
});

test('resolveStallFallback keeps the reasoning effort and never falls back to the same family', () => {
  const catalog = proCatalog();
  const slot = { catalogCache: catalog };
  const neonHigh = { ...catalog.models.find((m) => m.id === 'gemini-4-neon'), thinkingKey: 'high' };
  const fb = resolveStallFallback({ stallFallback: 'gemini-4-hydrogen' }, slot, neonHigh);
  assert.equal(fb.id, 'gemini-4-hydrogen');
  assert.equal(fb.thinkingKey, 'high');

  const hydrogen = catalog.models.find((m) => m.id === 'gemini-4-hydrogen');
  assert.equal(resolveStallFallback({ stallFallback: 'gemini-4-hydrogen' }, slot, hydrogen), null);
  assert.equal(resolveStallFallback({ stallFallback: '' }, slot, neonHigh), null);
  assert.equal(resolveStallFallback({ stallFallback: 'gemini-4-hydrogen' }, { catalogCache: null }, neonHigh), null);

  // A stale catalogue that lists only Flash-Lite must not turn the Hydrogen fallback into Flash-Lite.
  const flashLite = {
    ...catalog.models.find((m) => m.id === 'gemini-4-hydrogen'),
    id: 'gemini-3.5-flash-lite',
    baseId: 'gemini-3.5-flash-lite',
    modelId: 'cf41b0e0dd7d53e5',
    family: '3.5 Flash-Lite',
    aliases: ['flash-lite'],
    thinkingLevels: [],
  };
  const stale = { ...catalog, models: [flashLite] };
  assert.equal(resolveStallFallback({ stallFallback: 'gemini-4-hydrogen' }, { catalogCache: stale }, neonHigh), null);
});

test('isGeminiServerExtensionError recognises Gemini error banners seen live', () => {
  assert.equal(isGeminiServerExtensionError('Sorry, something went wrong. Please try your request again.'), true);
  assert.equal(isGeminiServerExtensionError('Sorry, something went wrong.'), true);
  assert.equal(isGeminiServerExtensionError('I seem to be encountering an error. Can I try something else for you?'), true);
  assert.equal(isGeminiServerExtensionError('I encountered an error doing what you asked. Could you try again?'), true);
  assert.equal(
    isGeminiServerExtensionError('The log says "Sorry, something went wrong." because the upload failed; retry the upload.'),
    false,
  );
});

test('a "tool call limit" claim from Gemini is retried when tools are active', () => {
  assert.equal(claimsToolCallLimit('I found brief.txt, but I have reached the tool call limit and cannot read it.'), true);
  assert.equal(claimsToolCallLimit('However, I reached the tool-call limit before I could write result.txt.'), true);
  assert.equal(claimsToolCallLimit('The API enforces a rate limit on tool registration.'), false);
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const plain = parseEmulatedResponse('I have reached the tool call limit and cannot continue.', tools);
  assert.equal(plain.needsRetry, true);
  assert.match(plain.retryHint, /NO tool-call limit/);
  const enveloped = parseEmulatedResponse(JSON.stringify({ status: 'done', content: 'I reached the tool call limit.', tool_calls: [] }), tools);
  assert.equal(enveloped.needsRetry, true);
});

test('video helpers recognise the interim Veo reply and Veo download URLs', async () => {
  const { isVideoPending, isVideoUrl } = await import('../src/lib/videogen.mjs');
  assert.equal(isVideoPending("I'm generating your video. This can take a few minutes, so check back later."), true);
  assert.equal(isVideoPending('Estou a gerar o seu vídeo. Isto pode demorar alguns minutos, por isso, volte mais tarde.'), true);
  assert.equal(isVideoPending('I can\'t make that video because it goes against my guidelines.'), false);
  assert.equal(isVideoUrl('https://contribution.usercontent.google.com/download?c=abc&filename=video.mp4'), true);
  assert.equal(isVideoUrl('https://lh3.googleusercontent.com/abc=s2048'), false);
});

test('Veo "full capacity" replies map to a retryable 503, not a policy refusal', async () => {
  const { classifyMediaRefusal } = await import('../src/lib/refusal.mjs');
  const err = classifyMediaRefusal(
    "I'm sorry, I'm experiencing unusually high traffic right now generating videos and am at full capacity. Please try again later.",
    'video',
  );
  assert.equal(err.statusCode, 503);
  assert.equal(err.errorCode, 'gemini_capacity');
});
