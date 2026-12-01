import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabCrashedError, scaledCdpTimeoutMs } from '../src/lib/browser-engine.mjs';
import { CdpClient } from '../src/lib/cdp.mjs';

test('a crashed tab rejects every pending DevTools call at once', async () => {
  const fake = { pending: new Map() };
  const calls = [1, 2].map(
    (id) =>
      new Promise((resolve, reject) => {
        fake.pending.set(id, { resolve, reject, timer: setTimeout(() => {}, 60000), method: 'Runtime.evaluate' });
      }),
  );
  const err = createTabCrashedError(250000);
  CdpClient.prototype.failPending.call(fake, err);
  for (const p of calls) await assert.rejects(p, /Gemini tab crashed with a 250k-character prompt/);
  assert.equal(fake.pending.size, 0);
  assert.equal(err.statusCode, 503);
  assert.equal(err.code, 'tab_crashed');
});

test('DevTools timeouts scale with the prompt size and stay bounded', () => {
  assert.equal(scaledCdpTimeoutMs(0), 20000);
  assert.equal(scaledCdpTimeoutMs(4000), 23000);
  assert.equal(scaledCdpTimeoutMs(250000), 95000);
  assert.equal(scaledCdpTimeoutMs(5_000_000), 240000);
});

test('prompts over the 32,000-char chat box go to an attached file with the end kept inline', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const { overflowPromptToFile, GEMINI_CHAT_BOX_MAX } = await import('../src/lib/browser-engine.mjs');
  assert.equal(overflowPromptToFile('short prompt'), null);
  const big = `### Rules\nreply in JSON\n\n${'old turn\n'.repeat(40000)}\n\nUSER: what is 2+2?\n\n[REMINDER] Respond ONLY with the JSON envelope.`;
  const o = overflowPromptToFile(big, 30000);
  try {
    assert.ok(o.prompt.length <= 30000 && o.prompt.length < GEMINI_CHAT_BOX_MAX);
    assert.match(o.prompt, /attached file full-request\.txt/);
    assert.match(o.prompt, /USER: what is 2\+2\?/);
    assert.ok(o.prompt.endsWith('Respond ONLY with the JSON envelope.'));
    assert.equal(readFileSync(o.file, 'utf8'), big, 'the file holds the whole prompt');
  } finally {
    o.cleanup();
  }
  assert.equal(existsSync(o.file), false);
});
