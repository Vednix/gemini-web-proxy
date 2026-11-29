import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import {
  filterCodeModeWrappers,
  parseEmulatedResponse,
  serializeMessagesToPrompt,
  stageMultimodalAttachments,
} from '../src/lib/emulate.mjs';

const SAMPLE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'execute',
      description: 'Code mode wrapper',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a file',
      parameters: {
        type: 'object',
        required: ['filePath'],
        properties: {
          filePath: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
    },
  },
];

test('filterCodeModeWrappers strips execute/search when regular tools exist', () => {
  const filtered = filterCodeModeWrappers(SAMPLE_TOOLS);
  assert.deepEqual(
    filtered.map((t) => t.function.name),
    ['read'],
  );
});

test('serializeMessagesToPrompt re-serializes history and appends final reminder', () => {
  const { prompt } = serializeMessagesToPrompt({
    customSystemPrompt: 'Be accurate.',
    tools: SAMPLE_TOOLS,
    messages: [
      { role: 'user', content: 'Check package.json' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{"filePath":"package.json"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'read', content: '{"name":"gemini-web-proxy"}' },
    ],
  });

  assert.match(prompt, /Be accurate\./);
  assert.match(prompt, /"status":"continue"/);
  assert.match(prompt, /Tool Result \[read\]/);
  assert.match(prompt, /\[REMINDER\]/);
});

test('parseEmulatedResponse validates schemas, coerces scalar types, and triggers retry on missing required call', () => {
  const valid = parseEmulatedResponse(
    JSON.stringify({
      status: 'continue',
      content: 'Reading package.json',
      tool_calls: [{ name: 'read', arguments: { filePath: 'package.json', limit: '50' } }],
    }),
    SAMPLE_TOOLS,
    'auto',
  );
  assert.equal(valid.needsRetry, false);
  assert.equal(valid.finishReason, 'tool_calls');
  assert.equal(valid.toolCalls[0].function.name, 'read');
  assert.deepEqual(JSON.parse(valid.toolCalls[0].function.arguments), {
    filePath: 'package.json',
    limit: 50,
  });

  const missingReq = parseEmulatedResponse(
    JSON.stringify({
      status: 'continue',
      content: '',
      tool_calls: [{ name: 'read', arguments: {} }],
    }),
    SAMPLE_TOOLS,
    'auto',
  );
  assert.equal(missingReq.needsRetry, true);

  const requiredMissing = parseEmulatedResponse(
    JSON.stringify({ status: 'done', content: 'I cannot', tool_calls: [] }),
    SAMPLE_TOOLS,
    'required',
  );
  assert.equal(requiredMissing.needsRetry, true);
});

test('stageMultimodalAttachments decodes base64 images/files and cleans up temp dir', () => {
  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7l0AAAAASUVORK5CYII=';
  const staged = stageMultimodalAttachments([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What color is this?' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${tinyPngB64}` } },
      ],
    },
  ]);

  assert.equal(staged.attachments.length, 1);
  assert.equal(existsSync(staged.attachments[0]), true);
  staged.cleanup();
  assert.equal(existsSync(staged.attachments[0]), false);
});
