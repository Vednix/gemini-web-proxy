#!/usr/bin/env node
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import { interactiveSignIn, refreshSessionFromProfile } from './lib/browser-signin.mjs';
import {
  listConfiguredAccountIds,
  loadConfig,
  parseCliOverrides,
  readJsonSafe,
  resolveAccountPaths,
  sanitizeAccountId,
} from './lib/config.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';
import { UsageTracker } from './lib/usage-tracker.mjs';

const ui = createTui();

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}

export function recommendMaxActiveBrowsers(totalMemBytes = os.totalmem()) {
  const gb = totalMemBytes / 1073741824;
  if (gb < 3.5) return 1;
  if (gb < 7.0) return 2;
  return 3;
}

function summarizeAccounts(configDir) {
  const ids = listConfiguredAccountIds(configDir);
  return ids.map((accountId) => {
    const paths = resolveAccountPaths(configDir, accountId);
    const session = readJsonSafe(paths.sessionFile);
    const catalog = readJsonSafe(paths.modelsCacheFile);
    const tracker = new UsageTracker(paths.usageFile, accountId);
    return {
      accountId,
      email: session?.email || catalog?.email || null,
      authenticated: Boolean(session?.cookies?.length),
      sessionUpdatedAt: session?.updatedAt || null,
      tier: catalog?.tier || tracker.state.tier || null,
      unlockedModelsCount: (catalog?.models || []).filter((m) => m.unlocked !== false).length,
      quota: catalog?.quota || tracker.state.latestQuota || null,
      usageTotals: tracker.state.totals,
    };
  });
}

function removeAccountData(configDir, accountId) {
  const paths = resolveAccountPaths(configDir, accountId);
  if (accountId === 'default') {
    for (const f of [paths.sessionFile, paths.modelsCacheFile, paths.profileDir, paths.usageFile]) {
      if (existsSync(f)) rmSync(f, { recursive: true, force: true });
    }
  } else if (existsSync(paths.accountDir)) {
    rmSync(paths.accountDir, { recursive: true, force: true });
  }
}

async function runInteractive(baseConfig) {
  const rl = lineReader();
  let changed = false;
  try {
    const ramGb = (os.totalmem() / 1073741824).toFixed(1);
    const cpus = os.cpus().length;
    const recBrowsers = recommendMaxActiveBrowsers(os.totalmem());

    for (;;) {
      const summaries = summarizeAccounts(baseConfig.configDir);
      const currentPool = process.env.GEMINI_WEB_ACCOUNTS || summaries.map((s) => s.accountId).join(',');
      const currentStrategy = process.env.GEMINI_WEB_ACCOUNT_STRATEGY || 'quota-aware';
      const currentMax = process.env.GEMINI_WEB_MAX_ACTIVE_BROWSERS || String(baseConfig.maxActiveBrowsers);
      const currentIdleMs = process.env.GEMINI_WEB_BROWSER_IDLE_MS || String(baseConfig.browserIdleMs);

      ui.section(`Accounts & Multi-User Pool (${ramGb} GB RAM, ${cpus} vCPU)`);
      console.log(
        ui.dim(
          `   Recommended max-active-browsers for ${ramGb} GB RAM: ${recBrowsers} (~0.9-1.2 GB RAM per warm Chrome; cold accounts stay at 0 MB)`,
        ),
      );
      console.log('');
      for (const a of summaries) {
        const auth = a.authenticated ? ui.green('signed in') : ui.yellow('not signed in');
        const five = a.quota?.fiveHour;
        const quotaStr = five ? `${five.remaining}/${five.total} (${five.remainingPercent}%)` : 'quota unknown';
        const reqs = a.usageTotals?.requests || 0;
        const emailPart = a.email ? `  ${a.email}` : '';
        console.log(
          `   ${ui.violet('*')} ${a.accountId.padEnd(14)}${emailPart}  ${auth}  ${ui.dim(`tier=${a.tier || '?'}  5h=${quotaStr}  requests=${reqs}`)}`,
        );
      }
      console.log('');
      console.log(
        ui.dim(
          `   Pool: accounts="${currentPool}"  strategy=${currentStrategy}  max-active-browsers=${currentMax}  idle-ms=${currentIdleMs}`,
        ),
      );

      ui.section('What do you want to do?');
      ui.option(1, 'Add or re-sign-in an account', '(isolated profile & cookies)');
      ui.option(2, 'Configure pool routing & max-active-browsers RAM limit');
      ui.option(3, 'Refresh quotas & models for all accounts');
      ui.option(4, 'Remove an account');
      ui.option(0, 'Back', '(return to menu)');

      const choice = (await rl.question(ui.prompt('Choose', '0'))).trim();
      if (choice === '0' || !choice) {
        if (!changed) process.exitCode = BACK;
        return;
      }

      if (choice === '1') {
        const raw = (await rl.question(ui.prompt('Account name (e.g. default, work, personal)', 'work'))).trim() || 'work';
        const id = sanitizeAccountId(raw);
        const cfg = loadConfig(process.env, { account: id });
        const res = await interactiveSignIn(cfg, {});
        const updatedList = [...new Set([...summaries.filter((s) => s.authenticated).map((s) => s.accountId), id])];
        if (updatedList.length > 1) {
          const joinAns = (await rl.question(ui.prompt(`Include "${id}" in single-port pool? [Y/n]`, 'Y'))).trim().toLowerCase();
          if (!joinAns || joinAns.startsWith('y')) {
            writeEnvValues(
              {
                GEMINI_WEB_ACCOUNTS: updatedList.join(','),
                GEMINI_WEB_MAX_ACTIVE_BROWSERS: String(recBrowsers),
                GEMINI_WEB_ACCOUNT_STRATEGY: process.env.GEMINI_WEB_ACCOUNT_STRATEGY || 'quota-aware',
              },
              envFilePath(),
            );
            process.env.GEMINI_WEB_ACCOUNTS = updatedList.join(',');
          }
        }
        changed = true;
        const signedEmail = res.session?.email || res.catalog?.email;
        console.log(
          `  ${ui.green('[ok]')} Signed in "${id}"${signedEmail ? ` as ${signedEmail}` : ''} (${res.catalog.tier}, ${res.cookieCount} cookies)`,
        );
      } else if (choice === '2') {
        const accts = (await rl.question(ui.prompt('Pooled accounts (comma-separated, blank=single account)', currentPool))).trim();
        ui.option(1, 'quota-aware', '(keeps using highest-quota account cleanly; best when max-active-browsers=1)');
        ui.option(2, 'round-robin', '(alternates accounts across turns)');
        ui.option(3, 'manual', '(default account unless x-gemini-account header overrides)');
        const stratNum = (await rl.question(ui.prompt('Strategy [1/2/3]', '1'))).trim();
        const strategy = stratNum === '2' ? 'round-robin' : stratNum === '3' ? 'manual' : 'quota-aware';
        const maxStr = (
          await rl.question(ui.prompt(`Max concurrent open Chrome browsers (recommended ${recBrowsers})`, currentMax))
        ).trim() || currentMax;
        const maxNum = Math.max(1, Number(maxStr) || recBrowsers);
        const idleStr = (
          await rl.question(ui.prompt('Idle auto-hibernate ms (0 disables, 600000 = 10 min)', currentIdleMs))
        ).trim() || currentIdleMs;
        const idleNum = Math.max(0, Number(idleStr) || 0);

        const updates = {
          GEMINI_WEB_ACCOUNTS: accts || null,
          GEMINI_WEB_ACCOUNT_STRATEGY: strategy,
          GEMINI_WEB_MAX_ACTIVE_BROWSERS: String(maxNum),
          GEMINI_WEB_BROWSER_IDLE_MS: String(idleNum),
        };
        const saved = writeEnvValues(updates, envFilePath());
        Object.entries(updates).forEach(([k, v]) => {
          if (v === null) delete process.env[k];
          else process.env[k] = v;
        });
        changed = true;
        console.log(`  ${ui.green('[ok]')} Saved pool settings in ${saved}`);
      } else if (choice === '3') {
        for (const a of summaries) {
          try {
            const cfg = loadConfig(process.env, { account: a.accountId });
            const r = await refreshSessionFromProfile(cfg);
            const em = r.session?.email || r.catalog?.email;
            console.log(`  ${ui.green('[ok]')} ${a.accountId}${em ? ` (${em})` : ''}: ${r.catalog.tier}`);
          } catch (err) {
            console.log(`  ${ui.yellow('[!]')}  ${a.accountId}: ${err.message}`);
          }
        }
        changed = true;
      } else if (choice === '4') {
        const raw = (await rl.question(ui.prompt('Account ID to remove', ''))).trim();
        if (!raw) continue;
        const id = sanitizeAccountId(raw);
        if (id === 'default') {
          const confirm = (await rl.question(ui.prompt('Confirm removing "default" account data? [y/N]', 'N'))).trim().toLowerCase();
          if (!confirm.startsWith('y')) continue;
        }
        removeAccountData(baseConfig.configDir, id);
        changed = true;
        console.log(`  ${ui.green('[ok]')} Removed "${id}"`);
      }
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const baseConfig = loadConfig(process.env, parseCliOverrides(argv));

  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-accounts [--interactive | --list | --add <id> [--vnc | --x11] | --refresh <id> | --remove <id> [--force]]

Manages isolated multi-user Google Gemini accounts inside <configDir>/accounts/<id>.

Options:
  --interactive    Open interactive Gemini account & RAM pool manager
  --list           List configured accounts, tiers, remaining quotas, and usage totals (JSON)
  --add <id>       Sign into a new or existing named account profile
  --refresh <id>   Refresh cookies, model catalog, and quota for a named account
  --remove <id>    Delete a named account directory (pass --force for 'default')
  --vnc            Force localhost Xvnc + noVNC display during --add on Linux
  --x11            Force SSH X11 forwarded window (MobaXterm / ssh -X) during --add on Linux`);
    return;
  }

  if (args.has('--interactive')) {
    await runInteractive(baseConfig);
    return;
  }

  if (args.has('--add')) {
    const rawId = readFlagValue(argv, '--add');
    if (!rawId) throw new Error('Provide an account ID after --add (e.g. --add work)');
    const accountId = sanitizeAccountId(rawId);
    const cfg = loadConfig(process.env, { account: accountId });
    const res = await interactiveSignIn(cfg, { vnc: args.has('--vnc'), x11: args.has('--x11') });
    console.log(
      JSON.stringify(
        {
          ok: true,
          accountId,
          tier: res.catalog.tier,
          cookieCount: res.cookieCount,
          quota: res.catalog.quota || null,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (args.has('--refresh')) {
    const rawId = readFlagValue(argv, '--refresh');
    if (!rawId) throw new Error('Provide an account ID after --refresh');
    const accountId = sanitizeAccountId(rawId);
    const cfg = loadConfig(process.env, { account: accountId });
    const res = await refreshSessionFromProfile(cfg);
    console.log(
      JSON.stringify(
        {
          ok: true,
          accountId,
          tier: res.catalog.tier,
          quota: res.catalog.quota || null,
          unlockedModelsCount: res.catalog.models.filter((m) => m.unlocked !== false).length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (args.has('--remove')) {
    const rawId = readFlagValue(argv, '--remove');
    if (!rawId) throw new Error('Provide an account ID after --remove');
    const accountId = sanitizeAccountId(rawId);
    if (accountId === 'default' && !args.has('--force')) {
      throw new Error('Refusing to remove "default" account without --force.');
    }
    removeAccountData(baseConfig.configDir, accountId);
    console.log(JSON.stringify({ ok: true, removed: accountId }));
    return;
  }

  const summary = summarizeAccounts(baseConfig.configDir);
  console.log(JSON.stringify({ configDir: baseConfig.configDir, accounts: summary }, null, 2));
}

main().catch((err) => {
  console.error(`Account command failed: ${err.message}`);
  process.exitCode = 1;
});
