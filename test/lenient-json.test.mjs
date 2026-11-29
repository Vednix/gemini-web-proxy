import assert from 'node:assert/strict';
import test from 'node:test';
import { extractEnvelopeObject, readLenientJson, stripTrailingCommas } from '../src/lib/lenient-json.mjs';
import { estimatePromptTokens, repairJsonControlChars, stripNullBytes } from '../src/lib/sanitize.mjs';

test('sanitize handles NUL bytes, JSON control chars, and multimodal token estimation', () => {
  assert.equal(stripNullBytes('abc\u0000def'), 'abcdef');

  const broken = '{"content":"line1\nline2\ttab","ok":true}';
  const repaired = repairJsonControlChars(broken);
  assert.deepEqual(JSON.parse(repaired), { content: 'line1\nline2\ttab', ok: true });

  const hugeBase64 = 'A'.repeat(200_000);
  const tokens = estimatePromptTokens([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${hugeBase64}` } },
        { type: 'input_file', filename: 'spec.pdf', file_data: hugeBase64 },
      ],
    },
  ]);
  assert.ok(tokens < 1000, `Expected multimodal estimate < 1000 without counting raw base64, got ${tokens}`);
});

test('lenient-json parses fenced blocks, trailing commas, and unescaped newlines', () => {
  assert.equal(stripTrailingCommas('{"a":1,"b":[1,2,],}'), '{"a":1,"b":[1,2]}');

  const noisy = `Here is the response:
\`\`\`json
{
  "status": "continue",
  "content": "Checking file
on line 2",
  "tool_calls": [
    {"name": "read", "arguments": {"path": "package.json",},},
  ],
}
\`\`\``;

  const env = extractEnvelopeObject(noisy);
  assert.equal(env.status, 'continue');
  assert.equal(env.content, 'Checking file\non line 2');
  assert.equal(env.tool_calls[0].name, 'read');
  assert.equal(env.tool_calls[0].arguments.path, 'package.json');

  assert.deepEqual(readLenientJson('[1, 2, 3,]'), [1, 2, 3]);
});
