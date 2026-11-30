import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/lib/config.mjs';
import { configDrift } from '../src/lib/model-filter.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { applyOpenCodeSync, buildOpenCodeConfigPatch, removeOpenCodeSync } from '../src/sync.mjs';

function makeCatalog() {
  const ot = new Array(25).fill(null);
  ot[15] = [
    ['8c46e95b1a07cecc', 'Auto', 'Adapts to your needs', []],
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []],
    ['e6fa609c3fa255c0', 'Neon', '4 Neon', []],
  ];
  ot[19] = [[14, 'Image'], [11, 'Video']];
  ot[24] = [
    'neon_pro_policy',
    [
      [['', 6, false, null, 'Auto', 'Auto', null], null, 1],
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
      [['', 3, false, null, 'Neon', '4 Neon', null], [[1, 'Low'], [4, 'Medium'], [2, 'High']], 2],
    ],
  ];
  return parseAccountModels(ot, ['pro']);
}

test('buildOpenCodeConfigPatch preserves unrelated providers and configures gemini-web + MCP', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-sync-'));
  try {
    const ocPath = path.join(tmpDir, 'opencode.json');
    const authPath = path.join(tmpDir, 'auth.json');
    const existingOc = {
      theme: 'dark',
      provider: {
        anthropic: { npm: '@ai-sdk/anthropic' },
        'gemini-web': { options: { baseURL: 'http://127.0.0.1:4999/v1', apiKey: 'keep-me' } },
      },
      mcp: {
        other: { type: 'local', command: ['echo'] },
      },
    };
    writeFileSync(ocPath, JSON.stringify(existingOc, null, 2), 'utf8');

    const config = loadConfig({
      GEMINI_WEB_CONFIG_DIR: tmpDir,
      OPENCODE_CONFIG: ocPath,
    });
    config.authJsonPath = authPath;

    const catalog = makeCatalog();
    const dryPatch = buildOpenCodeConfigPatch({ existingConfig: existingOc, catalog, config });
    assert.equal(dryPatch.nextConfig.theme, 'dark');
    assert.ok(dryPatch.nextConfig.provider.anthropic);
    assert.equal(dryPatch.nextConfig.provider['gemini-web'].options.baseURL, 'http://127.0.0.1:4999/v1');
    assert.equal(dryPatch.nextConfig.provider['gemini-web'].options.apiKey, 'keep-me');
    assert.ok(dryPatch.nextConfig.mcp.other);
    assert.equal(dryPatch.nextConfig.mcp['gemini-web-media'].enabled, true);

    const applied = applyOpenCodeSync({ config, catalog, includeMcp: true, dryRun: false });
    assert.equal(applied.exposedModels.length, 3);
    assert.equal(existsSync(`${ocPath}.bak`), true);
    assert.equal(existsSync(authPath), true);

    const writtenOc = JSON.parse(readFileSync(ocPath, 'utf8'));
    assert.deepEqual(Object.keys(writtenOc.provider['gemini-web'].models['gemini-4-neon'].variants), ['low', 'medium', 'high']);
    assert.equal(writtenOc.provider['gemini-web'].models['gemini-4-neon'].limit.context, 500000);
    const drift = configDrift(catalog, writtenOc, 'gemini-web');
    assert.equal(drift.changed, false);

    const writtenAuth = JSON.parse(readFileSync(authPath, 'utf8'));
    assert.equal(writtenAuth['gemini-web'].type, 'api');
    assert.equal(writtenAuth['gemini-web'].key, 'keep-me');

    const customApply = applyOpenCodeSync({
      config,
      catalog,
      baseUrl: 'http://192.0.2.99:4458/v1',
      apiKey: 'gw-testkey',
      setDefault: true,
    });
    assert.match(customApply.nextConfig.model, /^gemini-web\//);
    assert.equal(customApply.nextConfig.mcp['gemini-web-media'].environment.GEMINI_WEB_MCP_BASE_URL, 'http://192.0.2.99:4458/v1');
    assert.equal(customApply.nextConfig.mcp['gemini-web-media'].environment.GEMINI_WEB_MCP_API_KEY, 'gw-testkey');

    removeOpenCodeSync(config);
    const afterRemove = JSON.parse(readFileSync(ocPath, 'utf8'));
    assert.equal(afterRemove.provider['gemini-web'], undefined);
    assert.equal(afterRemove.mcp?.['gemini-web-media'], undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
