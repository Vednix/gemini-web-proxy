import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { signInWithFreshProfile } from '../src/lib/fresh-profile.mjs';

test('signInWithFreshProfile replaces the profile on success and restores it on failure', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-fresh-'));
  const profileDir = path.join(dir, 'browser-profile');
  try {
    mkdirSync(profileDir);
    writeFileSync(path.join(profileDir, 'marker'), 'old');

    await assert.rejects(
      signInWithFreshProfile({ profileDir }, async (cfg) => {
        assert.equal(existsSync(cfg.profileDir), false, 'sign-in starts without the old profile');
        mkdirSync(cfg.profileDir);
        writeFileSync(path.join(cfg.profileDir, 'marker'), 'half');
        throw new Error('window closed');
      }),
      /window closed/,
    );
    assert.equal(readFileSync(path.join(profileDir, 'marker'), 'utf8'), 'old');

    const res = await signInWithFreshProfile({ profileDir }, async (cfg) => {
      mkdirSync(cfg.profileDir);
      writeFileSync(path.join(cfg.profileDir, 'marker'), 'new');
      return { ok: true };
    });
    assert.deepEqual(res, { ok: true });
    assert.equal(readFileSync(path.join(profileDir, 'marker'), 'utf8'), 'new');
    assert.deepEqual(readdirSync(dir), ['browser-profile'], 'old profile removed after success');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a profile still held open gets an actionable error instead of a raw EPERM', { skip: process.platform !== 'win32' }, async () => {
  const { openSync, closeSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-fresh-busy-'));
  const profileDir = path.join(dir, 'browser-profile');
  mkdirSync(profileDir);
  const fd = openSync(path.join(profileDir, 'lockfile'), 'w');
  try {
    let called = false;
    await assert.rejects(
      signInWithFreshProfile({ profileDir, accountId: 'work' }, async () => {
        called = true;
      }),
      /profile of "work" is still open .*Stop the proxy/,
    );
    assert.equal(called, false, 'sign-in never starts on a locked profile');
    assert.ok(existsSync(profileDir), 'profile left in place');
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});
