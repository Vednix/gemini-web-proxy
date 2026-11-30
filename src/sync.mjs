#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseCliOverrides, readJsonSafe } from './lib/config.mjs';
import { ensurePrivateDir, writeSecretJson } from './lib/env.mjs';
import { fetchAccountStatus } from './lib/http.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { configDrift, describeDrift, filterModels, resolveVisibleModels } from './lib/model-filter.mjs';
import { normalizeCatalogModels, openCodeModel, parseAccountModels } from './lib/models.mjs';

loadEnvFiles();

export function buildOpenCodeConfigPatch({
  existingConfig = {},
  catalog,
  config,
  selectedIds = [],
  includeMcp = true,
  baseUrl = '',
  apiKey = '',
  setDefault = false,
  mcpScriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp-media.mjs'),
}) {
  const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
  const modelsToExpose =
    selectedIds.length > 0 ? filterModels(unlocked, selectedIds) : resolveVisibleModels(unlocked, config);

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

  const connectHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const prevProvider = next.provider[config.providerID] || {};
  const resolvedBaseUrl = baseUrl || prevProvider.options?.baseURL || `http://${connectHost}:${config.port}/v1`;
  const resolvedApiKey = apiKey || config.apiKey || prevProvider.options?.apiKey || 'gemini-web-local';

  next.provider[config.providerID] = {
    ...prevProvider,
    npm: '@ai-sdk/openai-compatible',
    name: config.providerName,
    options: {
      ...(prevProvider.options || {}),
      baseURL: resolvedBaseUrl,
      apiKey: resolvedApiKey,
    },
    models: modelsMap,
  };

  if (setDefault && modelsToExpose.length > 0) {
    const preferred =
      modelsToExpose.find((m) => m.id === 'gemini-4-neon') ||
      modelsToExpose.find((m) => m.id === 'gemini-4-hydrogen') ||
      modelsToExpose[0];
    const small =
      modelsToExpose.find((m) => m.id === 'gemini-4-hydrogen') ||
      modelsToExpose.find((m) => m.id === 'gemini-4-auto') ||
      modelsToExpose[0];
    next.model = `${config.providerID}/${preferred.id}`;
    next.small_model = `${config.providerID}/${small.id}`;
  }

  const wantMcp =
    includeMcp && !/^(0|off|false|no)$/i.test(String(process.env.GEMINI_WEB_MCP || ''));
  if (wantMcp) {
    if (!next.mcp || typeof next.mcp !== 'object') {
      next.mcp = {};
    }
    const envBlock = {
      GEMINI_WEB_MCP_BASE_URL: resolvedBaseUrl,
    };
    if (resolvedApiKey && resolvedApiKey !== 'gemini-web-local') {
      envBlock.GEMINI_WEB_MCP_API_KEY = resolvedApiKey;
    }
    next.mcp['gemini-web-media'] = {
      type: 'local',
      command: [process.execPath, mcpScriptPath],
      environment: envBlock,
      enabled: next.mcp['gemini-web-media']?.enabled ?? true,
    };
  }

  return { nextConfig: next, exposedModels: modelsToExpose };
}

export function applyOpenCodeSync({
  config,
  catalog,
  selectedIds = [],
  includeMcp = true,
  baseUrl = '',
  apiKey = '',
  setDefault = false,
  mcpScriptPath,
  dryRun = false,
}) {
  const existingConfig = readJsonSafe(config.openCodeConfigPath, {}) || {};
  const { nextConfig, exposedModels } = buildOpenCodeConfigPatch({
    existingConfig,
    catalog,
    config,
    selectedIds,
    includeMcp,
    baseUrl,
    apiKey,
    setDefault,
    mcpScriptPath,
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
      key: apiKey || config.apiKey || existingConfig?.provider?.[config.providerID]?.options?.apiKey || 'gemini-web-local',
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

export function removeOpenCodeSync(config) {
  if (!existsSync(config.openCodeConfigPath)) {
    return { removed: false, openCodeConfigPath: config.openCodeConfigPath };
  }
  const current = readJsonSafe(config.openCodeConfigPath, {}) || {};
  if (current.provider) delete current.provider[config.providerID];
  if (current.mcp) {
    delete current.mcp['gemini-web-media'];
    if (Object.keys(current.mcp).length === 0) delete current.mcp;
  }
  if (String(current.model || '').startsWith(`${config.providerID}/`)) delete current.model;
  if (String(current.small_model || '').startsWith(`${config.providerID}/`)) delete current.small_model;

  copyFileSync(config.openCodeConfigPath, `${config.openCodeConfigPath}.bak`);
  writeFileSync(config.openCodeConfigPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  return { removed: true, openCodeConfigPath: config.openCodeConfigPath };
}

async function resolveCatalog(config, refresh) {
  let catalog = normalizeCatalogModels(readJsonSafe(config.modelsCacheFile));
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

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  if (args.has('--help') || args.has('-h')) {
    console.log(
      `Usage: gemini-web-sync [--config <path>] [--base-url <url>] [--api-key <key>] [--mcp-script <path>] [--refresh] [--all] [--default] [--no-mcp] [--dry-run] [--check] [--remove]`,
    );
    return;
  }

  const overrides = parseCliOverrides(argv);
  const config = loadConfig(process.env, overrides);
  const targetConfigPath = readFlag(argv, '--config');
  if (targetConfigPath) config.openCodeConfigPath = path.resolve(targetConfigPath);

  if (args.has('--remove')) {
    const out = removeOpenCodeSync(config);
    console.log(JSON.stringify({ ok: true, ...out }, null, 2));
    return;
  }

  const catalog = await resolveCatalog(config, args.has('--refresh'));
  const envAll = args.has('--all');
  const exposed = envAll
    ? filterModels(catalog.models, [])
    : resolveVisibleModels(catalog.models, config);

  if (args.has('--check')) {
    const current = readJsonSafe(config.openCodeConfigPath, {}) || {};
    const drift = configDrift({ ...catalog, models: exposed }, current, config.providerID);
    console.log(JSON.stringify({ ok: !drift.changed, summary: describeDrift(drift), ...drift }, null, 2));
    if (drift.changed) process.exitCode = 2;
    return;
  }

  const result = applyOpenCodeSync({
    config,
    catalog,
    selectedIds: exposed.map((m) => m.id),
    includeMcp: !args.has('--no-mcp'),
    baseUrl: readFlag(argv, '--base-url'),
    apiKey: readFlag(argv, '--api-key'),
    setDefault: args.has('--default'),
    mcpScriptPath: readFlag(argv, '--mcp-script') || undefined,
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
    process.exitCode = 1;
  });
}
