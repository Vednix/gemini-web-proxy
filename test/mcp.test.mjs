import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createMcpDispatcher, McpStdioTransport } from '../src/lib/mcp.mjs';

test('MCP dispatcher responds to initialize, tools/list, and tools/call over newline & Content-Length framing', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  output.on('data', (chunk) => received.push(chunk.toString('utf8')));

  const dispatch = createMcpDispatcher({
    callProxy: async ({ reqPath }) => {
      if (reqPath === '/v1/images/models') return { data: [{ id: 'gemini-image' }] };
      if (reqPath === '/v1/videos/models') return { data: [{ id: 'gemini-video' }] };
      if (reqPath === '/v1/images/generations') {
        return { data: [{ url: 'http://127.0.0.1:3458/v1/media/img_1.png', b64_json: 'AAAA', revised_prompt: 'hex' }] };
      }
      return {};
    },
  });

  const transport = new McpStdioTransport(input, output, dispatch);
  transport.start();

  // 1. Newline JSON-RPC initialize + tools/list
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  await new Promise((r) => setTimeout(r, 40));

  const lines = received.join('').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].result.serverInfo.name, 'gemini-web-media');
  assert.equal(lines[1].result.tools.length, 4);

  // 2. Content-Length framed tools/call
  received.length = 0;
  const callPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'generate_image', arguments: { prompt: 'blue hexagon' } },
  });
  input.write(`Content-Length: ${Buffer.byteLength(callPayload, 'utf8')}\r\n\r\n${callPayload}`);
  await new Promise((r) => setTimeout(r, 40));

  const framedOut = received.join('');
  assert.match(framedOut, /^Content-Length:\s*\d+\r\n\r\n/);
  const jsonPart = framedOut.split('\r\n\r\n')[1];
  const callRes = JSON.parse(jsonPart);
  assert.equal(callRes.id, 3);
  assert.equal(callRes.result.content[1].type, 'image');
});
