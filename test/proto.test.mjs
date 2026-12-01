import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeTextDelta,
  decodeStreamFrame,
  pbDecode,
  pbFields,
  getInt,
  getMsg,
  getStr,
  WebChannelStreamParser,
} from '../src/lib/proto.mjs';

function encodeVarint(num) {
  let n = BigInt(num);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function fieldBytes(fn, wireType, payload) {
  const tag = encodeVarint((fn << 3) | wireType);
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([tag, encodeVarint(buf.length), buf]);
}

test('pbFields and schema getters handle ASCII hex IDs without misparsing', () => {
  const cand = Buffer.concat([
    fieldBytes(1, 2, 'rc_abc123'),
    fieldBytes(2, 2, fieldBytes(1, 2, 'Hello Neon!')),
    fieldBytes(9, 2, fieldBytes(1, 0, 2)),
    fieldBytes(38, 2, fieldBytes(1, 2, fieldBytes(1, 2, 'Thinking step 1'))),
    fieldBytes(
      13,
      2,
      Buffer.concat([
        fieldBytes(8, 2, 'https://lh3.googleusercontent.com/test-image=s1024'),
        fieldBytes(6, 2, Buffer.from([0xff, 0xfe, 0x01])),
      ]),
    ),
  ]);
  const conv = Buffer.concat([
    fieldBytes(1, 2, 'c_conv1'),
    fieldBytes(2, 2, 'r_resp1'),
  ]);
  const f4 = Buffer.concat([
    fieldBytes(2, 2, conv),
    fieldBytes(5, 2, cand),
    fieldBytes(40, 2, '56fdd199312815e2'),
    fieldBytes(43, 2, '4 Hydrogen High'),
    fieldBytes(59, 0, 1),
    fieldBytes(60, 0, 2),
  ]);
  const envelope = fieldBytes(
    2,
    2,
    fieldBytes(7, 2, fieldBytes(1, 2, fieldBytes(4, 2, fieldBytes(4, 2, f4)))),
  );

  const root = pbFields(envelope);
  const decodedF4 = getMsg(getMsg(getMsg(getMsg(getMsg(root, 2), 7), 1), 4), 4);
  assert.equal(getStr(decodedF4, 40), '56fdd199312815e2');
  assert.equal(getInt(decodedF4, 59), 1);
  assert.equal(getInt(decodedF4, 60), 2);

  const frame = decodeStreamFrame(envelope.toString('base64'));
  assert.equal(frame.cid, 'c_conv1');
  assert.equal(frame.rid, 'r_resp1');
  assert.equal(frame.rcid, 'rc_abc123');
  assert.equal(frame.text, 'Hello Neon!');
  assert.equal(frame.thoughts, 'Thinking step 1');
  assert.equal(frame.finished, true);
  assert.equal(frame.servedModelId, '56fdd199312815e2');
  assert.equal(frame.servedModelLabel, '4 Hydrogen High');
  assert.deepEqual(frame.mediaUrls, ['https://lh3.googleusercontent.com/test-image=s1024']);

  // pbDecode also keeps printable UTF-8 hex ID intact
  const flat = pbDecode(f4);
  assert.equal(flat.f40, '56fdd199312815e2');
});

test('WebChannelStreamParser handles chunk splits, keepalives, and terminal frames', () => {
  const parser = new WebChannelStreamParser();
  const payload1 = JSON.stringify([[1, ['CgA=']], [2, ['noop']]]);
  const payload2 = JSON.stringify([[3, ['IgA=']]]);
  const wire = `${payload1.length}\n${payload1}\n${payload2.length}\n${payload2}`;

  const mid = Math.floor(wire.length / 2);
  const firstHalf = parser.feed(wire.slice(0, mid));
  const secondHalf = parser.feed(wire.slice(mid));
  const all = [...firstHalf, ...secondHalf];

  assert.equal(all.length, 3);
  assert.equal(decodeStreamFrame(all[0].payload), null);
  assert.equal(decodeStreamFrame(all[1].payload), null);
  assert.deepEqual(decodeStreamFrame(all[2].payload), { terminal: true });
});

test('computeTextDelta computes clean incremental slices', () => {
  assert.deepEqual(computeTextDelta('', 'Hello'), { delta: 'Hello', nextText: 'Hello' });
  assert.deepEqual(computeTextDelta('Hello', 'Hello world'), {
    delta: ' world',
    nextText: 'Hello world',
  });
  assert.deepEqual(computeTextDelta('Hello world', ''), {
    delta: '',
    nextText: 'Hello world',
  });
});

test('a stream joined mid-frame resyncs on the next real frame instead of stalling', async () => {
  const { WebChannelStreamParser } = await import('../src/lib/proto.mjs');
  const parser = new WebChannelStreamParser();
  const frame = JSON.stringify([[7, ['payload-ok']]]);
  // The tail of an earlier frame starts with digits and a newline, which looked like a length
  // prefix and made the parser wait for 98765 characters that never came.
  const items = parser.feed(`98765\nrest of a frame from another stream"]]]\n${frame.length}\n${frame}`);
  assert.deepEqual(items.map((i) => i.payload), ['payload-ok']);
});

test('a re-delivered older frame adds nothing and does not rewind the text', async () => {
  const { computeTextDelta } = await import('../src/lib/proto.mjs');
  let state = '';
  let streamed = '';
  for (const frameText of ['1 2', '1 2 3 4', '1 2', '1 2 3 4 5 6']) {
    const { delta, nextText } = computeTextDelta(state, frameText);
    streamed += delta;
    state = nextText;
  }
  assert.equal(streamed, '1 2 3 4 5 6');
  assert.equal(state, '1 2 3 4 5 6');
});
