import { BrowserEngine } from './browser-engine.mjs';
import {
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

export class AccountPool {
  constructor(baseConfig, options = {}) {
    this.baseConfig = baseConfig;
    this.log = options.logger || createLogger('account-pool', baseConfig?.debug);
    this.maxActiveBrowsers = Number(options.maxActiveBrowsers ?? baseConfig.maxActiveBrowsers ?? 2) || 2;
    this.strategy = options.strategy || baseConfig?.accountStrategy || 'quota-aware';
    const requestedIds = options.accountIds?.length
      ? options.accountIds
      : baseConfig.accountsList?.length
        ? baseConfig.accountsList
        : [baseConfig.accountId || 'default'];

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
            const session = readJsonSafe(acctConfig.sessionFile);
            if (!session?.cookies?.length) {
              throw new Error(
                `No saved Gemini session for account "${accountId}" at ${acctConfig.sessionFile}. Run \`gemini-web-login --account ${accountId}\`.`,
              );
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
      (s) => s !== targetSlot && s.engine?.started && !s.engine?.activeTurn,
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
        const authenticated = all.filter((s) => Boolean(readJsonSafe(s.config.sessionFile)?.cookies?.length));
        const pool = authenticated.length > 0 ? authenticated : all;
        const hasQuota = (s) => (s.catalogCache?.quota?.fiveHour?.remaining ?? 1) > 0;
        const healthy = pool.filter(hasQuota);
        const candidates = healthy.length > 0 ? healthy : pool;

        if (this.strategy === 'manual') {
          chosen = pool[0];
        } else if (this.strategy === 'round-robin') {
          if (this.maxActiveBrowsers > 1) {
            const idle = candidates.filter((s) => !s.engine?.activeTurn);
            const rrPool = idle.length > 0 ? idle : candidates;
            chosen = rrPool[this.roundRobinIdx % rrPool.length];
          } else {
            chosen = candidates[this.roundRobinIdx % candidates.length];
          }
          this.roundRobinIdx = (this.roundRobinIdx + 1) % 1_000_000;
        } else if (this.maxActiveBrowsers <= 1) {
          // On a single-browser budget, stick to the already warm & idle healthy account to avoid cold-starting Chrome
          const warmIdle = candidates.find((s) => s.engine?.started && !s.engine?.activeTurn);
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
          // Multiple browsers allowed: prefer idle healthy slots first, then highest remaining 5h quota
          const scored = candidates.map((s) => ({
            slot: s,
            busy: s.engine?.activeTurn ? 1 : 0,
            rem: s.catalogCache?.quota?.fiveHour?.remaining ?? 1,
          }));
          scored.sort((a, b) => a.busy - b.busy || b.rem - a.rem);
          const topBusy = scored[0].busy;
          const topRem = scored[0].rem;
          const tied = scored.filter((item) => item.busy === topBusy && item.rem === topRem);
          chosen = tied[this.roundRobinIdx % tied.length].slot;
          this.roundRobinIdx = (this.roundRobinIdx + 1) % 1_000_000;
        }
      }
    }

    chosen.lastUsedAt = Date.now();
    await this.enforceMaxActiveBrowsers(chosen);
    return { slot: chosen, cleanModel };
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
        authenticated: Boolean(session?.cookies?.length),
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

  async closeAll() {
    for (const slot of this.slots.values()) {
      await slot.engine?.close?.().catch(() => {});
    }
  }
}
