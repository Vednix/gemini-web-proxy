import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { BrowserEngine } from '../src/lib/browser-engine.mjs';
import { loadConfig, readJsonSafe } from '../src/lib/config.mjs';
import { writeSecretJson } from '../src/lib/env.mjs';
import { fetchAccountStatus } from '../src/lib/http.mjs';
import { loadEnvFiles } from '../src/lib/load-env.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { createProxyServer } from '../src/lib/server.mjs';

loadEnvFiles();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeSolidRedPngDataUrl(width = 16, height = 16) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = 255;
      raw[p + 1] = 0;
      raw[p + 2] = 0;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function readSseResponse(res) {
  assert.equal(res.status, 200);
  const raw = await res.text();
  const events = [];
  let content = '';
  let reasoning = '';
  let contentChunks = 0;
  let reasoningChunks = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6).trim();
    if (data === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    const parsed = JSON.parse(data);
    events.push(parsed);
    const delta = parsed.choices?.[0]?.delta;
    if (delta?.reasoning_content) {
      reasoning += delta.reasoning_content;
      reasoningChunks++;
    }
    if (delta?.content) {
      content += delta.content;
      contentChunks++;
    }
  }
  return { events, content, reasoning, contentChunks, reasoningChunks };
}

async function testMcpOverStdio(port, apiKey) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['src/mcp-media.mjs'], {
      env: {
        ...process.env,
        GEMINI_WEB_HOST: '127.0.0.1',
        GEMINI_WEB_PORT: String(port),
        GEMINI_WEB_API_KEY: apiKey || '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    const replies = new Map();
    const waiters = new Map();

    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);
        if (msg.id != null) {
          replies.set(msg.id, msg);
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          }
        }
      }
    });

    function rpc(id, method, params = {}) {
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`MCP timeout for ${method}`)), 10000);
        waiters.set(id, (msg) => {
          clearTimeout(t);
          res(msg);
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    }

    (async () => {
      try {
        const init = await rpc(1, 'initialize', {});
        assert.equal(init.result.serverInfo.name, 'gemini-web-media');

        const list = await rpc(2, 'tools/list');
        const names = list.result.tools.map((t) => t.name).sort();
        assert.deepEqual(names, ['edit_image', 'generate_image', 'generate_video', 'list_image_models', 'list_media_capabilities']);

        const caps = await rpc(3, 'tools/call', { name: 'list_media_capabilities', arguments: {} });
        const parsed = JSON.parse(caps.result.content[0].text);
        assert.equal(parsed.images[0].id, 'gemini-image');
        assert.equal(parsed.videos[0].id, 'gemini-video');
        resolve(parsed);
      } catch (err) {
        reject(err);
      } finally {
        proc.kill();
      }
    })();
  });
}

async function run() {
  const baseConfig = loadConfig();
  const tmpStateDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-smoke-state-'));
  const config = {
    ...baseConfig,
    host: '127.0.0.1',
    port: 0,
    usageFile: path.join(tmpStateDir, 'usage.json'),
    temporaryChat: true,
    // Keep the proxy default (300 s) so the 90 s content watchdog fires first and the
    // Neon -> Hydrogen stall fallback can run; a 90 s cap here would race it.
    requestTimeoutMs: baseConfig.requestTimeoutMs,
    debug: process.env.GEMINI_WEB_DEBUG === '1',
  };

  const session = readJsonSafe(config.sessionFile);
  if (!session?.cookies?.length) {
    throw new Error(`No session found at ${config.sessionFile}. Run node src/login.mjs first.`);
  }

  let catalogCache = readJsonSafe(config.modelsCacheFile);
  async function refreshCatalog() {
    const status = await fetchAccountStatus(session, 'en');
    const parsed = parseAccountModels(status.otAQ7b, status.jSf9Qc);
    writeSecretJson(config.modelsCacheFile, parsed);
    catalogCache = parsed;
    return parsed;
  }
  async function getCatalog(fetchIfMissing = true) {
    if (catalogCache?.models?.length) return catalogCache;
    if (!fetchIfMissing) return catalogCache;
    return refreshCatalog();
  }

  const engine = new BrowserEngine(config);
  const server = createProxyServer({
    config,
    engine,
    getCatalog,
    refreshCatalog,
  });

  await refreshCatalog();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};

  try {
    console.log('1. Checking /health and /v1/models...');
    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.authenticated, true);

    const models = await (await fetch(`${baseUrl}/v1/models`, { headers: authHeaders })).json();
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes('gemini-4-hydrogen'));
    assert.ok(ids.includes('gemini-4-neon'));
    console.log(`   OK: tier=${health.tier}, models=${ids.join(', ')}`);

    console.log('2. Testing SSE stream on gemini-4-hydrogen...');
    const hydroRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-hydrogen',
        reasoning_effort: 'medium',
        stream: true,
        messages: [{ role: 'user', content: 'Reply with only the word HYDROGEN_SMOKE_OK.' }],
      }),
    });
    const rlRemaining = hydroRes.headers.get('x-ratelimit-remaining-requests');
    const hydro = await readSseResponse(hydroRes);
    assert.match(hydro.content, /HYDROGEN_SMOKE_OK/);
    assert.ok(hydro.events.some((e) => e.done));
    console.log(`   OK: ${hydro.content.trim()} (${hydro.contentChunks} SSE chunks, x-ratelimit-remaining=${rlRemaining})`);

    const [quotaJson, usageJson, acctsJson] = await Promise.all([
      (await fetch(`${baseUrl}/v1/quota`, { headers: authHeaders })).json(),
      (await fetch(`${baseUrl}/v1/usage`, { headers: authHeaders })).json(),
      (await fetch(`${baseUrl}/v1/accounts`, { headers: authHeaders })).json(),
    ]);
    assert.ok(quotaJson.quota?.fiveHour?.total > 0, 'Expected live 5h quota total');
    assert.ok(usageJson.totals?.requests >= 1, 'Expected usage tracker to record request');
    assert.ok(acctsJson.data?.length >= 1, 'Expected at least 1 account in /v1/accounts');
    console.log(`   OK: 5h=${quotaJson.quota.fiveHour.remaining}/${quotaJson.quota.fiveHour.total}, trackedRequests=${usageJson.totals.requests}`);

    console.log('3. Testing SSE reasoning_content on gemini-4-neon (high)...');
    const neonRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        reasoning_effort: 'high',
        stream: true,
        messages: [
          {
            role: 'user',
            content:
              'Solve this logic puzzle step by step: Alice, Bob, and Carol each wear red, blue, or green. Bob wears blue. Alice does not wear red. Who wears red? End with NEON_SMOKE_OK.',
          },
        ],
      }),
    });
    const neon = await readSseResponse(neonRes);
    assert.match(neon.content, /Carol/i);
    assert.match(neon.content, /NEON_SMOKE_OK/);
    assert.ok(neon.reasoning.length > 0, 'Expected non-empty reasoning_content on Neon High');
    console.log(`   OK: reasoningChunks=${neon.reasoningChunks} (${neon.reasoning.length} chars), content=${neon.contentChunks} chunks`);

    console.log('4. Testing multi-turn OpenCode tool-calling stress round-trip...');
    const openCodeTools = [
      {
        type: 'function',
        function: { name: 'execute', description: 'Wrapper', parameters: { type: 'object', properties: {} } },
      },
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file from disk',
          parameters: {
            type: 'object',
            required: ['filePath'],
            properties: { filePath: { type: 'string' } },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'glob',
          description: 'Search files by pattern',
          parameters: {
            type: 'object',
            required: ['pattern'],
            properties: { pattern: { type: 'string' } },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'bash',
          description: 'Run a shell command',
          parameters: {
            type: 'object',
            required: ['command'],
            properties: { command: { type: 'string' } },
          },
        },
      },
    ];

    const turn1 = await (
      await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          tools: openCodeTools,
          tool_choice: 'required',
          messages: [{ role: 'user', content: 'Read package.json so you can tell me the exact package name.' }],
        }),
      })
    ).json();

    assert.equal(turn1.choices[0].finish_reason, 'tool_calls');
    const tc = turn1.choices[0].message.tool_calls?.[0];
    assert.ok(tc, 'Expected a tool call in Turn 1');
    assert.notEqual(tc.function.name, 'execute', 'Code-Mode wrapper should be filtered');
    const parsedArgs = JSON.parse(tc.function.arguments);
    console.log(`   Turn 1 tool call: ${tc.function.name}(${JSON.stringify(parsedArgs)})`);

    const turn2 = await (
      await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          tools: openCodeTools,
          messages: [
            { role: 'user', content: 'Read package.json so you can tell me the exact package name.' },
            turn1.choices[0].message,
            {
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.function.name,
              content: JSON.stringify({ name: 'gemini-web-proxy', version: '0.1.0', license: 'MIT' }),
            },
          ],
        }),
      })
    ).json();

    assert.equal(turn2.choices[0].finish_reason, 'stop');
    assert.match(turn2.choices[0].message.content, /gemini-web-proxy/i);
    console.log(`   Turn 2 final reply: ${turn2.choices[0].message.content}`);

    console.log('5. Testing multimodal PNG Vision upload...');
    const vision = await (
      await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-hydrogen-low',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What is the dominant color in this solid square image? Reply in 1-3 words.' },
                { type: 'image_url', image_url: { url: makeSolidRedPngDataUrl() } },
              ],
            },
          ],
        }),
      })
    ).json();
    assert.match(vision.choices[0].message.content, /red|vermelh|crimson/i);
    console.log(`   OK: Vision response="${vision.choices[0].message.content.trim()}"`);

    console.log('6. Testing stateless /v1/images/generations (b64_json)...');
    const imgRes = await (
      await fetch(`${baseUrl}/v1/images/generations`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'A simple flat blue hexagon icon on pure white background, minimalist vector',
          size: '1024x1024',
          response_format: 'b64_json',
        }),
      })
    ).json();
    assert.ok(imgRes.data?.[0]?.b64_json, 'Expected generated image b64_json');
    const imgBuf = Buffer.from(imgRes.data[0].b64_json, 'base64');
    assert.ok(imgBuf.length > 1024, `Expected image > 1 KB, got ${imgBuf.length}`);
    console.log(`   OK: generated ${imgBuf.length} bytes (${imgRes.data[0].mime_type || 'image'}) in memory`);

    console.log('7. Testing stdio MCP media server against live proxy...');
    const mcpCaps = await testMcpOverStdio(port, config.apiKey);
    console.log(`   OK: MCP capabilities -> images=${mcpCaps.images.length}, videos=${mcpCaps.videos.length}`);

    console.log('\nALL LIVE SMOKE TESTS PASSED!');
  } finally {
    await new Promise((r) => server.close(r));
    await engine.close().catch(() => {});
    rmSync(tmpStateDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
