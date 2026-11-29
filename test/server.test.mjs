import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/lib/config.mjs';
import { MediaStore } from '../src/lib/media-store.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { createProxyServer } from '../src/lib/server.mjs';

function makeCatalog() {
  const ot = new Array(25).fill(null);
  ot[15] = [
    ['8c46e95b1a07cecc', 'Auto', 'Adapts to your needs', []],
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []],
    ['e6fa609c3fa255c0', 'Neon', '4 Neon', []],
  ];
  ot[19] = [[14, 'Image'], [11, 'Video']];
  ot[24] = [
    'neon_pro_policy',
    [
      [['', 6, false, null, 'Auto', 'Auto', null], null, 1],
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
      [['', 3, false, null, 'Neon', '4 Neon', null], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
    ],
  ];
  return parseAccountModels(ot, ['pro']);
}

test('createProxyServer serves /health, /v1/models, chat SSE with reasoning_content + tool_calls, and /v1/images + /v1/media', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-srv-'));
  const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: tmpDir, GEMINI_WEB_API_KEY: 'test-key-123' });
  const catalog = makeCatalog();
  const mediaStore = new MediaStore(path.join(tmpDir, 'media'));

  let calls = 0;
  const fakeEngine = {
    started: true,
    async generateTurn({ model, tool, onDelta }) {
      calls++;
      if (tool === 'image') {
        return {
          text: 'Generated test hexagon',
          thoughts: '',
          servedModelLabel: '4 Neon',
          mediaUrls: ['https://lh3.googleusercontent.com/fake-img'],
        };
      }
      if (model.id === 'gemini-4-neon-high' && !tool) {
        onDelta?.({ thinkingDelta: 'Plan: ', contentDelta: '' });
        onDelta?.({ thinkingDelta: 'answer.', contentDelta: '' });
      }
      if (calls === 2) {
        const envelope = JSON.stringify({
          status: 'continue',
          content: '',
          tool_calls: [{ name: 'read', arguments: { filePath: 'README.md' } }],
        });
        onDelta?.({ thinkingDelta: '', contentDelta: envelope });
        return {
          text: envelope,
          thoughts: 'Plan: answer.',
          servedModelLabel: '4 Neon High',
          servedModelNumber: 3,
          servedThinkingLevel: 2,
          mediaUrls: [],
        };
      }
      onDelta?.({ thinkingDelta: '', contentDelta: 'Hello world' });
      return {
        text: 'Hello world',
        thoughts: 'Plan: answer.',
        servedModelLabel: '4 Neon High',
        servedModelNumber: 3,
        servedThinkingLevel: 2,
        mediaUrls: [],
      };
    },
    async fetchMediaBase64() {
      const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7l0AAAAASUVORK5CYII=';
      return { mimeType: 'image/png', base64: tinyPng, size: 68 };
    },
    async close() {},
  };

  const server = createProxyServer({
    config,
    engine: fakeEngine,
    getCatalog: async () => catalog,
    refreshCatalog: async () => catalog,
    mediaStore,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check (no auth required) & auth guard on /v1/models
    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.modelsCount, 7);

    const unauth = await fetch(`${baseUrl}/v1/models`);
    assert.equal(unauth.status, 401);

    const models = await (await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: 'Bearer test-key-123' },
    })).json();
    assert.equal(models.data.length, 7);

    // 2. Non-streaming chat completion (plain text + reasoning_content)
    const nonStream = await (await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    })).json();
    assert.equal(nonStream.choices[0].message.content, 'Hello world');
    assert.equal(nonStream.choices[0].message.reasoning_content, 'Plan: answer.');
    assert.equal(nonStream.gemini_web.served_thinking_level, 2);

    // 3. Streaming chat completion with emulated tool calls
    const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        stream: true,
        stream_options: { include_usage: true },
        tools: [
          {
            type: 'function',
            function: {
              name: 'read',
              parameters: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' } } },
            },
          },
        ],
        messages: [{ role: 'user', content: 'Read README.md' }],
      }),
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.match(sseText, /"reasoning_content":"Plan: "/);
    assert.match(sseText, /"name":"read"/);
    assert.match(sseText, /"finish_reason":"tool_calls"/);
    assert.match(sseText, /data: \[DONE\]/);

    // 4. Image generation + media retrieval
    const imgGen = await (await fetch(`${baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'blue hexagon', size: '1024x1024' }),
    })).json();
    assert.equal(imgGen.data.length, 1);
    assert.ok(imgGen.data[0].b64_json);
    const fetchedMedia = await fetch(imgGen.data[0].url);
    assert.equal(fetchedMedia.status, 200);
    assert.equal(fetchedMedia.headers.get('content-type'), 'image/png');
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
