#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseCliOverrides, readJsonSafe } from './lib/config.mjs';
import { ensurePrivateDir, writeSecretJson } from './lib/env.mjs';
import { fetchAccountStatus } from './lib/http.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { configDrift, describeDrift, filterModels, parseSelectionList } from './lib/model-filter.mjs';
import { openCodeModel, parseAccountModels } from './lib/models.mjs';

loadEnvFiles();

export function buildOpenCodeConfigPatch({
  existingConfig = {},
  catalog,
  config,
  selectedIds = [],
  includeMcp = true,
  mcpScriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp-media.mjs'),
}) {
  const modelsToExpose = filterModels(catalog?.models || [], selectedIds);
  const modelsMap = {};
  for (const m of modelsToExpose) {
    modelsMap[m.id] = openCodeModel(m);
  }

  const next = structuredClone(existingConfig && typeof existingConfig === 'object' ? existingConfig : {});
  if (!next.$schema) {
    next.$schema = 'https://opencode.ai/config.json';
  }
  if (!next.provider || typeof next.provider !== 'object') {
    next.provider = {};
  }

  const prevProvider = next.provider[config.providerID] || {};
  next.provider[config.providerID] = {
    ...prevProvider,
    npm: '@ai-sdk/openai-compatible',
    name: config.providerName,
    options: {
      ...(prevProvider.options || {}),
      baseURL: prevProvider.options?.baseURL || `http://${config.host}:${config.port}/v1`,
      apiKey: config.apiKey || prevProvider.options?.apiKey || 'gemini-web-local',
    },
    models: modelsMap,
  };

  if (includeMcp) {
    if (!next.mcp || typeof next.mcp !== 'object') {
      next.mcp = {};
    }
    next.mcp['gemini-web-media'] = {
      type: 'local',
      command: [process.execPath, mcpScriptPath],
      enabled: true,
    };
  }

  return { nextConfig: next, exposedModels: modelsToExpose };
}

export function applyOpenCodeSync({
  config,
  catalog,
  selectedIds = [],
  includeMcp = true,
  dryRun = false,
}) {
  const existingConfig = readJsonSafe(config.openCodeConfigPath, {}) || {};
  const { nextConfig, exposedModels } = buildOpenCodeConfigPatch({
    existingConfig,
    catalog,
    config,
    selectedIds,
    includeMcp,
  });

  if (!dryRun) {
    mkdirSync(path.dirname(config.openCodeConfigPath), { recursive: true });
    if (existsSync(config.openCodeConfigPath)) {
      copyFileSync(config.openCodeConfigPath, `${config.openCodeConfigPath}.bak`);
    }
    writeFileSync(config.openCodeConfigPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');

    const existingAuth = readJsonSafe(config.authJsonPath, {}) || {};
    existingAuth[config.providerID] = {
      type: 'api',
      key: config.apiKey || existingConfig?.provider?.[config.providerID]?.options?.apiKey || 'gemini-web-local',
    };
    ensurePrivateDir(path.dirname(config.authJsonPath));
    writeSecretJson(config.authJsonPath, existingAuth);
  }

  return {
    openCodeConfigPath: config.openCodeConfigPath,
    authJsonPath: config.authJsonPath,
    exposedModels: exposedModels.map((m) => m.id),
    nextConfig,
  };
}

async function resolveCatalog(config, refresh) {
  let catalog = readJsonSafe(config.modelsCacheFile);
  if (refresh || !catalog?.models?.length) {
    const session = readJsonSafe(config.sessionFile);
    if (session?.cookies?.length) {
      const account = await fetchAccountStatus(session, 'en');
      catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
      writeSecretJson(config.modelsCacheFile, catalog);
    }
  }
  if (!catalog?.models?.length) {
    throw new Error('No model catalog available. Run `gemini-web-login` first.');
  }
  return catalog;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-sync [--refresh] [--all] [--no-mcp] [--dry-run] [--check]

Synchronizes unlocked Gemini Web models and MCP media tools into OpenCode config.`);
    return;
  }

  const config = loadConfig(process.env, parseCliOverrides(process.argv.slice(2)));
  const catalog = await resolveCatalog(config, args.has('--refresh'));
  const selectedIds = args.has('--all')
    ? []
    : parseSelectionList(readJsonSafe(path.join(config.configDir, 'selected-models.json')));

  if (args.has('--check')) {
    const current = readJsonSafe(config.openCodeConfigPath, {}) || {};
    const drift = configDrift(
      { ...catalog, models: filterModels(catalog.models, selectedIds) },
      current,
      config.providerID,
    );
    console.log(JSON.stringify({ ok: !drift.changed, summary: describeDrift(drift), ...drift }, null, 2));
    if (drift.changed) process.exit(2);
    return;
  }

  const result = applyOpenCodeSync({
    config,
    catalog,
    selectedIds,
    includeMcp: !args.has('--no-mcp'),
    dryRun: args.has('--dry-run'),
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: args.has('--dry-run'),
        tier: catalog.tier,
        openCodeConfigPath: result.openCodeConfigPath,
        models: result.exposedModels,
        mcpConfigured: !args.has('--no-mcp'),
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`Sync failed: ${err.message}`);
    process.exit(1);
  });
}
