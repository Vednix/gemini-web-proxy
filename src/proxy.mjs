#!/usr/bin/env node
import { AccountPool } from './lib/account-pool.mjs';
import { loadConfig, parseCliOverrides } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { createLogger, setLogLevel } from './lib/log.mjs';
import { createProxyServer } from './lib/server.mjs';

loadEnvFiles();

async function main() {
  const cliOverrides = parseCliOverrides(process.argv.slice(2));
  const config = loadConfig(process.env, cliOverrides);
  setLogLevel(config.logLevel);
  const logger = createLogger('proxy', config.debug);
  if (config.logLevel === 'full' || config.debug) {
    logger.warn('Full/debug logging is enabled; logs include message content in plain text.');
  }

  const pool = new AccountPool(config, {
    logger: createLogger('account-pool', config.debug),
  });
  await pool.warmupAll();

  const server = createProxyServer({
    config,
    accountPool: pool,
    logger,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const summary = await pool.listAccountsSummary();
  const names = summary.map((a) => `${a.accountId}(${a.tier || 'unverified'})`).join(', ');
  logger.info(
    `gemini-web-proxy listening on http://${config.host}:${config.port} [accounts: ${names}] [logLevel=${config.logLevel}]`,
  );

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down on ${signal}...`);
    server.close();
    await pool.closeAll().catch(() => {});
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`Failed to start gemini-web-proxy: ${err.message}`);
  process.exit(1);
});
