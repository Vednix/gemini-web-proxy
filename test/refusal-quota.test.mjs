import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/lib/config.mjs';
import { MediaStore } from '../src/lib/media-store.mjs';
import { parseAccountModels, parseQuotaStatus } from '../src/lib/models.mjs';
import { classifyMediaRefusal } from '../src/lib/refusal.mjs';
import { createProxyServer } from '../src/lib/server.mjs';

test('classifyMediaRefusal maps NSFW/policy, quota limits, and no-media clarifications accurately', () => {
  const nsfw = classifyMediaRefusal(
    'I cannot generate explicit or NSFW images due to safety guidelines.',
    'image',
  );
  assert.equal(nsfw.statusCode, 400);
  assert.equal(nsfw.errorType, 'image_generation_user_error');
  assert.equal(nsfw.errorCode, 'content_policy_violation');
  assert.match(nsfw.geminiMessage, /NSFW/);

  const quota = classifyMediaRefusal('You have reached your limit for video generation. Try again later.', 'video');
  assert.equal(quota.statusCode, 429);
  assert.equal(quota.errorType, 'rate_limit_error');
  assert.equal(quota.errorCode, 'usage_limit_exceeded');

  const vague = classifyMediaRefusal('Could you clarify what style you want?', 'image');
  assert.equal(vague.statusCode, 422);
  assert.equal(vague.errorType, 'invalid_request_error');
  assert.equal(vague.errorCode, 'no_media_generated');
});

test('parseQuotaStatus decodes 5-hour and 7-day rolling windows from jSf9Qc', () => {
  const mockJsf9qc = [
    2,
    [
      [1928, 0.2, 1, [[1795986864, 293135000]], null, null, 2400],
      [47473, 0.0188, 2, [[1796519664, 293218000]], null, null, 48384],
    ],
    false,
  ];
  const quota = parseQuotaStatus(mockJsf9qc);
  assert.equal(quota.tierCode, 2);
  assert.equal(quota.fiveHour.remaining, 1928);
  assert.equal(quota.fiveHour.total, 2400);
  assert.equal(quota.weekly.remaining, 47473);
  assert.equal(quota.weekly.total, 48384);
  assert.ok(quota.fiveHour.resetAt.endsWith('Z'));
});

test('server exposes /v1/quota and returns structured 400 content_policy_violation on media refusal', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-refusal-'));
  const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: tmpDir });
  const ot = new Array(25).fill(null);
  ot[15] = [['e6fa609c3fa255c0', 'Neon', '4 Neon', []]];
  ot[19] = [[14, 'Image'], [11, 'Video']];
  ot[24] = ['neon_pro_policy', [[['', 3, false, null, 'Neon', '4 Neon', null], [[4, 'Medium']], 2]]];
  const catalog = parseAccountModels(ot, [
    2,
    [[1200, 0.5, 1, [[1795986864, 0]], null, null, 2400]],
    false,
  ]);

  const fakeEngine = {
    started: true,
    async generateTurn() {
      return {
        text: 'I cannot generate explicit or NSFW content because it violates content policy.',
        thoughts: '',
        mediaUrls: [],
        servedModelLabel: '4 Neon Medium',
      };
    },
    async close() {},
  };

  const server = createProxyServer({
    config,
    engine: fakeEngine,
    getCatalog: async () => catalog,
    refreshCatalog: async () => catalog,
    mediaStore: new MediaStore(path.join(tmpDir, 'media')),
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const quotaRes = await (await fetch(`${baseUrl}/v1/quota`)).json();
    assert.equal(quotaRes.tier, 'Google AI Pro');
    assert.equal(quotaRes.quota.fiveHour.total, 2400);

    const refusalRes = await fetch(`${baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'explicit NSFW test' }),
    });
    assert.equal(refusalRes.status, 400);
    const refusalJson = await refusalRes.json();
    assert.equal(refusalJson.error.code, 'content_policy_violation');
    assert.equal(refusalJson.error.type, 'image_generation_user_error');
    assert.match(refusalJson.error.gemini_message, /NSFW/);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
