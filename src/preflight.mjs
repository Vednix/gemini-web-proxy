#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { findChromeExecutable } from './lib/browser-signin.mjs';
import { loadConfig, parseCliOverrides, readJsonSafe } from './lib/config.mjs';
import { fetchAccountStatus, httpsRequest } from './lib/http.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { parseAccountModels } from './lib/models.mjs';

loadEnvFiles();

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const config = loadConfig(process.env, parseCliOverrides(argv));
  const nodeMajor = Number(process.versions.node.split('.')[0]);

  if (args.has('--reach')) {
    let reachable = false;
    let status = 0;
    let error = null;
    try {
      let res;
      try {
        res = await httpsRequest('https://gemini.google.com/app', {
          method: 'GET',
          maxRedirects: 0,
          timeoutMs: 8000,
        });
      } catch {
        // Fallback to IPv4 for hosts with broken IPv6 routing.
        res = await httpsRequest('https://gemini.google.com/app', {
          method: 'GET',
          maxRedirects: 0,
          timeoutMs: 8000,
          family: 4,
        });
      }
      status = res.statusCode || 0;
      reachable = status > 0 && status < 500;
    } catch (err) {
      error = err.message;
    }
    const ok = nodeMajor >= 22 && reachable;
    console.log(JSON.stringify({ ok, nodeOk: nodeMajor >= 22, reachable, status, error }, null, 2));
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const chromeExe = findChromeExecutable(config.chromePath, config.configDir);
  const session = readJsonSafe(config.sessionFile);
  const hasProfile = existsSync(config.profileDir);

  const checks = {
    nodeOk: nodeMajor >= 22,
    nodeVersion: process.versions.node,
    chromeOk: Boolean(chromeExe),
    chromeExe: chromeExe || null,
    profileOk: hasProfile,
    sessionOk: Boolean(session?.cookies?.length),
    accountReachable: false,
    tier: null,
    unlockedCount: 0,
    quota: null,
  };

  if (checks.sessionOk) {
    try {
      const account = await fetchAccountStatus(session, 'en', 15000);
      const catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
      checks.accountReachable = true;
      checks.tier = catalog.tier;
      checks.unlockedCount = catalog.models.filter((m) => m.unlocked !== false).length;
      checks.quota = catalog.quota || null;
    } catch (err) {
      checks.accountError = err.message;
    }
  }

  const passed = checks.nodeOk && checks.chromeOk && checks.profileOk && checks.sessionOk && checks.accountReachable;
  console.log(JSON.stringify({ ok: passed, checks }, null, 2));
  if (!passed) process.exit(1);
}

main().catch((err) => {
  console.error(`Preflight failed: ${err.message}`);
  process.exit(1);
});
