import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccountPool, aggregateQuotas, describePool, sumUsageTotals } from '../src/lib/account-pool.mjs';
import { discoverSignedInAccountIds, loadConfig, resolveAccountPaths } from '../src/lib/config.mjs';
import { writeSecretJson } from '../src/lib/env.mjs';

const pro = (rem5, remWeek, reset5 = '2026-11-30T12:00:00.000Z') => ({
  tierCode: 2,
  fiveHour: { remaining: rem5, total: 2400, resetAt: reset5 },
  weekly: { remaining: remWeek, total: 48384, resetAt: '2026-12-06T00:00:00.000Z' },
});

test('aggregateQuotas sums 5h and weekly windows and keeps the earliest reset', () => {
  const agg = aggregateQuotas([pro(2394, 44799, '2026-11-30T12:14:24.000Z'), pro(2400, 48384, '2026-11-30T08:29:27.000Z'), null]);
  assert.equal(agg.pooled, true);
  assert.equal(agg.accounts, 2);
  assert.equal(agg.fiveHour.total, 4800);
  assert.equal(agg.fiveHour.remaining, 4794);
  assert.equal(agg.fiveHour.resetAt, '2026-11-30T08:29:27.000Z');
  assert.equal(agg.weekly.total, 96768);
  assert.equal(agg.weekly.remaining, 93183);
  assert.equal(agg.fiveHour.remainingPercent, 99.9);
  assert.equal(aggregateQuotas([]), null);
  assert.equal(aggregateQuotas([null, undefined]), null);
});

test('sumUsageTotals adds numeric counters only', () => {
  assert.deepEqual(sumUsageTotals([{ requests: 2, promptTokens: 10, tier: 'x' }, { requests: 3 }, null]), {
    requests: 5,
    promptTokens: 10,
  });
});

test('discoverSignedInAccountIds returns only accounts with a saved session, default first', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-discover-'));
  try {
    assert.deepEqual(discoverSignedInAccountIds(dir), ['default']);
    writeSecretJson(resolveAccountPaths(dir, 'work').sessionFile, { cookies: [{ name: '__Secure-1PSID', value: 'x' }] });
    writeSecretJson(resolveAccountPaths(dir, 'stale').modelsCacheFile, { models: [] });
    assert.deepEqual(discoverSignedInAccountIds(dir), ['work']);
    writeSecretJson(resolveAccountPaths(dir, 'default').sessionFile, { cookies: [{ name: '__Secure-1PSID', value: 'y' }] });
    assert.deepEqual(discoverSignedInAccountIds(dir), ['default', 'work']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AccountPool pools every signed-in account unless GEMINI_WEB_ACCOUNTS or --account pins it', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-autopool-'));
  const fakeEngine = () => ({ started: false, activeTurn: null, close: async () => {} });
  try {
    for (const id of ['default', 'work']) {
      writeSecretJson(resolveAccountPaths(dir, id).sessionFile, { cookies: [{ name: '__Secure-1PSID', value: id }] });
      writeSecretJson(resolveAccountPaths(dir, id).modelsCacheFile, {
        version: 2,
        tier: 'Google AI Pro',
        quota: pro(id === 'default' ? 2000 : 2400, 40000),
        models: [],
      });
    }
    const auto = new AccountPool(loadConfig({ GEMINI_WEB_CONFIG_DIR: dir }), { engineFactory: fakeEngine });
    assert.deepEqual(auto.getAllSlots().map((s) => s.accountId), ['default', 'work']);
    assert.equal(auto.autoDiscovered, true);

    const status = describePool(auto.getAllSlots());
    assert.equal(status.accountsCount, 2);
    assert.equal(status.authenticatedCount, 2);
    assert.equal(status.tier, 'Google AI Pro');
    assert.equal(status.quota.fiveHour.total, 4800);
    assert.equal(status.quota.fiveHour.remaining, 4400);

    const pinned = new AccountPool(loadConfig({ GEMINI_WEB_CONFIG_DIR: dir }, { account: 'work' }), { engineFactory: fakeEngine });
    assert.deepEqual(pinned.getAllSlots().map((s) => s.accountId), ['work']);

    const listed = new AccountPool(loadConfig({ GEMINI_WEB_CONFIG_DIR: dir, GEMINI_WEB_ACCOUNTS: 'default' }), {
      engineFactory: fakeEngine,
    });
    assert.deepEqual(listed.getAllSlots().map((s) => s.accountId), ['default']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
