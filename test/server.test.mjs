import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, maskEmail } from '../src/lib/config.mjs';
import { writeEnvValues } from '../src/lib/env.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { buildReport, redact } from '../src/lib/report.mjs';
import { createProxyServer } from '../src/lib/server.mjs';
import { resolveSystemPrompt } from '../src/lib/system-prompt.mjs';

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

test('createProxyServer serves /health, /v1/models, chat SSE with reasoning_content + tool_calls, and stateless /v1/images', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-srv-'));
  const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: tmpDir, GEMINI_WEB_API_KEY: 'test-key-123' });
  const catalog = makeCatalog();
  catalog.email = 'alice@example.com';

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
      if (model.id === 'gemini-4-neon' && model.thinkingKey === 'high' && !tool) {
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
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check (no auth required) & auth guard on /v1/models
    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'gemini-web-proxy');
    assert.equal(health.email, undefined);
    assert.equal(health.modelsCount, 3);

    const unauth = await fetch(`${baseUrl}/v1/models`);
    assert.equal(unauth.status, 401);

    const accountsRes = await (await fetch(`${baseUrl}/v1/accounts`, {
      headers: { Authorization: 'Bearer test-key-123' },
    })).json();
    assert.equal(accountsRes.data[0].email, 'alice@example.com');

    const quotaRes = await (await fetch(`${baseUrl}/v1/quota`, {
      headers: { Authorization: 'Bearer test-key-123' },
    })).json();
    assert.equal(quotaRes.email, 'alice@example.com');
    assert.equal(maskEmail('alice@example.com', { GEMINI_WEB_EXPOSE_EMAIL: '0' }), 'al***@example.com');

    const models = await (await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: 'Bearer test-key-123' },
    })).json();
    assert.equal(models.data.length, 3);
    const neonModel = models.data.find((m) => m.id === 'gemini-4-neon');
    assert.equal(neonModel.context_length, 500_000);
    assert.equal(neonModel.max_output_tokens, 65_536);
    assert.equal(neonModel.capabilities.reasoning, true);
    assert.deepEqual(neonModel.supported_parameters, ['tools', 'tool_choice', 'reasoning_effort']);

    const imgModels = await (await fetch(`${baseUrl}/v1/images/models`, {
      headers: { Authorization: 'Bearer test-key-123' },
    })).json();
    assert.equal(imgModels.generation.default, 'gemini-image');
    assert.ok(imgModels.generation.data[0].controls.aspect_ratio.options.includes('16:9'));
    assert.ok(imgModels.generation.data[0].aliases.includes('nano-banana'));
    assert.equal(imgModels.edit.default, 'gemini-image');

    // 2. Non-streaming chat completion (plain text + reasoning_content + served-model header)
    const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    assert.equal(nonStreamRes.headers.get('x-gemini-served-model'), '4 Neon High');
    const nonStream = await nonStreamRes.json();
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

    // 4. Stateless image generation (b64_json default & data URL mode; no disk files hosted)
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
    assert.equal(imgGen.data[0].url, undefined);
    assert.equal(imgGen.data[0].mime_type, 'image/png');

    const imgUrlGen = await (await fetch(`${baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'blue hexagon', size: '1024x1024', response_format: 'url' }),
    })).json();
    assert.match(imgUrlGen.data[0].url, /^data:image\/png;base64,/);
    assert.equal(imgUrlGen.data[0].b64_json, undefined);
    assert.equal(existsSync(path.join(tmpDir, 'media')), false);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writeEnvValues, resolveSystemPrompt, and report redaction preserve settings cleanly', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-env-'));
  try {
    const envPath = path.join(tmpDir, 'env');
    writeEnvValues({ GEMINI_WEB_HOST: '0.0.0.0', GEMINI_WEB_PORT: '4458', GEMINI_WEB_SYSTEM_PROMPT: 'Line1\\nLine2' }, envPath);
    writeEnvValues({ GEMINI_WEB_HOST: '127.0.0.1', GEMINI_WEB_PORT: null }, envPath);
    const raw = readFileSync(envPath, 'utf8');
    assert.match(raw, /GEMINI_WEB_HOST=127\.0\.0\.1/);
    assert.doesNotMatch(raw, /GEMINI_WEB_PORT=/);
    assert.match(raw, /GEMINI_WEB_SYSTEM_PROMPT=Line1\\nLine2/);

    const prompt = resolveSystemPrompt(
      { systemPromptFile: path.join(tmpDir, 'missing.txt') },
      'gemini-4-neon-high',
      {
        GEMINI_WEB_SYSTEM_PROMPT: 'Global',
        GEMINI_WEB_SYSTEM_PROMPT_GEMINI_4_NEON_HIGH: 'Model\\nSpecific',
      },
    );
    assert.equal(prompt, 'Model\nSpecific');

    const redacted = redact('Cookie: __Secure-1PSID=secret123; user alice@example.com at 203.0.113.55 gw-abcdef1234567890');
    assert.doesNotMatch(redacted, /secret123|alice@example\.com|203\.0\.113\.55|gw-abcdef1234567890/);
    const report = buildReport({
      version: '0.1.0',
      os: 'Linux',
      node: '22.0.0',
      host: '0.0.0.0',
      env: { GEMINI_WEB_PORT: '4458', GEMINI_WEB_API_KEY: 'gw-abcdef1234567890' },
      checks: [{ ok: true, label: 'node', detail: '22' }],
      notes: [],
      log: ['ok'],
    });
    assert.match(report, /GEMINI_WEB_API_KEY: set/);
    assert.doesNotMatch(report, /gw-abcdef1234567890/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
