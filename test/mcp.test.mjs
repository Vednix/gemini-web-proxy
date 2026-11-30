import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createMcpDispatcher, McpStdioTransport, resolveMcpOutputDir } from '../src/lib/mcp.mjs';

test('MCP dispatcher responds to initialize, tools/list, and tools/call over newline & Content-Length framing', async () => {
  assert.equal(resolveMcpOutputDir({}), 'generated-images');
  assert.equal(resolveMcpOutputDir({ GEMINI_WEB_MCP_OUTPUT_DIR: 'none' }), '');
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-mcp-'));
  const savedFile = path.join(tmpDir, 'out.png');
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  output.on('data', (chunk) => received.push(chunk.toString('utf8')));

  const dispatch = createMcpDispatcher({
    callProxy: async ({ reqPath }) => {
      if (reqPath === '/v1/images/models') {
        return {
          object: 'list',
          data: [{ id: 'gemini-image', aliases: ['nano-banana'] }],
          generation: { default: 'gemini-image', data: [{ id: 'gemini-image' }] },
          edit: { default: 'gemini-image', data: [{ id: 'gemini-image' }] },
        };
      }
      if (reqPath === '/v1/videos/models') return { data: [{ id: 'gemini-video' }] };
      if (reqPath === '/v1/images/generations') {
        return { data: [{ b64_json: Buffer.from('PNGDATA').toString('base64'), mime_type: 'image/png', revised_prompt: 'hex' }] };
      }
      return {};
    },
  });

  try {
    const transport = new McpStdioTransport(input, output, dispatch);
    transport.start();

    // 1. Newline JSON-RPC initialize + tools/list
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    const lines = received.join('').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].result.serverInfo.name, 'gemini-web-media');
    assert.equal(lines[1].result.tools.length, 5);
    assert.ok(lines[1].result.tools.some((t) => t.name === 'list_image_models'));

    // 2. Stateless default: without output_path / output_dir, returns image in memory and writes nothing
    received.length = 0;
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'stateless hex' } },
    })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    const statelessRes = JSON.parse(received.join('').trim());
    const statelessMeta = JSON.parse(statelessRes.result.content[0].text);
    assert.equal(statelessMeta.saved_to, null);
    assert.equal(statelessRes.result.content[1].type, 'image');

    // 3. list_image_models returns generation + edit catalog
    received.length = 0;
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'list_image_models', arguments: {} },
    })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    const modelsRes = JSON.parse(received.join('').trim());
    const modelsJson = JSON.parse(modelsRes.result.content[0].text);
    assert.equal(modelsJson.generation.default, 'gemini-image');

    // 4. Content-Length framed tools/call saves file on client disk ONLY when output_path/output_dir given
    received.length = 0;
    const callPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'blue hexagon', output_path: savedFile } },
    });
    input.write(`Content-Length: ${Buffer.byteLength(callPayload, 'utf8')}\r\n\r\n${callPayload}`);
    await new Promise((r) => setTimeout(r, 40));

    const framedOut = received.join('');
    assert.match(framedOut, /^Content-Length:\s*\d+\r\n\r\n/);
    const jsonPart = framedOut.split('\r\n\r\n')[1];
    const callRes = JSON.parse(jsonPart);
    assert.equal(callRes.id, 3);
    assert.equal(callRes.result.content[1].type, 'image');
    assert.equal(existsSync(savedFile), true);
    assert.equal(readFileSync(savedFile, 'utf8'), 'PNGDATA');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
