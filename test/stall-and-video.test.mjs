import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccountPool } from '../src/lib/account-pool.mjs';
import { createNoResponseError } from '../src/lib/browser-engine.mjs';
import { loadConfig, resolveAccountPaths } from '../src/lib/config.mjs';
import { writeSecretJson } from '../src/lib/env.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { createProxyServer } from '../src/lib/server.mjs';
import { generateVideo } from '../src/lib/videogen.mjs';

function proCatalog() {
  const ot = new Array(25).fill(null);
  ot[15] = [['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []]];
  ot[24] = ['neon_pro_policy', [[['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2]]];
  return parseAccountModels(ot, [2, [[2400, 0, 1, [[1795986864, 0]], null, null, 2400]], false]);
}

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

test('a stalled chat turn is retried on another pooled account and reports that account', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-stall-'));
  const calls = [];
  const engines = {
    default: {
      maxTabs: 1,
      started: true,
      activeTurn: null,
      async generateTurn({ model }) {
        calls.push('default');
        throw createNoResponseError(model, 90000);
      },
      async close() {},
    },
    work: {
      maxTabs: 1,
      started: true,
      activeTurn: null,
      async generateTurn() {
        calls.push('work');
        // First reply is Gemini's error banner, which forces a corrective retry.
        const text = calls.filter((c) => c === 'work').length === 1
          ? 'Sorry, something went wrong. Please try your request again.'
          : 'ANSWER-FROM-WORK';
        return { text, thoughts: '', servedModelLabel: '4 Hydrogen', mediaUrls: [] };
      },
      async close() {},
    },
  };
  try {
    for (const id of ['default', 'work']) {
      writeSecretJson(resolveAccountPaths(dir, id).sessionFile, { cookies: [{ name: '__Secure-1PSID', value: id }] });
      writeSecretJson(resolveAccountPaths(dir, id).modelsCacheFile, proCatalog());
    }
    const config = { ...loadConfig({ GEMINI_WEB_CONFIG_DIR: dir }), stallFallback: '' };
    const pool = new AccountPool(config, {
      accountIds: ['default', 'work'],
      engineFactory: (cfg) => engines[cfg.accountId],
      strategy: 'manual',
      logger: silentLogger,
    });
    const server = createProxyServer({ config, accountPool: pool, logger: silentLogger });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address();
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'hi' }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, 'ANSWER-FROM-WORK');
      assert.equal(json.gemini_web.account_id, 'work');
      assert.equal(res.headers.get('x-gemini-account'), 'work', 'header names the account that answered');
      // The corrective retry stays on the account that answered, not the one that stalled.
      assert.deepEqual(calls, ['default', 'work', 'work']);
      assert.equal(pool.getSlot('work').usageTracker.state.totals.requests, 1, 'usage recorded on the answering account');
      assert.equal(pool.getSlot('default').usageTracker.state.totals.requests || 0, 0);
      assert.equal(pool.getSlot('work').inflight || 0, 0, 'borrowed slot released');
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generateVideo waits for the asynchronous Veo result in the saved conversation', async () => {
  const seen = {};
  const engine = {
    async generateTurn(opts) {
      seen.temporaryChat = opts.temporaryChat;
      seen.tool = opts.tool;
      return { text: "I'm generating your video. This can take a few minutes, so check back later.", cid: 'c_abc123', mediaUrls: [] };
    },
    async waitForConversationVideo(cid, opts) {
      seen.cid = cid;
      assert.equal(opts.isPending('check back later'), true);
      return { urls: ['https://contribution.usercontent.google.com/download?c=x&filename=v.mp4'], text: 'Your video is ready!' };
    },
    async fetchMediaBase64(url) {
      seen.url = url;
      return { mimeType: 'video/mp4', base64: Buffer.from('....ftypmp42').toString('base64'), size: 12 };
    },
  };
  const out = await generateVideo({ engine, catalog: { ...proCatalog(), tools: { video: { enabled: true } } }, body: { prompt: 'a boat' } });
  assert.equal(seen.tool, 'video');
  assert.equal(seen.temporaryChat, false, 'video runs in a saved chat so it can be reopened');
  assert.equal(seen.cid, 'c_abc123');
  assert.match(seen.url, /contribution\.usercontent\.google\.com/);
  assert.equal(out.data.length, 1);
  assert.ok(out.data[0].b64_json);
});

test('generateVideo reports a full-capacity reply as a retryable 503', async () => {
  const engine = {
    async generateTurn() {
      return { text: "I'm experiencing unusually high traffic right now generating videos and am at full capacity.", cid: 'c_x', mediaUrls: [] };
    },
  };
  await assert.rejects(
    generateVideo({ engine, catalog: { ...proCatalog(), tools: { video: { enabled: true } } }, body: { prompt: 'a boat' } }),
    (err) => err.statusCode === 503 && err.errorCode === 'gemini_capacity',
  );
});

test('a video turn that times out reopens the conversation and reports what Gemini actually said', async () => {
  let reopened = null;
  const engine = {
    async generateTurn() {
      const err = new Error('Gemini generation timed out after 120000ms');
      err.errorCode = 'gemini_timeout';
      err.conversationId = 'c_late';
      throw err;
    },
    async waitForConversationVideo(cid, opts) {
      reopened = cid;
      const text = "I'm sorry, I'm experiencing unusually high traffic right now generating videos and am at full capacity.";
      assert.equal(opts.isPending(text), false);
      return { urls: [], text };
    },
  };
  await assert.rejects(
    generateVideo({ engine, catalog: { ...proCatalog(), tools: { video: { enabled: true } } }, body: { prompt: 'a lake' } }),
    (err) => err.statusCode === 503 && err.errorCode === 'gemini_capacity',
  );
  assert.equal(reopened, 'c_late');
});

test('accounts that stall repeatedly are de-prioritised and flagged as degraded', async () => {
  const { recordSlotStall, recentStalls, describePool, STALL_WINDOW_MS } = await import('../src/lib/account-pool.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-degraded-'));
  const fakeEngine = () => ({ maxTabs: 1, started: true, activeTurn: null, async close() {} });
  try {
    for (const id of ['default', 'work']) {
      writeSecretJson(resolveAccountPaths(dir, id).sessionFile, { cookies: [{ name: '__Secure-1PSID', value: id }] });
      writeSecretJson(resolveAccountPaths(dir, id).modelsCacheFile, proCatalog());
    }
    const pool = new AccountPool(loadConfig({ GEMINI_WEB_CONFIG_DIR: dir }), {
      accountIds: ['default', 'work'],
      engineFactory: fakeEngine,
      maxActiveBrowsers: 2,
      logger: silentLogger,
    });
    const slotA = pool.getSlot('default');
    const now = Date.now();
    recordSlotStall(slotA, now - STALL_WINDOW_MS - 1000);
    assert.equal(recentStalls(slotA, now), 0, 'old stalls expire');
    recordSlotStall(slotA, now);
    recordSlotStall(slotA, now);
    assert.equal(recentStalls(slotA, now), 2);
    for (let i = 0; i < 4; i++) {
      const { slot, release } = await pool.acquireSlot({ modelField: 'gemini-4-hydrogen' });
      assert.equal(slot.accountId, 'work', 'idle healthy account preferred over the stalling one');
      release();
    }
    const status = describePool(pool.getAllSlots());
    assert.equal(status.accounts.find((a) => a.accountId === 'default').degraded, true);
    assert.equal(status.accounts.find((a) => a.accountId === 'work').degraded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
