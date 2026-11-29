#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { findChromeExecutable } from './lib/browser-signin.mjs';
import { loadConfig, parseCliOverrides, readJsonSafe } from './lib/config.mjs';
import { fetchAccountStatus } from './lib/http.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { configDrift, describeDrift } from './lib/model-filter.mjs';
import { parseAccountModels } from './lib/models.mjs';
import { findInstalledPortableChrome } from './lib/portable-chrome.mjs';

loadEnvFiles();

async function checkLocalProxy(config) {
  try {
    const res = await fetch(`http://${config.host}:${config.port}/health`);
    if (!res.ok) return { running: false, status: res.status };
    const json = await res.json();
    return { running: true, ...json };
  } catch (err) {
    return { running: false, error: err.message };
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const config = loadConfig(process.env, parseCliOverrides(argv));
  const portableChrome = findInstalledPortableChrome(config.configDir);
  const chromeExe = findChromeExecutable(config.chromePath, config.configDir);
  const session = readJsonSafe(config.sessionFile);
  const cachedCatalog = readJsonSafe(config.modelsCacheFile);
  const openCodeConfig = readJsonSafe(config.openCodeConfigPath);

  let liveTier = cachedCatalog?.tier || null;
  let liveStatus = 'cached-only';
  let liveError = null;
  let activeCatalog = cachedCatalog;

  if (!args.has('--offline') && session?.cookies?.length) {
    try {
      const account = await fetchAccountStatus(session, 'en', 15000);
      activeCatalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
      liveTier = activeCatalog.tier;
      liveStatus = 'verified-live';
    } catch (err) {
      liveStatus = 'error';
      liveError = err.message;
    }
  } else if (!session?.cookies?.length) {
    liveStatus = 'missing-session';
  }

  const drift = activeCatalog ? configDrift(activeCatalog, openCodeConfig || {}, config.providerID) : null;
  const proxyHealth = await checkLocalProxy(config);

  const report = {
    node: process.versions.node,
    chromeFound: Boolean(chromeExe),
    chromePath: chromeExe || null,
    portableChromeInstalled: Boolean(portableChrome),
    configDir: config.configDir,
    profileExists: existsSync(config.profileDir),
    session: {
      exists: Boolean(session?.cookies?.length),
      updatedAt: session?.updatedAt || null,
      cookieCount: session?.cookies?.length || 0,
      liveStatus,
      liveError,
    },
    account: {
      tier: liveTier,
      quota: activeCatalog?.quota || null,
      unlockedModels: (activeCatalog?.models || []).filter((m) => m.unlocked !== false).map((m) => m.id),
      tools: activeCatalog?.tools
        ? {
            image: activeCatalog.tools.image?.enabled ?? false,
            video: activeCatalog.tools.video?.enabled ?? false,
            music: activeCatalog.tools.music?.enabled ?? false,
          }
        : null,
    },
    openCode: {
      configPath: config.openCodeConfigPath,
      configExists: Boolean(openCodeConfig),
      providerConfigured: Boolean(openCodeConfig?.provider?.[config.providerID]),
      drift: drift ? { changed: drift.changed, summary: describeDrift(drift) } : null,
    },
    proxy: proxyHealth,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(`Doctor failed: ${err.message}`);
  process.exit(1);
});
