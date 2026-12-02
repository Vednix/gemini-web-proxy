import { BrowserEngine } from './browser-engine.mjs';
import {
  discoverSignedInAccountIds,
  listConfiguredAccountIds,
  maskEmail,
  readJsonSafe,
  resolveAccountConfig,
  sanitizeAccountId,
} from './config.mjs';
import { writeSecretJson } from './env.mjs';
import { fetchAccountStatus } from './http.mjs';
import { createLogger } from './log.mjs';
import { normalizeCatalogModels, parseAccountModels } from './models.mjs';
import { UsageTracker } from './usage-tracker.mjs';
import { HttpSession } from './http-session.mjs';

function sumWindow(windows) {
  const valid = windows.filter((w) => w && Number.isFinite(Number(w.total)) && Number(w.total) > 0);
  if (valid.length === 0) return null;
  const total = valid.reduce((acc, w) => acc + Number(w.total), 0);
  const remaining = valid.reduce((acc, w) => acc + Math.max(0, Number(w.remaining) || 0), 0);
  const resets = valid.map((w) => w.resetAt).filter(Boolean).sort();
  return {
    remaining,
    total,
    usedFraction: total > 0 ? Number((1 - remaining / total).toFixed(4)) : 0,
    remainingPercent: total > 0 ? Number(((remaining / total) * 100).toFixed(1)) : 0,
    // Earliest reset among the pooled accounts: the first moment capacity comes back.
    resetAt: resets[0] || null,
    accounts: valid.length,
  };
}

/**
 * Sum the 5-hour and weekly compute-unit windows of several accounts (two Google AI Pro accounts
 * => 4,800 units per 5h). Returns null when no account has a known quota.
 */
export function aggregateQuotas(quotas = []) {
  const list = quotas.filter(Boolean);
  if (list.length === 0) return null;
  const fiveHour = sumWindow(list.map((q) => q.fiveHour));
  const weekly = sumWindow(list.map((q) => q.weekly));
  if (!fiveHour && !weekly) return null;
  return { pooled: true, accounts: list.length, fiveHour, weekly };
}

/** Add up numeric usage counters (requests, tokens, compute units) across accounts. */
export function sumUsageTotals(totalsList = []) {
  const out = {};
  for (const totals of totalsList) {
    for (const [k, v] of Object.entries(totals || {})) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = (out[k] || 0) + v;
    }
  }
  return out;
}

/**
 * Pool-wide view of any slot list: per-account quota/usage plus summed windows. Emails are raw
 * here; callers mask them (maskEmail) and never put them on unauthenticated routes.
 */
export function describePool(slots = []) {
  const accounts = slots.map((slot) => {
    const session = slot.config?.sessionFile ? readJsonSafe(slot.config.sessionFile) : null;
    const cat = slot.catalogCache;
    return {
      accountId: slot.accountId,
      email: session?.email || cat?.email || null,
      tier: cat?.tier || slot.usageTracker?.state?.tier || null,
      authenticated: Boolean(session?.cookies?.length) && !slot.signedOutAt,
      // Google revoked the session while the proxy ran (Gemini shows "Sign in"): re-sign in via menu 3.
      signedOut: Boolean(slot.signedOutAt),
      engineRunning: Boolean(slot.engine?.started),
      busy: Boolean(slot.engine?.activeTurn),
      inflight: Number(slot.inflight) || 0,
      recentStalls: recentStalls(slot),
      degraded: recentStalls(slot) >= DEGRADED_STALLS,
      latency: slot.usageTracker?.latencySummary?.() || null,
      uiVariant: slot.engine?.uiVariant || null,
      replyTransport: slot.engine?.replyTransport || null,
      tabsOpen: Array.isArray(slot.engine?.tabs) ? slot.engine.tabs.length : 0,
      maxTabs: Number(slot.engine?.maxTabs) || 1,
      quota: cat?.quota || slot.usageTracker?.state?.latestQuota || null,
      updatedAt: cat?.updatedAt || null,
      usageTotals: slot.usageTracker?.getSummary?.().totals || {},
    };
  });
  // An account without a session file on disk can still be live in tests/fallback pools.
  const live = accounts.some((a) => a.authenticated) ? accounts.filter((a) => a.authenticated) : accounts;
  const tiers = [...new Set(live.map((a) => a.tier).filter(Boolean))];
  return {
    accounts,
    accountsCount: accounts.length,
    authenticatedCount: accounts.filter((a) => a.authenticated).length,
    tier: tiers.length === 0 ? null : tiers.length === 1 ? tiers[0] : 'mixed',
    quota: aggregateQuotas(live.map((a) => a.quota)),
    usageTotals: sumUsageTotals(accounts.map((a) => a.usageTotals)),
  };
}

/**
 * Fraction of a slot's parallel capacity in use: requests routed there and not finished yet
 * (reserved at acquire time, not at turn start) divided by its Gemini tabs. 0 = idle, >= 1 = full.
 */
export function slotLoad(slot) {
  const inflight = Math.max(Number(slot?.inflight) || 0, slot?.engine?.activeTurn ? 1 : 0);
  const capacity = Math.max(1, Number(slot?.engine?.maxTabs) || 1);
  return inflight / capacity;
}

export const STALL_WINDOW_MS = 30 * 60 * 1000;
export const DEGRADED_STALLS = 2;

/** Remember that a turn stalled on this account (kept for STALL_WINDOW_MS). */
export function recordSlotStall(slot, now = Date.now()) {
  if (!slot) return;
  slot.stallTimes = [...(slot.stallTimes || []).filter((t) => now - t < STALL_WINDOW_MS), now];
}

/**
 * Stalls in the last 30 minutes. An aged profile stalls repeatedly (measured 2026-11-30), so
 * routing prefers accounts with fewer recent stalls and /health flags DEGRADED_STALLS+ as degraded.
 */
export function recentStalls(slot, now = Date.now()) {
  return (slot?.stallTimes || []).filter((t) => now - t < STALL_WINDOW_MS).length;
}

export class AccountPool {
  constructor(baseConfig, options = {}) {
    this.baseConfig = baseConfig;
    this.log = options.logger || createLogger('account-pool', baseConfig?.debug);
    this.maxActiveBrowsers = Number(options.maxActiveBrowsers ?? baseConfig.maxActiveBrowsers ?? 2) || 2;
    this.strategy = options.strategy || baseConfig?.accountStrategy || 'quota-aware';
    // Explicit list (GEMINI_WEB_ACCOUNTS) > one pinned account (--account) > every signed-in account on disk.
    const requestedIds = options.accountIds?.length
      ? options.accountIds
      : baseConfig.accountsList?.length
        ? baseConfig.accountsList
        : baseConfig.accountExplicit || !baseConfig.configDir
          ? [baseConfig.accountId || 'default']
          : discoverSignedInAccountIds(baseConfig.configDir);
    this.autoDiscovered = !options.accountIds?.length && !baseConfig.accountsList?.length && !baseConfig.accountExplicit;

    this.slots = new Map();
    for (const rawId of requestedIds) {
      const accountId = sanitizeAccountId(rawId);
      if (this.slots.has(accountId)) continue;
      const acctConfig = resolveAccountConfig(baseConfig, accountId);
      const usageTracker = options.usageTrackerFactory
        ? options.usageTrackerFactory(acctConfig)
        : new UsageTracker(acctConfig.usageFile, accountId);
      const engine = options.engineFactory
        ? options.engineFactory(acctConfig)
        : new BrowserEngine(acctConfig, createLogger(`browser:${accountId}`, acctConfig.debug));
      const initialCatalog = normalizeCatalogModels(readJsonSafe(acctConfig.modelsCacheFile, null));
      if (initialCatalog) {
        usageTracker.recordQuotaSnapshot(initialCatalog.quota || null, initialCatalog.tier || null);
      }

      let refreshing = null;
      const slot = {
        accountId,
        config: acctConfig,
        engine,
        usageTracker,
        catalogCache: initialCatalog,
        lastUsedAt: 0,
        lastQuotaSyncAt: 0,
        refreshCatalog: async () => {
          if (refreshing) return refreshing;
          refreshing = (async () => {
            let session = readJsonSafe(acctConfig.sessionFile);
            if (!session?.cookies?.length) {
              throw new Error(
                `No saved Gemini session for account "${accountId}" at ${acctConfig.sessionFile}. Run \`gemini-web-login --account ${accountId}\`.`,
              );
            }
            // The saved cookies go stale while the browser rotates its own ("Missing SNlM0e/cfb2h
            // bootstrap tokens", quota frozen at its last value): use and save the live ones.
            const live = await engine.liveSession?.().catch(() => null);
            if (live?.cookies?.length) {
              session = { ...session, cookies: live.cookies, updatedAt: live.updatedAt, cookiesRotatedAt: live.updatedAt, cookiesSource: 'browser' };
              writeSecretJson(acctConfig.sessionFile, session);
            } else if (acctConfig.transport === 'http' && !engine.started) {
              // No browser running (HTTP transport): renew the saved cookies over HTTP first.
              engine.httpSession ||= new HttpSession({ sessionFile: acctConfig.sessionFile });
              session = await engine.httpSession.freshSession().catch(() => session);
            }
            const status = await fetchAccountStatus(session, 'en');
            const parsed = parseAccountModels(status.otAQ7b, status.jSf9Qc);
            const email = status.email || session.email || null;
            if (status.email && (session.email !== status.email || (status.accountName && session.accountName !== status.accountName))) {
              session.email = status.email;
              if (status.accountName) session.accountName = status.accountName;
              writeSecretJson(acctConfig.sessionFile, session);
            }
            if (email) parsed.email = email;
            if (status.accountName || session.accountName) parsed.accountName = status.accountName || session.accountName;
            writeSecretJson(acctConfig.modelsCacheFile, parsed);
            slot.catalogCache = parsed;
            slot.lastQuotaSyncAt = Date.now();
            slot.usageTracker.recordQuotaSnapshot(parsed.quota || null, parsed.tier || null);
            return parsed;
          })().finally(() => {
            refreshing = null;
          });
          return refreshing;
        },
        getCatalog: async (fetchIfMissing = true) => {
          if (slot.catalogCache?.models?.length) return slot.catalogCache;
          if (!fetchIfMissing) return slot.catalogCache;
          return slot.refreshCatalog();
        },
      };
      this.slots.set(accountId, slot);
    }

    this.roundRobinIdx = 0;
  }

  static discoverIds(config) {
    return listConfiguredAccountIds(config.configDir);
  }

  getDefaultSlot() {
    return this.slots.values().next().value;
  }

  getSlot(accountId) {
    return this.slots.get(sanitizeAccountId(accountId)) || null;
  }

  getAllSlots() {
    return [...this.slots.values()];
  }

  async warmupAll() {
    for (const slot of this.slots.values()) {
      try {
        if (readJsonSafe(slot.config.sessionFile)?.cookies?.length) {
          await slot.refreshCatalog();
        }
      } catch (err) {
        this.log.warn(`Startup catalog refresh failed for "${slot.accountId}":`, err.message);
      }
    }
  }

  async enforceMaxActiveBrowsers(targetSlot) {
    if (this.maxActiveBrowsers <= 0) return;
    const running = [...this.slots.values()].filter(
      (s) => s !== targetSlot && s.engine?.started && slotLoad(s) === 0,
    );
    const totalRunningIfStarted =
      [...this.slots.values()].filter((s) => s !== targetSlot && s.engine?.started).length +
      (targetSlot.engine?.started ? 0 : 1);

    if (totalRunningIfStarted <= this.maxActiveBrowsers) return;

    running.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    let toEvict = totalRunningIfStarted - this.maxActiveBrowsers;
    for (const victim of running) {
      if (toEvict <= 0) break;
      this.log.info(
        `Hibernating idle browser for account "${victim.accountId}" (maxActiveBrowsers=${this.maxActiveBrowsers})`,
      );
      if (typeof victim.engine.hibernate === 'function') {
        await victim.engine.hibernate();
      } else if (typeof victim.engine.close === 'function') {
        await victim.engine.close();
      }
      toEvict--;
    }
  }

  async acquireSlot({ requestedAccount = '', modelField = '' } = {}) {
    let explicit = requestedAccount ? String(requestedAccount).trim() : '';
    let cleanModel = String(modelField || '').trim();

    // Support "<accountId>/<model>" prefix routing
    if (!explicit && cleanModel.includes('/')) {
      const [prefix, ...rest] = cleanModel.split('/');
      const candidate = this.getSlot(prefix);
      if (candidate) {
        explicit = candidate.accountId;
        cleanModel = rest.join('/');
      }
    }

    let chosen = null;
    if (explicit) {
      chosen = this.getSlot(explicit);
      if (!chosen) {
        const err = new Error(
          `Unknown Gemini account "${explicit}". Configured accounts: ${[...this.slots.keys()].join(', ')}`,
        );
        err.statusCode = 404;
        err.errorCode = 'unknown_account';
        throw err;
      }
    } else {
      const all = this.getAllSlots();
      if (all.length === 1) {
        chosen = all[0];
      } else {
        // A slot Google signed out (seen live) keeps its session file until re-sign-in: skip it.
        const authenticated = all.filter(
          (s) => !s.signedOutAt && Boolean(readJsonSafe(s.config.sessionFile)?.cookies?.length),
        );
        const pool = authenticated.length > 0 ? authenticated : all;
        const hasQuota = (s) => (s.catalogCache?.quota?.fiveHour?.remaining ?? 1) > 0;
        const healthy = pool.filter(hasQuota);
        const candidates = healthy.length > 0 ? healthy : pool;

        if (this.strategy === 'manual') {
          chosen = pool[0];
        } else if (this.strategy === 'round-robin') {
          if (this.maxActiveBrowsers > 1) {
            const idle = candidates.filter((s) => slotLoad(s) === 0);
            const rrPool = idle.length > 0 ? idle : candidates;
            chosen = rrPool[this.roundRobinIdx % rrPool.length];
          } else {
            chosen = candidates[this.roundRobinIdx % candidates.length];
          }
          this.roundRobinIdx = (this.roundRobinIdx + 1) % 1_000_000;
        } else if (this.maxActiveBrowsers <= 1) {
          // On a single-browser budget, stick to the already warm & idle healthy account to avoid cold-starting Chrome
          const warmIdle = candidates.find((s) => s.engine?.started && slotLoad(s) === 0);
          if (warmIdle) {
            chosen = warmIdle;
          } else {
            const scored = candidates.map((s) => ({
              slot: s,
              rem: s.catalogCache?.quota?.fiveHour?.remaining ?? 1,
            }));
            scored.sort((a, b) => b.rem - a.rem);
            const topRem = scored[0].rem;
            const tied = scored.filter((item) => item.rem === topRem);
            chosen = tied[this.roundRobinIdx % tied.length].slot;
            this.roundRobinIdx = (this.roundRobinIdx + 1) % 1_000_000;
          }
        } else {
          // Multiple browsers allowed: prefer the least-loaded healthy slot (requests already routed
          // there count, so simultaneous requests spread across accounts), then highest 5h quota.
          const scored = candidates.map((s) => ({
            slot: s,
            busy: slotLoad(s),
            stalls: recentStalls(s),
            rem: s.catalogCache?.quota?.fiveHour?.remaining ?? 1,
          }));
          scored.sort((a, b) => a.busy - b.busy || a.stalls - b.stalls || b.rem - a.rem);
          const top = scored[0];
          const tied = scored.filter((item) => item.busy === top.busy && item.stalls === top.stalls && item.rem === top.rem);
          chosen = tied[this.roundRobinIdx % tied.length].slot;
          this.roundRobinIdx = (this.roundRobinIdx + 1) % 1_000_000;
        }
      }
    }

    chosen.lastUsedAt = Date.now();
    chosen.inflight = (Number(chosen.inflight) || 0) + 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      chosen.inflight = Math.max(0, (Number(chosen.inflight) || 1) - 1);
    };
    try {
      await this.enforceMaxActiveBrowsers(chosen);
    } catch (err) {
      release();
      throw err;
    }
    return { slot: chosen, cleanModel, release };
  }

  async listAccountsSummary() {
    const out = [];
    for (const slot of this.slots.values()) {
      const session = readJsonSafe(slot.config.sessionFile);
      const cat = slot.catalogCache;
      const unlocked = (cat?.models || []).filter((m) => m.unlocked !== false);
      const usage = slot.usageTracker.getSummary();
      out.push({
        accountId: slot.accountId,
        email: maskEmail(session?.email || cat?.email || null),
        authenticated: Boolean(session?.cookies?.length) && !slot.signedOutAt,
        signedOut: Boolean(slot.signedOutAt),
        sessionUpdatedAt: session?.updatedAt || null,
        tier: cat?.tier || usage.tier || null,
        engineRunning: Boolean(slot.engine?.started),
        unlockedModelsCount: unlocked.length,
        quota: cat?.quota || usage.latestQuota || null,
        usageTotals: usage.totals,
      });
    }
    return out;
  }

  /** Pool-wide view: per-account quota plus the summed windows (used by /health and /v1/quota). */
  pooledStatus() {
    return describePool(this.getAllSlots());
  }

  async closeAll() {
    for (const slot of this.slots.values()) {
      await slot.engine?.close?.().catch(() => {});
    }
  }
}
