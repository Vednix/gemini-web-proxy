import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccountPool } from '../src/lib/account-pool.mjs';
import { evaluateHardwareSizing, loadConfig, parseCliOverrides, resolveAccountConfig } from '../src/lib/config.mjs';
import { writeSecretJson } from '../src/lib/env.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { createProxyServer } from '../src/lib/server.mjs';
import { UsageTracker } from '../src/lib/usage-tracker.mjs';

function makeMockCatalog(tierName, remaining5h, total5h) {
  const ot = new Array(25).fill(null);
  ot[15] = [
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []],
    ['e6fa609c3fa255c0', 'Neon', '4 Neon', []],
  ];
  ot[19] = [[14, 'Image']];
  ot[24] = [
    tierName === 'Google AI Pro' ? 'neon_pro_policy' : 'free_policy',
    [
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[4, 'Medium']], 2],
      ...(tierName === 'Google AI Pro'
        ? [[['', 3, false, null, 'Neon', '4 Neon', null], [[4, 'Medium'], [2, 'High']], 2]]
        : []),
    ],
  ];
  return parseAccountModels(
    ot,
    [
      tierName === 'Google AI Pro' ? 2 : 1,
      [[remaining5h, 1 - remaining5h / total5h, 1, [[1795986864, 0]], null, null, total5h]],
      false,
    ],
  );
}

test('UsageTracker persists request counts, token sums, and compute-unit delta across snapshots', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-usage-'));
  try {
    const usageFile = path.join(tmpDir, 'usage.json');
    const tracker = new UsageTracker(usageFile, 'work');
    tracker.recordQuotaSnapshot({
      fiveHour: { remaining: 2400, total: 2400, resetAt: '2026-11-29T22:00:00.000Z' },
    }, 'Google AI Pro');
    tracker.recordRequest({
      endpoint: '/v1/chat/completions',
      model: 'gemini-4-neon-high',
      status: 200,
      durationMs: 1200,
      promptTokens: 100,
      completionTokens: 250,
      reasoningTokens: 80,
      isToolCall: true,
    });
    tracker.recordQuotaSnapshot({
      fiveHour: { remaining: 2350, total: 2400, resetAt: '2026-11-29T22:00:00.000Z' },
    }, 'Google AI Pro');

    const reloaded = new UsageTracker(usageFile, 'work');
    const summary = reloaded.getSummary();
    assert.equal(summary.accountId, 'work');
    assert.equal(summary.totals.requests, 1);
    assert.equal(summary.totals.toolCallRequests, 1);
    assert.equal(summary.totals.promptTokens, 100);
    assert.equal(summary.totals.completionTokens, 250);
    assert.equal(summary.totals.reasoningTokens, 80);
    assert.equal(summary.totals.observedComputeUnitsUsed, 50);
    assert.equal(summary.latestQuota.fiveHour.remaining, 2350);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config & AccountPool support multi-account isolation, quota-aware selection, LRU hibernation, and /v1/usage + /v1/accounts', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-pool-'));
  try {
    const overrides = parseCliOverrides(['--accounts', 'alpha,beta', '--port', '4455', '--max-active-browsers', '1']);
    const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: tmpDir }, overrides);
    assert.equal(config.port, 4455);
    assert.deepEqual(config.accountsList, ['alpha', 'beta']);

    const alphaCfg = resolveAccountConfig(config, 'alpha');
    const betaCfg = resolveAccountConfig(config, 'beta');
    writeSecretJson(alphaCfg.sessionFile, { cookies: [{ name: '__Secure-1PSID', value: 'a', domain: '.google.com' }] });
    writeSecretJson(alphaCfg.modelsCacheFile, makeMockCatalog('Google AI Pro', 400, 2400));
    writeSecretJson(betaCfg.sessionFile, { cookies: [{ name: '__Secure-1PSID', value: 'b', domain: '.google.com' }] });
    writeSecretJson(betaCfg.modelsCacheFile, makeMockCatalog('Google AI Pro', 2100, 2400));

    const engines = new Map();
    const pool = new AccountPool(config, {
      maxActiveBrowsers: 1,
      engineFactory: (acctCfg) => {
        const fake = {
          started: false,
          activeTurn: null,
          hibernations: 0,
          async generateTurn({ model }) {
            fake.started = true;
            return {
              text: `served by ${acctCfg.accountId} (${model.id})`,
              thoughts: 'step',
              servedModelLabel: model.name,
              mediaUrls: [],
            };
          },
          async hibernate() {
            fake.started = false;
            fake.hibernations++;
          },
          async close() {
            fake.started = false;
          },
        };
        engines.set(acctCfg.accountId, fake);
        return fake;
      },
    });

    const server = createProxyServer({
      config,
      accountPool: pool,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Default routing picks 'beta' because it has 2100 remaining vs alpha's 400
      const resAuto = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon-medium', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resAuto.status, 200);
      assert.equal(resAuto.headers.get('x-gemini-account'), 'beta');
      assert.equal(resAuto.headers.get('x-ratelimit-remaining-requests'), '2100');
      const jsonAuto = await resAuto.json();
      assert.match(jsonAuto.choices[0].message.content, /served by beta/);

      // 2. Explicit routing via X-Gemini-Account: alpha hibernates beta (maxActiveBrowsers=1)
      const resAlpha = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Gemini-Account': 'alpha' },
        body: JSON.stringify({ model: 'gemini-4-neon-high', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resAlpha.status, 200);
      assert.equal(resAlpha.headers.get('x-gemini-account'), 'alpha');
      assert.equal(engines.get('beta').hibernations, 1);
      assert.equal(engines.get('beta').started, false);
      assert.equal(engines.get('alpha').started, true);

      // 3. Prefix routing via model "beta/gemini-4-hydrogen-medium"
      const resPrefix = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'beta/gemini-4-hydrogen-medium', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resPrefix.headers.get('x-gemini-account'), 'beta');

      // 4. Inspect /v1/accounts and /v1/usage?account=beta
      const accountsRes = await (await fetch(`${baseUrl}/v1/accounts`)).json();
      assert.equal(accountsRes.data.length, 2);
      const usageBeta = await (await fetch(`${baseUrl}/v1/usage?account=beta`)).json();
      assert.equal(usageBeta.accountId, 'beta');
      assert.equal(usageBeta.totals.requests, 2);
    } finally {
      await new Promise((r) => server.close(r));
      await pool.closeAll();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AccountPool supports idle selection, warm stickiness when max=1, 0-quota avoidance, round-robin, manual, and evaluateHardwareSizing', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-pool-idle-'));
  try {
    const config = loadConfig(
      { GEMINI_WEB_CONFIG_DIR: tmpDir },
      parseCliOverrides(['--accounts', 'alpha,beta', '--max-active-browsers', '2']),
    );
    for (const [id, rem] of [['alpha', 400], ['beta', 2100]]) {
      const cfg = resolveAccountConfig(config, id);
      writeSecretJson(cfg.sessionFile, { cookies: [{ name: '__Secure-1PSID', value: id, domain: '.google.com' }] });
      writeSecretJson(cfg.modelsCacheFile, makeMockCatalog('Google AI Pro', rem, 2400));
    }
    const pool = new AccountPool(config, {
      maxActiveBrowsers: 2,
      engineFactory: () => ({ started: false, activeTurn: null, async close() {} }),
    });
    try {
      // 1. Simulate beta currently mid-turn; acquireSlot prefers idle alpha instead of queuing on beta
      pool.getSlot('beta').engine.activeTurn = { id: 'busy' };
      const picked = await pool.acquireSlot();
      assert.equal(picked.slot.accountId, 'alpha');

      // 2. Round-robin skips 0-quota accounts
      pool.getSlot('beta').engine.activeTurn = null;
      pool.getSlot('beta').catalogCache.quota.fiveHour.remaining = 0;
      const rrPool = new AccountPool(config, {
        strategy: 'round-robin',
        maxActiveBrowsers: 2,
        engineFactory: () => ({ started: false, activeTurn: null, async close() {} }),
      });
      rrPool.getSlot('beta').catalogCache.quota.fiveHour.remaining = 0;
      assert.equal((await rrPool.acquireSlot()).slot.accountId, 'alpha');
      assert.equal((await rrPool.acquireSlot()).slot.accountId, 'alpha');
      await rrPool.closeAll();

      // 3. Single-browser warm stickiness: keeps warm idle alpha instead of thrashing browsers
      const stickyPool = new AccountPool(config, {
        strategy: 'quota-aware',
        maxActiveBrowsers: 1,
        engineFactory: () => ({ started: false, activeTurn: null, async close() {} }),
      });
      stickyPool.getSlot('alpha').engine.started = true;
      assert.equal((await stickyPool.acquireSlot()).slot.accountId, 'alpha');
      await stickyPool.closeAll();

      // 4. Manual always keeps pool[0] unless explicitly overridden
      const manualPool = new AccountPool(config, {
        strategy: 'manual',
        maxActiveBrowsers: 2,
        engineFactory: () => ({ started: false, activeTurn: null, async close() {} }),
      });
      assert.equal((await manualPool.acquireSlot()).slot.accountId, 'alpha');
      assert.equal((await manualPool.acquireSlot({ requestedAccount: 'beta' })).slot.accountId, 'beta');
      await manualPool.closeAll();
    } finally {
      await pool.closeAll();
    }

    // Hardware sizing assertions
    const highEnd = evaluateHardwareSizing({ totalMemBytes: 64 * 1024 ** 3, maxActiveBrowsers: 3, pooledCount: 2 });
    assert.equal(highEnd.recommendedMax, 8);
    assert.equal(highEnd.level, 'ok');
    assert.equal(highEnd.warning, null);

    const lowEnd = evaluateHardwareSizing({ totalMemBytes: 1 * 1024 ** 3, maxActiveBrowsers: 1, pooledCount: 1 });
    assert.equal(lowEnd.recommendedMax, 1);
    assert.equal(lowEnd.level, 'critical');
    assert.match(lowEnd.warning, /Low-end machine detected/i);

    const over = evaluateHardwareSizing({ totalMemBytes: 4 * 1024 ** 3, maxActiveBrowsers: 4, pooledCount: 4 });
    assert.equal(over.level, 'overallocated');
    assert.match(over.warning, /exceeds safe headroom/i);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
