import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, recommendTabsPerAccount } from '../src/lib/config.mjs';

const GB = 1073741824;

test('unset browser and tab limits follow the machine RAM', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-ram-'));
  try {
    const env = { GEMINI_WEB_CONFIG_DIR: dir };
    const small = loadConfig(env, { totalMemBytes: 2.2 * GB });
    assert.equal(small.maxActiveBrowsers, 1, '2 GB VM: one warm browser');
    assert.equal(small.tabsPerAccount, 1, '2 GB VM: one tab per account');

    const mid = loadConfig(env, { totalMemBytes: 4.5 * GB });
    assert.equal(mid.maxActiveBrowsers, 1);
    assert.equal(mid.tabsPerAccount, 2);

    const big = loadConfig(env, { totalMemBytes: 32 * GB });
    assert.equal(big.maxActiveBrowsers, 2, 'default stays 2 on large machines');
    assert.equal(big.tabsPerAccount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit settings always win over the RAM-based defaults', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-ram-'));
  try {
    const cfg = loadConfig(
      { GEMINI_WEB_CONFIG_DIR: dir, GEMINI_WEB_MAX_ACTIVE_BROWSERS: '3', GEMINI_WEB_TABS_PER_ACCOUNT: '4' },
      { totalMemBytes: 2 * GB },
    );
    assert.equal(cfg.maxActiveBrowsers, 3);
    assert.equal(cfg.tabsPerAccount, 4);
    assert.equal(recommendTabsPerAccount(3.9 * GB), 1);
    assert.equal(recommendTabsPerAccount(16 * GB), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
