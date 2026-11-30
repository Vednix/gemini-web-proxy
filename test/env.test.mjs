import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultAuthJsonPath, defaultConfigDir, defaultOpenCodeConfigPath } from '../src/lib/env.mjs';
import { loadEnvFiles, parseEnvFile } from '../src/lib/load-env.mjs';
import { loadConfig } from '../src/lib/config.mjs';

test('defaultConfigDir resolves per OS and respects override', () => {
  assert.equal(
    defaultConfigDir({ APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' }, 'win32', 'C:\\Users\\Alice'),
    path.join('C:\\Users\\Alice\\AppData\\Roaming', 'gemini-web-proxy'),
  );
  assert.equal(
    defaultConfigDir({ XDG_CONFIG_HOME: '/home/alice/.xdg' }, 'linux', '/home/alice'),
    path.join('/home/alice/.xdg', 'gemini-web-proxy'),
  );
  assert.equal(
    defaultConfigDir({ GEMINI_WEB_CONFIG_DIR: '/custom/dir' }, 'linux', '/home/alice'),
    path.resolve('/custom/dir'),
  );
});

test('OpenCode and auth default paths respect XDG env', () => {
  assert.equal(
    defaultOpenCodeConfigPath({ XDG_CONFIG_HOME: '/tmp/cfg' }, '/home/alice'),
    path.join('/tmp/cfg', 'opencode', 'opencode.json'),
  );
  assert.equal(
    defaultAuthJsonPath({ XDG_DATA_HOME: '/tmp/data' }, '/home/alice'),
    path.join('/tmp/data', 'opencode', 'auth.json'),
  );
});

test('parseEnvFile strips quotes and comments safely', () => {
  const parsed = parseEnvFile(`
    # comment
    GEMINI_WEB_PORT=4000
    export GEMINI_WEB_HOST="0.0.0.0"
    GEMINI_WEB_API_KEY='secret-val'
  `);
  assert.equal(parsed.GEMINI_WEB_PORT, '4000');
  assert.equal(parsed.GEMINI_WEB_HOST, '0.0.0.0');
  assert.equal(parsed.GEMINI_WEB_API_KEY, 'secret-val');
});

test('loadConfig uses port 4458 and gemini-web defaults', () => {
  const cfg = loadConfig({ GEMINI_WEB_CONFIG_DIR: '/tmp/gwp-test' });
  assert.equal(cfg.port, 4458);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.providerID, 'gemini-web');
  assert.equal(cfg.temporaryChat, true);
});

test('loadEnvFiles populates missing env keys without overwriting explicit overrides', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-loadenv-'));
  try {
    writeFileSync(path.join(tmpDir, 'env'), 'GEMINI_WEB_PORT=4555\nGEMINI_WEB_HOST=0.0.0.0\n', 'utf8');
    const targetEnv = { GEMINI_WEB_CONFIG_DIR: tmpDir, GEMINI_WEB_HOST: '127.0.0.1' };
    loadEnvFiles(targetEnv);
    assert.equal(targetEnv.GEMINI_WEB_PORT, '4555');
    assert.equal(targetEnv.GEMINI_WEB_HOST, '127.0.0.1');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
