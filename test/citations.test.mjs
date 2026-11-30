import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTextDelta, stripCitationMarkers } from '../src/lib/proto.mjs';

test('removes Gemini inline citation markers from finished text', () => {
  assert.equal(stripCitationMarkers('Red[cite: 1].'), 'Red.');
  assert.equal(stripCitationMarkers('The sky is blue [cite: 1, 2].'), 'The sky is blue.');
  assert.equal(stripCitationMarkers('[cite_start]Alice wins.[cite: 3] Next.'), 'Alice wins. Next.');
  assert.equal(stripCitationMarkers('a[cite_end] b'), 'a b');
});

test('leaves ordinary brackets alone', () => {
  const code = 'const xs = [1, 2]; xs[0]; see [docs](https://example.com) [citation needed]';
  assert.equal(stripCitationMarkers(code), code);
  assert.equal(stripCitationMarkers('ends with ['), 'ends with [');
  assert.equal(stripCitationMarkers(''), '');
  assert.equal(stripCitationMarkers(null), null);
});

test('holds back a partial marker while streaming, never retracting emitted text', () => {
  const frames = ['Red', 'Red[ci', 'Red[cite: 1', 'Red[cite: 1].', 'Red[cite: 1]. Done'];
  let prev = '';
  let streamed = '';
  for (const raw of frames) {
    const clean = stripCitationMarkers(raw, { partial: true });
    assert.ok(clean.startsWith(prev), `"${clean}" must extend "${prev}"`);
    const { delta, nextText } = computeTextDelta(prev, clean);
    streamed += delta;
    prev = nextText;
  }
  assert.equal(streamed, 'Red. Done');
  assert.equal(stripCitationMarkers('xs[', { partial: true }), 'xs');
  assert.equal(stripCitationMarkers('xs[0', { partial: true }), 'xs[0');
});
