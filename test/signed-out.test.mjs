import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccountPool } from '../src/lib/account-pool.mjs';
import { createSignedOutError } from '../src/lib/browser-engine.mjs';
import { loadConfig, resolveAccountPaths } from '../src/lib/config.mjs';
import { writeSecretJson } from '../src/lib/env.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { createProxyServer } from '../src/lib/server.mjs';

function proCatalog() {
  const ot = new Array(25).fill(null);
  ot[15] = [['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []]];
  ot[24] = ['neon_pro_policy', [[['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2]]];
  return parseAccountModels(ot, [2, [[2400, 0, 1, [[1795986864, 0]], null, null, 2400]], false]);
}

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

test('a signed-out account is skipped, flagged in /health, and the turn is answered elsewhere', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-signedout-'));
  const calls = [];
  const engines = {
    default: {
      maxTabs: 1,
      started: true,
      activeTurn: null,
      async generateTurn() {
        calls.push('default');
        throw createSignedOutError('default');
      },
      async close() {},
    },
    work: {
      maxTabs: 1,
      started: true,
      activeTurn: null,
      async generateTurn() {
        calls.push('work');
        return { text: 'FROM-WORK', thoughts: '', servedModelLabel: '4 Hydrogen', mediaUrls: [] };
      },
      async close() {},
    },
  };
  try {
    for (const id of ['default', 'work']) {
      writeSecretJson(resolveAccountPaths(dir, id).sessionFile, { cookies: [{ name: '__Secure-1PSID', value: id }] });
      writeSecretJson(resolveAccountPaths(dir, id).modelsCacheFile, proCatalog());
    }
    const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: dir });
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
      const ask = () =>
        fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'hi' }] }),
        });
      const res = await ask();
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, 'FROM-WORK');
      assert.equal(json.gemini_web.account_id, 'work');
      assert.deepEqual(calls, ['default', 'work']);

      // The next request goes straight to the healthy account.
      await (await ask()).json();
      assert.deepEqual(calls, ['default', 'work', 'work']);

      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      const def = health.accounts.find((a) => a.accountId === 'default');
      assert.equal(def.signedOut, true);
      assert.equal(def.authenticated, false);
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the signed-out error is a clear 401 with a fix', () => {
  const err = createSignedOutError('isabelly');
  assert.equal(err.statusCode, 401);
  assert.equal(err.code, 'session_signed_out');
  assert.match(err.message, /isabelly/);
  assert.match(err.message, /pick 3/);
});

test('a model missing from the Gemini menu gets a clear 400 listing what the menu offers', async () => {
  const { createModelNotInMenuError } = await import('../src/lib/browser-engine.mjs');
  const err = createModelNotInMenuError({ id: 'gemini-4-carbon', name: '4 Carbon' }, 'default', ['Auto', '4 Hydrogen', '4 Neon']);
  assert.equal(err.statusCode, 400);
  assert.equal(err.code, 'model_not_in_menu');
  assert.match(err.message, /4 Carbon is not in the Gemini model menu of account "default"/);
  assert.match(err.message, /offers: Auto, 4 Hydrogen, 4 Neon/);
  assert.match(err.message, /refresh=1/);
});
