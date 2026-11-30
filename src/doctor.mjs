#!/usr/bin/env node
/**
 * gemini-web doctor - checks runtime prerequisites, Chrome, cookies, live
 * Gemini Web session, quotas, network API key safety, RAM sizing, and
 * OpenCode drift. Prints human-readable [ok]/[x]/[i] lines by default,
 * JSON with `--json`, and privacy-redacted reports with `--report` / `--report-only`.
 */
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChromeExecutable } from './lib/browser-signin.mjs';
import {
  discoverSignedInAccountIds,
  evaluateHardwareSizing,
  loadConfig,
  parseCliOverrides,
  readJsonSafe,
} from './lib/config.mjs';
import { writeSecretFile, writeSecretJson } from './lib/env.mjs';
import { fetchAccountStatus, fetchGoogleAccountIdentity } from './lib/http.mjs';
import { configDrift, describeDrift, resolveVisibleModels } from './lib/model-filter.mjs';
import { normalizeCatalogModels, parseAccountModels } from './lib/models.mjs';
import { findInstalledPortableChrome } from './lib/portable-chrome.mjs';
import { buildReport } from './lib/report.mjs';
import { createTui } from './lib/tui.mjs';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function isLoopbackHost(h) {
  return !h || h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.');
}

async function checkLocalProxy(config) {
  const connectHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  try {
    const res = await fetch(`http://${connectHost}:${config.port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return { running: false, status: res.status };
    const json = await res.json();
    return { running: true, ...json };
  } catch (err) {
    return { running: false, error: err.message };
  }
}

function writeDiagnosticReport({ config, chromeExe, checks, notes }) {
  const readSafe = (p) => {
    try { return readFileSync(p, 'utf8'); } catch { return ''; }
  };
  const [commit, branch] = readSafe(path.join(rootDir, '.version')).trim().split(/\s+/);
  const pkg = readJsonSafe(path.join(rootDir, 'package.json'), {}) || {};
  const logFile = process.env.GEMINI_WEB_LOG_FILE || path.join(config.configDir, 'proxy.log');
  const logLines = readSafe(logFile)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-40);
  const user = (() => {
    try { return os.userInfo().username; } catch { return ''; }
  })();

  const markdown = buildReport(
    {
      version: pkg.version || '?',
      commit: /^[0-9a-f]{40}$/i.test(commit || '') ? commit : '',
      branch: branch || '',
      os: `${os.type()} ${os.release()} (${process.platform} ${process.arch})`,
      node: process.versions.node,
      chrome: chromeExe || '',
      host: config.host,
      env: process.env,
      checks,
      notes,
      log: logLines,
    },
    { home: os.homedir(), user },
  );

  const reportPath = path.join(config.configDir, 'issue-report.md');
  writeSecretFile(reportPath, `${markdown}\n`);
  return { reportPath, markdown };
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: gemini-web-doctor [--json] [--offline] [--fix] [--report] [--report-only]');
    return;
  }

  const config = loadConfig(process.env, parseCliOverrides(argv));
  const portableChrome = findInstalledPortableChrome(config.configDir);
  const chromeExe = findChromeExecutable(config.chromePath, config.configDir);
  const session = readJsonSafe(config.sessionFile);
  const cachedCatalog = normalizeCatalogModels(readJsonSafe(config.modelsCacheFile));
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
      if (account.email || session.expired) {
        if (account.email) session.email = account.email;
        if (account.accountName) session.accountName = account.accountName;
        delete session.expired;
        try { writeSecretJson(config.sessionFile, session); } catch {}
      }
      if (session.email) {
        activeCatalog.email = session.email;
        try { writeSecretJson(config.modelsCacheFile, activeCatalog); } catch {}
      }
    } catch (err) {
      const id = await fetchGoogleAccountIdentity(session, 6000);
      if (id.email) session.email = id.email;
      if (id.name) session.accountName = id.name;
      session.expired = true;
      try { writeSecretJson(config.sessionFile, session); } catch {}
      liveStatus = 'error';
      liveError = err.message;
    }
  } else if (!session?.cookies?.length) {
    liveStatus = 'missing-session';
  }

  const exposedCatalog = activeCatalog
    ? { ...activeCatalog, models: resolveVisibleModels(activeCatalog.models || [], config) }
    : null;
  const drift = exposedCatalog ? configDrift(exposedCatalog, openCodeConfig || {}, config.providerID) : null;
  const proxyHealth = await checkLocalProxy(config);

  if (args.has('--json')) {
    console.log(
      JSON.stringify(
        {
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
            email: session?.email || activeCatalog?.email || null,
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
        },
        null,
        2,
      ),
    );
    return;
  }

  const ui = createTui();
  const reportOnly = args.has('--report-only');
  const checks = [];
  const notes = [];
  const say = (line = '') => {
    if (!reportOnly) console.log(line);
  };
  const check = (ok, label, detail = '', fix = '') => {
    checks.push({ ok, label, detail, fix });
    say(`  ${ok ? ui.green('[ok]') : ui.red('[x] ')} ${label}${detail ? ui.dim(` - ${detail}`) : ''}`);
  };
  const info = (text) => {
    notes.push(text);
    say(`  ${ui.dim(`[i]  ${text}`)}`);
  };

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  check(nodeMajor >= 22, `node version ${process.versions.node}`, nodeMajor >= 22 ? '' : 'Node 22+ is required', 'Install Node.js 22+ LTS');
  check(Boolean(chromeExe), 'Chrome / Chromium executable', chromeExe || 'not found', 'Run `node src/browser.mjs --install`');

  const hasCookies = Boolean(session?.cookies?.length);
  check(hasCookies, 'Google Gemini cookies saved', hasCookies ? `${session.cookies.length} cookies` : config.sessionFile, 'Sign in: open the gemini-web-proxy menu and pick 3 (or run `node src/login.mjs`)');

  if (!args.has('--offline') && hasCookies) {
    const five = activeCatalog?.quota?.fiveHour;
    const emailPrefix = session?.email || activeCatalog?.email ? `${session?.email || activeCatalog?.email} | ` : '';
    const quotaDetail = five ? `${liveTier} | 5h quota ${five.remaining}/${five.total} (${five.remainingPercent}%)` : liveTier || '';
    check(liveStatus === 'verified-live', 'Google Gemini Web session is live', `${emailPrefix}${liveStatus === 'verified-live' ? quotaDetail : liveError}`, 'Sign in: open the gemini-web-proxy menu and pick 3 (or run `node src/login.mjs`)');
  }

  check(
    proxyHealth.running,
    `proxy listening on ${config.host}:${config.port}`,
    proxyHealth.running
      ? `accounts=${(proxyHealth.accountIds || [proxyHealth.accountId]).join(',')}, activeBrowsers=${proxyHealth.activeBrowsers}`
      : proxyHealth.error,
    'Start the proxy from the menu or run `node src/proxy.mjs`',
  );

  // Repeated stalls on one account (measured 2026-11-30) mean an aged profile; only a
  // clean-profile re-sign-in fixed it (resetting site data did not).
  for (const acct of proxyHealth.running ? proxyHealth.accounts || [] : []) {
    check(
      !acct.degraded,
      `account "${acct.accountId}" replies normally`,
      acct.degraded ? `${acct.recentStalls} stalled replies in the last 30 min` : `${acct.recentStalls || 0} stalls in the last 30 min`,
      'Sign in again with a clean profile: menu 3, answer "y" to "Start from a clean browser profile?"',
    );
  }

  check(
    Boolean(config.apiKey) || isLoopbackHost(config.host),
    'API key for non-loopback network access',
    config.apiKey ? 'set' : isLoopbackHost(config.host) ? 'not needed on localhost' : `listening on ${config.host} without API key`,
    'Set an API key in "Change who can use it"',
  );

  const sizing = evaluateHardwareSizing({
    totalMemBytes: os.totalmem(),
    maxActiveBrowsers: config.maxActiveBrowsers,
    pooledCount:
      config.accountsList?.length ||
      (config.accountExplicit ? 1 : discoverSignedInAccountIds(config.configDir).length),
  });
  if (sizing.warning) {
    say(`  ${ui.yellow('[!]')}  ${ui.yellow(sizing.warning)}`);
    notes.push(sizing.warning);
  }
  info(
    `Hardware: ${sizing.ramGb} GB RAM, ${os.cpus().length} vCPU, maxActiveBrowsers=${config.maxActiveBrowsers} (rec <= ${sizing.recommendedMax}, est ~${sizing.estimatedActiveGb} GB active)`,
  );

  if (openCodeConfig?.provider?.[config.providerID]) {
    check(!drift?.changed, 'OpenCode config matches unlocked models', drift?.summary || '', 'Run `node src/sync.mjs` or `doctor --fix`');
  } else {
    info(`OpenCode provider "${config.providerID}" not configured (${config.openCodeConfigPath})`);
  }

  const failed = checks.filter((c) => !c.ok);
  say('');
  if (failed.length === 0) {
    say(`  ${ui.green('All checks passed.')}`);
  } else {
    say(`  ${ui.yellow(`${failed.length === 1 ? '1 check' : `${failed.length} checks`} failed. What to do:`)}`);
    for (const f of failed) {
      if (f.fix) say(`  ${ui.yellow('-')} ${f.label}: ${f.fix}`);
    }
  }

  if (args.has('--report') || reportOnly) {
    const { reportPath, markdown } = writeDiagnosticReport({ config, chromeExe, checks, notes });
    console.log('');
    console.log(`  ${ui.blue('Report for a GitHub issue')} ${ui.dim(`(saved in ${reportPath})`)}`);
    console.log(`  ${ui.dim('https://github.com/Vednix/gemini-web-proxy/issues/new')}`);
    console.log('');
    for (const line of markdown.split('\n')) {
      console.log(`    ${line}`);
    }
  }

  if (failed.length > 0 && args.has('--fix')) {
    say('');
    spawnSync(process.execPath, [fileURLToPath(new URL('./sync.mjs', import.meta.url))], { stdio: 'inherit' });
  }

  process.exitCode = failed.length > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(`Doctor failed: ${err.message}`);
  process.exitCode = 1;
});
