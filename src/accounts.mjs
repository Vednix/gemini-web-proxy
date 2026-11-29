#!/usr/bin/env node
import { existsSync, rmSync } from 'node:fs';
import { interactiveSignIn, refreshSessionFromProfile } from './lib/browser-signin.mjs';
import {
  listConfiguredAccountIds,
  loadConfig,
  parseCliOverrides,
  readJsonSafe,
  resolveAccountPaths,
  sanitizeAccountId,
} from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { UsageTracker } from './lib/usage-tracker.mjs';

loadEnvFiles();

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] || '' : '';
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const baseConfig = loadConfig(process.env, parseCliOverrides(argv));

  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-accounts [--list | --add <id> [--vnc | --x11] | --refresh <id> | --remove <id> [--force]]

Manages isolated multi-user Google Gemini accounts inside <configDir>/accounts/<id>.

Options:
  --list           List configured accounts, tiers, remaining quotas, and usage totals (default)
  --add <id>       Sign into a new or existing named account profile
  --refresh <id>   Refresh cookies, model catalog, and quota for a named account
  --remove <id>    Delete a named account directory (pass --force for 'default')
  --vnc            Force localhost Xvnc + noVNC display during --add on Linux
  --x11            Force SSH X11 forwarded window (MobaXterm / ssh -X) during --add on Linux`);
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
    const paths = resolveAccountPaths(baseConfig.configDir, accountId);
    if (accountId === 'default') {
      for (const f of [paths.sessionFile, paths.modelsCacheFile, paths.profileDir, paths.usageFile]) {
        if (existsSync(f)) rmSync(f, { recursive: true, force: true });
      }
    } else if (existsSync(paths.accountDir)) {
      rmSync(paths.accountDir, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ ok: true, removed: accountId }));
    return;
  }

  const ids = listConfiguredAccountIds(baseConfig.configDir);
  const summary = ids.map((accountId) => {
    const paths = resolveAccountPaths(baseConfig.configDir, accountId);
    const session = readJsonSafe(paths.sessionFile);
    const catalog = readJsonSafe(paths.modelsCacheFile);
    const tracker = new UsageTracker(paths.usageFile, accountId);
    return {
      accountId,
      authenticated: Boolean(session?.cookies?.length),
      sessionUpdatedAt: session?.updatedAt || null,
      tier: catalog?.tier || tracker.state.tier || null,
      unlockedModelsCount: (catalog?.models || []).filter((m) => m.unlocked !== false).length,
      quota: catalog?.quota || tracker.state.latestQuota || null,
      usageTotals: tracker.state.totals,
    };
  });

  console.log(JSON.stringify({ configDir: baseConfig.configDir, accounts: summary }, null, 2));
}

main().catch((err) => {
  console.error(`Account command failed: ${err.message}`);
  process.exit(1);
});
