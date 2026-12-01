#!/usr/bin/env node
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import { interactiveSignIn, refreshSessionFromProfile } from './lib/browser-signin.mjs';
import { signInWithFreshProfile } from './lib/fresh-profile.mjs';
import { writeSecretJson } from './lib/env.mjs';
import { fetchAccountStatus, fetchGoogleAccountIdentity } from './lib/http.mjs';
import {
  evaluateHardwareSizing,
  listConfiguredAccountIds,
  loadConfig,
  parseCliOverrides,
  readJsonSafe,
  recommendMaxActiveBrowsers,
  resolveAccountPaths,
  sanitizeAccountId,
} from './lib/config.mjs';
import { parseAccountModels } from './lib/models.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';
import { UsageTracker } from './lib/usage-tracker.mjs';

export { recommendMaxActiveBrowsers };

const ui = createTui();

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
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
      authenticated: Boolean(session?.cookies?.length) && session?.expired !== true,
      expired: session?.expired === true,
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

/**
 * After a sign-in: with no explicit GEMINI_WEB_ACCOUNTS list every signed-in account is already
 * served on the same port (auto pool), so only an explicit list needs updating.
 */
async function joinPoolAfterSignIn(rl, targetId, configDir) {
  const explicit = String(process.env.GEMINI_WEB_ACCOUNTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (explicit.length === 0) {
    const pooled = summarizeAccounts(configDir).filter((s) => s.authenticated).map((s) => s.accountId);
    if (pooled.length > 1) {
      console.log(
        ui.dim(
          `   All signed-in accounts are served on this port automatically: ${pooled.join(', ')}. (Accounts > 2 restricts the pool.)`,
        ),
      );
    }
    return;
  }
  if (explicit.includes(targetId)) return;
  const ans = (
    await rl.question(ui.prompt(`Add "${targetId}" to the pooled accounts [${explicit.join(', ')}]? [Y/n]`, 'Y'))
  )
    .trim()
    .toLowerCase();
  if (!ans || ans.startsWith('y')) {
    const next = [...explicit, targetId].join(',');
    writeEnvValues(
      {
        GEMINI_WEB_ACCOUNTS: next,
        GEMINI_WEB_ACCOUNT_STRATEGY: process.env.GEMINI_WEB_ACCOUNT_STRATEGY || 'quota-aware',
      },
      envFilePath(),
    );
    process.env.GEMINI_WEB_ACCOUNTS = next;
  }
}

/**
 * Ask Google whether a saved session still works (cookies on disk prove nothing: Google can revoke
 * them, e.g. after the session was used from another machine). 'active' | 'signed_out' |
 * 'unverified' (network trouble: nothing is written) | 'none'.
 */
async function checkSessionLive(accountId) {
  const cfg = loadConfig(process.env, { account: accountId });
  const session = readJsonSafe(cfg.sessionFile);
  if (!session?.cookies?.length) return 'none';
  try {
    const account = await fetchAccountStatus(session, 'en', 12000);
    const catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
    if (session.expired) {
      delete session.expired;
      writeSecretJson(cfg.sessionFile, session);
    }
    const previous = readJsonSafe(cfg.modelsCacheFile) || {};
    const email = account.email || session.email || previous.email;
    const accountName = account.accountName || session.accountName || previous.accountName;
    if (email) catalog.email = email;
    if (accountName) catalog.accountName = accountName;
    writeSecretJson(cfg.modelsCacheFile, catalog);
    return 'active';
  } catch (err) {
    if (!/bootstrap tokens|logged out|signed out/i.test(String(err?.message))) return 'unverified';
    session.expired = true;
    writeSecretJson(cfg.sessionFile, session);
    return 'signed_out';
  }
}

/**
 * On Linux, stop the background proxy service while a sign-in browser is open and start it again
 * afterwards. The running proxy holds the account's profile, and on small servers two Chromes at
 * once exhausted a 2 GB VM (seen live). The installer's option 3 already pauses it (no-op then).
 */
async function withProxyPaused(fn) {
  if (process.platform !== 'linux') return fn();
  const unit = 'gemini-web-proxy.service';
  const active = spawnSync('systemctl', ['--user', 'is-active', '--quiet', unit]).status === 0;
  if (active) {
    console.log(ui.dim('   pausing the proxy while you sign in...'));
    spawnSync('systemctl', ['--user', 'stop', unit]);
  }
  try {
    return await fn();
  } finally {
    if (active) spawnSync('systemctl', ['--user', 'start', unit]);
  }
}

async function runMenuSignIn(baseConfig) {
  const rl = lineReader();
  let changed = false;
  try {
    ui.section('Sign-in & Session Status');
    console.log(ui.dim('   checking each session with Google...'));
    const live = {};
    for (const id of listConfiguredAccountIds(baseConfig.configDir)) live[id] = await checkSessionLive(id);
    const summaries = summarizeAccounts(baseConfig.configDir);

    for (let i = 0; i < summaries.length; i++) {
      const a = summaries[i];
      const state = live[a.accountId];
      const auth =
        state === 'active'
          ? ui.green('active session')
          : state === 'signed_out'
            ? ui.red('signed out by Google - sign in again')
            : state === 'unverified'
              ? ui.yellow('could not reach Google to verify')
              : ui.yellow('not signed in');
      const emailPart = a.email ? ` (${a.email})` : '';
      const five = a.quota?.fiveHour;
      const quotaPart = five ? `  5h=${five.remaining}/${five.total}` : '';
      console.log(`   ${ui.violet('*')} ${a.accountId}${emailPart}  ${auth}${ui.dim(`${a.tier ? `  tier=${a.tier}` : ''}${quotaPart}`)}`);
    }
    console.log('');
    ui.option(1, 'Add a new secondary Google account', '(opens a new isolated profile)');
    summaries.forEach((a, idx) => {
      const actionLabel = a.authenticated ? `Re-sign in to "${a.accountId}"` : `Sign in to "${a.accountId}"`;
      const hint = a.email ? `(${a.email})` : '(primary profile)';
      ui.option(idx + 2, actionLabel, hint);
    });
    ui.option(0, 'Back', '(return to menu)');

    const pick = (await rl.question(ui.prompt('Choose', '0'))).trim();
    if (!pick || pick === '0') {
      process.exitCode = BACK;
      return;
    }

    let targetId = '';
    if (pick === '1') {
      const raw = (await rl.question(ui.prompt('New account ID (short slug, e.g. work, personal)', 'work'))).trim() || 'work';
      targetId = sanitizeAccountId(raw);
    } else {
      const idx = Number(pick) - 2;
      if (!Number.isInteger(idx) || idx < 0 || idx >= summaries.length) {
        process.exitCode = BACK;
        return;
      }
      targetId = summaries[idx].accountId;
    }

    const cfg = loadConfig(process.env, { account: targetId });
    let fresh = false;
    if (existsSync(cfg.profileDir)) {
      const ans = (
        await rl.question(
          ui.prompt('Start from a clean browser profile? (recommended when replies are slow or stall)', 'y/N'),
        )
      )
        .trim()
        .toLowerCase();
      fresh = ans.startsWith('y');
    }
    const res = fresh ? await withProxyPaused(() => signInWithFreshProfile(cfg)) : await withProxyPaused(() => interactiveSignIn(cfg, {}));
    await joinPoolAfterSignIn(rl, targetId, baseConfig.configDir);
    changed = true;
    const signedEmail = res.session?.email || res.catalog?.email;
    console.log(
      `  ${ui.green('[ok]')} Signed in "${targetId}"${signedEmail ? ` as ${signedEmail}` : ''} (${res.catalog.tier}, ${res.cookieCount} cookies)`,
    );
  } finally {
    rl.close();
  }
  if (!changed) process.exitCode = BACK;
}

async function verifySingleAccount(configDir, accountId) {
  const cfg = loadConfig(process.env, { account: accountId });
  const session = readJsonSafe(cfg.sessionFile);
  if (session?.cookies?.length) {
    try {
      const account = await fetchAccountStatus(session, 'en', 12000);
      const catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
      if (account.email) session.email = account.email;
      if (account.accountName) session.accountName = account.accountName;
      delete session.expired;
      writeSecretJson(cfg.sessionFile, session);
      if (session.email) catalog.email = session.email;
      if (session.accountName) catalog.accountName = session.accountName;
      writeSecretJson(cfg.modelsCacheFile, catalog);
      return { ok: true, accountId, email: session.email || null, tier: catalog.tier, quota: catalog.quota || null };
    } catch {
      // Try saved Chromium profile before flagging expired
    }
  }

  if (existsSync(cfg.profileDir)) {
    try {
      const refreshed = await refreshSessionFromProfile(cfg);
      return {
        ok: true,
        refreshed: true,
        accountId,
        email: refreshed.session?.email || refreshed.catalog?.email || null,
        tier: refreshed.catalog.tier,
        quota: refreshed.catalog.quota || null,
      };
    } catch {
      // Still unverified
    }
  }

  if (session?.cookies?.length) {
    try {
      const identity = await fetchGoogleAccountIdentity(session, 5000);
      if (identity.email) session.email = identity.email;
      if (identity.name) session.accountName = identity.name;
    } catch {}
    session.expired = true;
    writeSecretJson(cfg.sessionFile, session);
  }
  return {
    ok: false,
    accountId,
    email: session?.email || null,
    hasSavedData: Boolean(session?.cookies?.length || existsSync(cfg.profileDir)),
  };
}

async function runVerifyUpdate(baseConfig, { updateMode = false, vnc = false, x11 = false } = {}) {
  const ids = listConfiguredAccountIds(baseConfig.configDir);
  const anySaved = ids.some((id) => {
    const p = resolveAccountPaths(baseConfig.configDir, id);
    const s = readJsonSafe(p.sessionFile);
    return Boolean(s?.cookies?.length || existsSync(p.profileDir));
  });

  if (!anySaved) {
    if (!process.stdin.isTTY) {
      process.exitCode = 2;
      return;
    }
    const cfg = loadConfig(process.env, { account: 'default' });
    const res = await withProxyPaused(() => interactiveSignIn(cfg, { vnc, x11 }));
    const em = res.session?.email || res.catalog?.email;
    console.log(
      `  ${ui.green('[ok]')} Signed in "default"${em ? ` (${em})` : ''} (${res.catalog.tier}, ${res.cookieCount} cookies)`,
    );
    return;
  }

  // Each check can take several seconds (and may reopen the saved browser profile), so show a
  // line per account instead of a silent pause that looks like a hang.
  const results = [];
  for (const [i, id] of ids.entries()) {
    const startedAt = Date.now();
    console.log(`  ${ui.dim(`[${i + 1}/${ids.length}] checking the "${id}" session with Google...`)}`);
    const res = await verifySingleAccount(baseConfig.configDir, id);
    results.push(res);
    console.log(
      `  ${ui.dim(`        ${res.ok ? 'valid' : 'needs sign-in'} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`)}`,
    );
  }
  const valid = results.filter((r) => r.ok);
  const expired = results.filter((r) => !r.ok);

  for (const okRes of valid) {
    const em = okRes.email ? `${okRes.email}, ` : '';
    const q = okRes.quota?.fiveHour ? `, 5h ${okRes.quota.fiveHour.remaining}/${okRes.quota.fiveHour.total}` : '';
    console.log(`  ${ui.green('[ok]')} ${okRes.accountId} (${em}${okRes.tier}${q})`);
  }
  if (expired.length === 0) return;

  for (const expRes of expired) {
    const em = expRes.email ? ` (${expRes.email})` : '';
    console.log(`  ${ui.yellow('[!]')}  ${expRes.accountId}${em}: session expired or could not verify`);
  }

  if (!process.stdin.isTTY) {
    process.exitCode = 2;
    return;
  }

  const rl = lineReader();
  try {
    console.log('');
    const expiredIds = expired.map((e) => e.accountId);
    const hasDefaultExpired = expiredIds.includes('default');
    ui.option(1, `Re-sign in to expired account(s) now (${expiredIds.join(', ')})`);
    if (expired.length > 1 && hasDefaultExpired) {
      ui.option(2, 'Re-sign in ONLY to "default" now');
    }
    ui.option(0, 'Skip for now and keep going', '(re-sign in anytime via menu 3 or 4)');

    const defaultPick = updateMode || valid.length > 0 ? '0' : '1';
    const pick = (await rl.question(ui.prompt('Choose', defaultPick))).trim() || defaultPick;
    if (pick === '0') {
      console.log(`  ${ui.dim('Skipped sign-in for now. Active accounts remain available.')}`);
      return;
    }

    const targets =
      pick === '2' && expired.length > 1 && hasDefaultExpired ? ['default'] : expiredIds;
    for (const targetId of targets) {
      const cfg = loadConfig(process.env, { account: targetId });
      try {
        const res = await withProxyPaused(() => interactiveSignIn(cfg, { vnc, x11 }));
        const em = res.session?.email || res.catalog?.email;
        console.log(
          `  ${ui.green('[ok]')} Signed in "${targetId}"${em ? ` (${em})` : ''} (${res.catalog.tier}, ${res.cookieCount} cookies)`,
        );
      } catch (err) {
        console.log(`  ${ui.yellow('[!]')}  Skipped "${targetId}": ${err.message}`);
      }
    }
  } finally {
    rl.close();
  }
}

async function runInteractive(baseConfig) {
  const rl = lineReader();
  let changed = false;
  try {
    const ramBytes = os.totalmem();
    const ramGb = (ramBytes / 1073741824).toFixed(1);
    const cpus = os.cpus().length;
    const recBrowsers = recommendMaxActiveBrowsers(ramBytes);

    for (;;) {
      const summaries = summarizeAccounts(baseConfig.configDir);
      // Unset GEMINI_WEB_ACCOUNTS = every signed-in account is pooled (what the proxy serves).
      const currentPool =
        process.env.GEMINI_WEB_ACCOUNTS ||
        summaries
          .filter((s) => s.authenticated)
          .map((s) => s.accountId)
          .join(',');
      const currentStrategy = process.env.GEMINI_WEB_ACCOUNT_STRATEGY || 'quota-aware';
      const currentMax = process.env.GEMINI_WEB_MAX_ACTIVE_BROWSERS || String(baseConfig.maxActiveBrowsers);
      const currentIdleMs = process.env.GEMINI_WEB_BROWSER_IDLE_MS || String(baseConfig.browserIdleMs);
      const pooledCount = String(currentPool || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean).length || 1;
      const sizing = evaluateHardwareSizing({
        totalMemBytes: ramBytes,
        maxActiveBrowsers: Number(currentMax) || 1,
        pooledCount,
      });

      ui.section(`Accounts & Multi-User Pool (${ramGb} GB RAM, ${cpus} vCPU)`);
      if (sizing.warning) {
        console.log(`  ${ui.yellow('[!]')}  ${ui.yellow(sizing.warning)}`);
      }
      console.log(
        ui.dim(
          `   Hardware limit: up to ${recBrowsers} warm Chrome browser(s) for ${ramGb} GB RAM (~1.05 GB RAM per warm Chrome; hibernated = 0 MB)`,
        ),
      );
      console.log(
        ui.dim(
          `   Estimated active RAM: ~${sizing.estimatedActiveGb} GB (${sizing.effectiveWarm} warm browser(s) across ${pooledCount} pooled account(s); ceiling ~${sizing.configuredPeakGb} GB)`,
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
        const raw = (await rl.question(ui.prompt('Account ID (e.g. default, work, personal)', 'work'))).trim() || 'work';
        const id = sanitizeAccountId(raw);
        const cfg = loadConfig(process.env, { account: id });
        let fresh = false;
        if (existsSync(cfg.profileDir)) {
          const ans = (
            await rl.question(
              ui.prompt('Start from a clean browser profile? (recommended when replies are slow or stall)', 'y/N'),
            )
          )
            .trim()
            .toLowerCase();
          fresh = ans.startsWith('y');
        }
        const res = fresh ? await withProxyPaused(() => signInWithFreshProfile(cfg)) : await withProxyPaused(() => interactiveSignIn(cfg, {}));
        await joinPoolAfterSignIn(rl, id, baseConfig.configDir);
        changed = true;
        const signedEmail = res.session?.email || res.catalog?.email;
        console.log(
          `  ${ui.green('[ok]')} Signed in "${id}"${signedEmail ? ` as ${signedEmail}` : ''} (${res.catalog.tier}, ${res.cookieCount} cookies)`,
        );
      } else if (choice === '2') {
        console.log(
          ui.dim(
            `   Saved accounts on disk: ${summaries.map((s) => s.accountId).join(', ')} (any account omitted here stays saved and can rejoin anytime)`,
          ),
        );
        const accts = (
          await rl.question(
            ui.prompt('Pooled accounts (comma-separated; type "all" for every signed-in account)', process.env.GEMINI_WEB_ACCOUNTS || 'all'),
          )
        ).trim();
        ui.option(1, 'quota-aware', '(Recommended: reuses warm Chrome when max=1; prefers idle + highest-quota accounts when max>=2 & skips 0-quota)');
        ui.option(2, 'round-robin', '(Alternates turns evenly across healthy accounts; best when max-active-browsers >= pooled accounts)');
        ui.option(3, 'manual', '(Uses primary account unless X-Gemini-Account header or <id>/<model> selects another)');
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
          GEMINI_WEB_ACCOUNTS: !accts || /^all$/i.test(accts) ? null : accts,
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
      } else if (choice === '4') {
        ui.section('Remove an account');
        console.log(ui.dim('   "default" is the primary profile ID. Removing "default" clears its session/cookies only (port & settings stay).'));
        console.log('');
        summaries.forEach((a, idx) => {
          const emailNote = a.email ? ` (${a.email})` : '';
          ui.option(idx + 1, a.accountId, emailNote);
        });
        ui.option(0, 'Back', '(cancel removal)');

        const rawPick = (await rl.question(ui.prompt('Choose account to remove', '0'))).trim();
        if (!rawPick || rawPick === '0') continue;
        let id = '';
        const num = Number(rawPick);
        if (Number.isInteger(num) && num >= 1 && num <= summaries.length) {
          id = summaries[num - 1].accountId;
        } else {
          id = sanitizeAccountId(rawPick);
        }
        if (id === 'default') {
          const confirm = (
            await rl.question(ui.prompt('Confirm clearing "default" primary session & cookies? [y/N]', 'N'))
          ).trim().toLowerCase();
          if (!confirm.startsWith('y')) continue;
        }
        removeAccountData(baseConfig.configDir, id);
        const remainingPool = String(process.env.GEMINI_WEB_ACCOUNTS || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && s !== id);
        if (process.env.GEMINI_WEB_ACCOUNTS) {
          const nextPoolVal = remainingPool.length > 0 ? remainingPool.join(',') : null;
          writeEnvValues({ GEMINI_WEB_ACCOUNTS: nextPoolVal }, envFilePath());
          if (nextPoolVal) process.env.GEMINI_WEB_ACCOUNTS = nextPoolVal;
          else delete process.env.GEMINI_WEB_ACCOUNTS;
        }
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

  if (args.has('--menu-signin')) {
    await runMenuSignIn(baseConfig);
    return;
  }

  if (args.has('--verify-update')) {
    await runVerifyUpdate(baseConfig, {
      updateMode: args.has('--update-mode'),
      vnc: args.has('--vnc'),
      x11: args.has('--x11'),
    });
    return;
  }

  if (args.has('--add')) {
    const rawId = readFlagValue(argv, '--add');
    if (!rawId) throw new Error('Provide an account ID after --add (e.g. --add work)');
    const accountId = sanitizeAccountId(rawId);
    const cfg = loadConfig(process.env, { account: accountId });
    const res = await withProxyPaused(() => interactiveSignIn(cfg, { vnc: args.has('--vnc'), x11: args.has('--x11') }));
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
  if (err?.code === 'signin_cancelled') {
    console.log(`  ${err.message}`);
    process.exitCode = BACK;
    return;
  }
  console.error(`Account command failed: ${err.message}`);
  process.exitCode = 1;
});
