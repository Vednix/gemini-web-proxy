#!/usr/bin/env node
import { BrowserEngine } from './lib/browser-engine.mjs';
import { loadConfig, readJsonSafe } from './lib/config.mjs';
import { writeSecretJson } from './lib/env.mjs';
import { fetchAccountStatus } from './lib/http.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { createLogger } from './lib/log.mjs';
import { MediaStore } from './lib/media-store.mjs';
import { parseAccountModels } from './lib/models.mjs';
import { createProxyServer } from './lib/server.mjs';

loadEnvFiles();

async function main() {
  const config = loadConfig();
  const logger = createLogger('proxy', config.debug);
  const engine = new BrowserEngine(config, createLogger('browser-engine', config.debug));
  const mediaStore = new MediaStore(config.mediaDir);

  let catalogCache = readJsonSafe(config.modelsCacheFile);
  let refreshing = null;

  async function refreshCatalog() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const session = readJsonSafe(config.sessionFile);
      if (!session?.cookies?.length) {
        throw new Error(`No saved Gemini session at ${config.sessionFile}. Run \`gemini-web-login\` first.`);
      }
      const status = await fetchAccountStatus(session, 'en');
      const catalog = parseAccountModels(status.otAQ7b, status.jSf9Qc);
      writeSecretJson(config.modelsCacheFile, catalog);
      catalogCache = catalog;
      return catalog;
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function getCatalog(fetchIfMissing = true) {
    if (catalogCache?.models?.length) return catalogCache;
    if (!fetchIfMissing) return catalogCache;
    return refreshCatalog();
  }

  // Try warming model catalog from saved session non-fatally at startup
  try {
    if (readJsonSafe(config.sessionFile)?.cookies?.length) {
      await refreshCatalog();
    }
  } catch (err) {
    logger.warn('Startup catalog refresh failed (will retry lazily or on request):', err.message);
  }

  const server = createProxyServer({
    config,
    engine,
    getCatalog,
    refreshCatalog,
    mediaStore,
    logger,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const unlockedCount = (catalogCache?.models || []).filter((m) => m.unlocked !== false).length;
  logger.info(
    `gemini-web-proxy listening on http://${config.host}:${config.port} (tier=${catalogCache?.tier || 'unverified'}, models=${unlockedCount})`,
  );

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down on ${signal}...`);
    server.close();
    await engine.close().catch(() => {});
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`Failed to start gemini-web-proxy: ${err.message}`);
  process.exit(1);
});
