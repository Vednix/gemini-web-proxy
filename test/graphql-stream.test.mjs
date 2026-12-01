import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTextDelta, decodeAnyFrame, decodeGraphqlFrame, WebChannelStreamParser } from '../src/lib/proto.mjs';

// Synthetic frames shaped like Gemini's new-UI executeGraphqlStream (captured 2026-12-01).
function frame(seq, generate) {
  const body = JSON.stringify([[seq, [{ subscriptionId: '1', event: { payloadJson: JSON.stringify({ data: { generate } }) } }]]]);
  return `${body.length}\n${body}`;
}
function gen(phase, text, { final = false, thoughts = null } = {}) {
  return {
    phase,
    conversationId: 'c_abc123',
    requestId: 'r_def456',
    error: null,
    turn: {
      response: {
        finalResponse: final,
        selectedResponseId: 'rc_1',
        modelAttributionName: '4 Hydrogen',
        thinkingLevel: 'THINKING_LEVEL_STANDARD',
        modelResponses:
          text == null
            ? []
            : [{ responseId: 'rc_1', textResponse: { text }, thoughts, completeness: { state: final ? 'STATE_COMPLETE' : 'STATE_PARTIAL' } }],
      },
    },
  };
}

test('new-UI GraphQL stream frames decode to cumulative markdown with served model and completion', () => {
  const parser = new WebChannelStreamParser();
  const chunks = [
    '14\n[[1,["noop"]]]',
    frame(2, gen('ROUTED', null)),
    frame(3, gen('STREAMING', '```python\ndef add(a, b):')),
    frame(4, gen('STREAMING', '```python\ndef add(a, b):\n    return a + b\n```\n\n* one', { thoughts: [{ text: 'Plan the function.' }] })),
    frame(5, gen('COMPLETED', '```python\ndef add(a, b):\n    return a + b\n```\n\n* one\n* two', { final: true })),
  ];
  let prev = '';
  let streamed = '';
  let last = null;
  for (const c of chunks) {
    for (const item of parser.feed(c)) {
      const f = decodeAnyFrame(item.payload);
      if (!f) continue;
      last = f;
      if (f.text != null) {
        const { delta, nextText } = computeTextDelta(prev, f.text);
        streamed += delta;
        prev = nextText;
      }
    }
  }
  assert.equal(streamed, '```python\ndef add(a, b):\n    return a + b\n```\n\n* one\n* two', 'markdown kept verbatim');
  assert.equal(last.finished, true);
  assert.equal(last.cid, 'c_abc123');
  assert.equal(last.rid, 'r_def456');
  assert.equal(last.rcid, 'rc_1');
  assert.equal(last.servedModelLabel, '4 Hydrogen');
  assert.equal(last.servedThinkingLevel, 'THINKING_LEVEL_STANDARD');
});

test('thoughts, errors and non-turn frames', () => {
  const withThoughts = decodeGraphqlFrame({ event: { payloadJson: JSON.stringify({ data: { generate: gen('STREAMING', 'x', { thoughts: [{ text: 'a' }, { text: 'b' }] }) } }) } });
  assert.equal(withThoughts.thoughts, 'a\n\nb');
  const failed = gen('COMPLETED', null, { final: true });
  failed.error = { message: 'Something went wrong' };
  assert.equal(decodeGraphqlFrame({ event: { payloadJson: JSON.stringify({ data: { generate: failed } }) } }).errorMessage, 'Something went wrong');
  assert.equal(decodeAnyFrame({ sessionResponse: { initialResponse: {} } }), null);
  assert.equal(decodeAnyFrame('noop'), null, 'old-UI string payloads still go to the protobuf decoder');
});
