import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultAuthJsonPath, defaultConfigDir, defaultOpenCodeConfigPath, expandHome } from './env.mjs';

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function sanitizeAccountId(raw = 'default') {
  const clean = String(raw || 'default')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return clean || 'default';
}

export function parseCliOverrides(argv = process.argv.slice(2)) {
  const out = {};
  const take = (flag) => {
    const idx = argv.indexOf(flag);
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    return eq ? eq.slice(flag.length + 1) : null;
  };

  const account = take('--account');
  if (account) out.account = account;
  const accounts = take('--accounts');
  if (accounts) out.accounts = accounts;
  const port = take('--port');
  if (port) out.port = Number(port);
  const host = take('--host');
  if (host) out.host = host;
  const maxActiveBrowsers = take('--max-active-browsers');
  if (maxActiveBrowsers) out.maxActiveBrowsers = Number(maxActiveBrowsers);
  const strategy = take('--strategy');
  if (strategy) out.accountStrategy = strategy;
  const providerID = take('--provider-id');
  if (providerID) out.providerID = providerID;

  return out;
}

export function resolveAccountPaths(configDir, accountId = 'default') {
  const id = sanitizeAccountId(accountId);
  const accountDir = id === 'default' ? configDir : path.join(configDir, 'accounts', id);
  return {
    accountId: id,
    accountDir,
    sessionFile: path.join(accountDir, 'session.json'),
    modelsCacheFile: path.join(accountDir, 'models-cache.json'),
    profileDir: path.join(accountDir, 'browser-profile'),
    usageFile: path.join(accountDir, 'usage.json'),
  };
}

export function listConfiguredAccountIds(configDir) {
  const ids = [];
  const defaultPaths = resolveAccountPaths(configDir, 'default');
  if (
    existsSync(defaultPaths.sessionFile) ||
    existsSync(defaultPaths.profileDir) ||
    existsSync(defaultPaths.modelsCacheFile)
  ) {
    ids.push('default');
  }

  const accountsRoot = path.join(configDir, 'accounts');
  if (existsSync(accountsRoot)) {
    for (const entry of readdirSync(accountsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const clean = sanitizeAccountId(entry.name);
        if (!ids.includes(clean)) ids.push(clean);
      }
    }
  }

  return ids.length > 0 ? ids : ['default'];
}

/**
 * Accounts that have a saved Google session (cookies) on disk, "default" first.
 * Used as the pool when GEMINI_WEB_ACCOUNTS is unset, so every signed-in account is served on
 * the one port without extra configuration. Falls back to ["default"].
 */
export function discoverSignedInAccountIds(configDir) {
  const ids = listConfiguredAccountIds(configDir).filter(
    (id) => readJsonSafe(resolveAccountPaths(configDir, id).sessionFile)?.cookies?.length > 0,
  );
  return ids.length > 0 ? ids : ['default'];
}

export const LOG_LEVELS = ['standard', 'full', 'errors', 'off'];

export const DEFAULT_TABS_PER_ACCOUNT = 2;
export const MAX_TABS_PER_ACCOUNT = 6;
/** Approximate RAM of one warm headless Chrome with one Gemini tab, and of each extra tab. */
export const CHROME_BASE_GB = 1.05;
export const EXTRA_TAB_GB = 0.3;

export function clampTabsPerAccount(raw, fallback = DEFAULT_TABS_PER_ACCOUNT) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(MAX_TABS_PER_ACCOUNT, n);
}

/** Default tabs per account when none is configured: 1 on machines under 4 GB RAM (each extra tab ~0.3 GB). */
export function recommendTabsPerAccount(totalMemBytes = os.totalmem()) {
  return (Number(totalMemBytes) || 0) / 1073741824 < 4 ? 1 : DEFAULT_TABS_PER_ACCOUNT;
}

export function logLevelFrom(env = process.env) {
  const level = String(env?.GEMINI_WEB_LOG_LEVEL ?? '').trim().toLowerCase();
  if (LOG_LEVELS.includes(level)) return level;
  if (/^(0|off|false|no)$/i.test(String(env?.GEMINI_WEB_LOG ?? '').trim())) return 'off';
  if (/^(1|true|on|yes)$/i.test(String(env?.GEMINI_WEB_LOG_CONTENT ?? '').trim())) return 'full';
  return 'standard';
}

function readConfiguredApiKey(env, fileConfig) {
  if (env.GEMINI_WEB_API_KEY?.trim()) return env.GEMINI_WEB_API_KEY.trim();
  if (env.GEMINI_WEB_API_KEY_FILE) {
    try {
      return readFileSync(expandHome(env.GEMINI_WEB_API_KEY_FILE), 'utf8').split(/\r?\n/)[0].trim() || '';
    } catch (err) {
      throw new Error(`GEMINI_WEB_API_KEY_FILE: ${err.message}`);
    }
  }
  return String(fileConfig.apiKey ?? '');
}

/** GEMINI_WEB_ATTESTATION: auto (default) | on | off. */
export function parseAttestationMode(value) {
  const v = String(value ?? 'auto').trim().toLowerCase();
  if (/^(0|off|false|no|none)$/.test(v)) return 'off';
  if (/^(1|on|true|yes|all)$/.test(v)) return 'on';
  return 'auto';
}

export function loadConfig(env = process.env, overrides = {}) {
  const configDir = defaultConfigDir(env);
  const fileConfig = readJsonSafe(path.join(configDir, 'config.json'), {}) || {};

  const explicitAccount = overrides.account ?? env.GEMINI_WEB_ACCOUNT ?? fileConfig.account ?? null;
  const accountId = sanitizeAccountId(explicitAccount ?? 'default');
  const scoped = resolveAccountPaths(configDir, accountId);

  const portRaw = overrides.port ?? env.GEMINI_WEB_PORT ?? fileConfig.port ?? 4458;
  const port = Number(portRaw);
  const timeoutRaw = env.GEMINI_WEB_TIMEOUT_MS ?? fileConfig.requestTimeoutMs ?? 300000;
  const maxTurnRaw = env.GEMINI_WEB_MAX_TURN_MS ?? fileConfig.maxTurnMs ?? 1800000;
  const firstFrameRaw = env.GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS ?? fileConfig.firstFrameTimeoutMs ?? 90000;
  const stallFallbackRaw = String(
    env.GEMINI_WEB_STALL_FALLBACK ?? fileConfig.stallFallback ?? 'gemini-4-hydrogen',
  ).trim();
  // Unset browser/tab limits follow the machine's RAM: a 2 GB VM gets 1 browser with 1 tab
  // (two warm Chromes there run out of memory); explicit settings always win.
  const totalMem = overrides.totalMemBytes ?? os.totalmem();
  const defaultMaxBrowsers = Math.min(2, recommendMaxActiveBrowsers(totalMem));
  const defaultTabs = recommendTabsPerAccount(totalMem);
  const maxBrowsersRaw =
    overrides.maxActiveBrowsers ??
    env.GEMINI_WEB_MAX_ACTIVE_BROWSERS ??
    fileConfig.maxActiveBrowsers ??
    defaultMaxBrowsers;
  const idleMsRaw = env.GEMINI_WEB_BROWSER_IDLE_MS ?? fileConfig.browserIdleMs ?? 600000;
  const tabsRaw = env.GEMINI_WEB_TABS_PER_ACCOUNT ?? fileConfig.tabsPerAccount ?? defaultTabs;

  const rawAccounts = overrides.accounts ?? env.GEMINI_WEB_ACCOUNTS ?? fileConfig.accounts ?? '';
  const accountsList = Array.isArray(rawAccounts)
    ? rawAccounts.map(sanitizeAccountId)
    : String(rawAccounts)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(sanitizeAccountId);

  const rawStrategy = String(
    overrides.accountStrategy ?? env.GEMINI_WEB_ACCOUNT_STRATEGY ?? fileConfig.accountStrategy ?? 'quota-aware',
  )
    .trim()
    .toLowerCase();
  const accountStrategy = ['quota-aware', 'round-robin', 'manual'].includes(rawStrategy) ? rawStrategy : 'quota-aware';

  const isDefault = accountId === 'default';

  return {
    configDir,
    accountId,
    // true when --account / GEMINI_WEB_ACCOUNT pinned one account: the proxy then serves only it.
    accountExplicit: Boolean(explicitAccount && String(explicitAccount).trim()),
    accountDir: scoped.accountDir,
    accountsList,
    accountStrategy,
    host: String(overrides.host ?? env.GEMINI_WEB_HOST ?? fileConfig.host ?? '127.0.0.1'),
    port: Number.isFinite(port) && port > 0 ? port : 4458,
    providerID: String(overrides.providerID ?? env.GEMINI_WEB_PROVIDER_ID ?? fileConfig.providerID ?? 'gemini-web'),
    providerName: String(env.GEMINI_WEB_PROVIDER_NAME ?? fileConfig.providerName ?? 'Gemini Web'),
    apiKey: readConfiguredApiKey(env, fileConfig),
    logLevel: logLevelFrom(env),
    logContent: logLevelFrom(env) === 'full',
    sessionFile: path.resolve(
      expandHome((isDefault && (env.GEMINI_WEB_SESSION_FILE || fileConfig.sessionFile)) || scoped.sessionFile),
    ),
    modelsCacheFile: path.resolve(
      expandHome((isDefault && (env.GEMINI_WEB_MODELS_CACHE || fileConfig.modelsCacheFile)) || scoped.modelsCacheFile),
    ),
    profileDir: path.resolve(
      expandHome((isDefault && (env.GEMINI_WEB_PROFILE_DIR || fileConfig.profileDir)) || scoped.profileDir),
    ),
    usageFile: path.resolve(
      expandHome((isDefault && (env.GEMINI_WEB_USAGE_FILE || fileConfig.usageFile)) || scoped.usageFile),
    ),
    systemPromptFile: path.resolve(
      expandHome(env.GEMINI_WEB_SYSTEM_PROMPT_FILE || fileConfig.systemPromptFile || path.join(configDir, 'system-prompt.txt')),
    ),
    openCodeConfigPath: defaultOpenCodeConfigPath(env),
    authJsonPath: defaultAuthJsonPath(env),
    chromePath: String(env.GEMINI_WEB_CHROME_PATH ?? fileConfig.chromePath ?? ''),
    headless: (env.GEMINI_WEB_HEADLESS ?? (fileConfig.headless === false ? '0' : '1')) !== '0',
    // Hide automation tells from Gemini (navigator.webdriver, "HeadlessChrome" UA, 800x600 screen).
    stealth: (env.GEMINI_WEB_STEALTH ?? (fileConfig.stealth === false ? '0' : '1')) !== '0',
    temporaryChat: (env.GEMINI_WEB_TEMP_CHAT ?? (fileConfig.temporaryChat === false ? '0' : '1')) !== '0',
    requestTimeoutMs: Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0 ? Number(timeoutRaw) : 300000,
    // requestTimeoutMs restarts on every new piece of output; maxTurnMs caps the whole turn.
    // How a turn reaches Gemini: "page" drives the Gemini page (types, clicks Send, reads the
    // page's stream); "http" sends the request itself (docs/HTTP-TRANSPORT.md).
    transport: /^http$/i.test(String(env.GEMINI_WEB_TRANSPORT ?? fileConfig.transport ?? 'page')) ? 'http' : 'page',
    // BotGuard attestation for HTTP turns, from the signed-in page (needs Chromium):
    // "auto" only for the models Google gates on it (Neon), "on" for every turn, "off" never.
    attestation: parseAttestationMode(env.GEMINI_WEB_ATTESTATION ?? fileConfig.attestation),
    // Network client for HTTP turns: "https" (Node) or "cycletls" (Chrome TLS fingerprint, optional package).
    httpClient: /^cycletls$/i.test(String(env.GEMINI_WEB_HTTP_CLIENT ?? fileConfig.httpClient ?? 'https')) ? 'cycletls' : 'https',
    // Silence after part of an answer that ends the turn as cut at the length limit.
    outputIdleMs: Number(env.GEMINI_WEB_OUTPUT_IDLE_MS ?? fileConfig.outputIdleMs) > 0 ? Number(env.GEMINI_WEB_OUTPUT_IDLE_MS ?? fileConfig.outputIdleMs) : 120000,
    maxTurnMs: Number.isFinite(Number(maxTurnRaw)) && Number(maxTurnRaw) > 0 ? Number(maxTurnRaw) : 1800000,
    // Cancel a turn when Gemini has not streamed a single frame (cid/rid/text) within this window.
    // 0 disables the watchdog (only requestTimeoutMs applies).
    firstFrameTimeoutMs:
      Number.isFinite(Number(firstFrameRaw)) && Number(firstFrameRaw) >= 0 ? Number(firstFrameRaw) : 90000,
    // Model retried once when the requested model never starts answering ("off" disables).
    stallFallback: /^(0|off|none|false|no)$/i.test(stallFallbackRaw) ? '' : stallFallbackRaw,
    maxActiveBrowsers:
      Number.isFinite(Number(maxBrowsersRaw)) && Number(maxBrowsersRaw) > 0 ? Number(maxBrowsersRaw) : defaultMaxBrowsers,
    browserIdleMs: Number.isFinite(Number(idleMsRaw)) && Number(idleMsRaw) >= 0 ? Number(idleMsRaw) : 600000,
    // Pause Gemini's decorative infinite animations (a CPU core per idle tab without a GPU).
    pauseAnimations: (env.GEMINI_WEB_PAUSE_ANIMATIONS ?? (fileConfig.pauseAnimations === false ? '0' : '1')) !== '0',
    // Gemini's chat box keeps at most 32,000 characters and silently drops the rest; longer prompts
    // are sent as an attached text file (see overflowPromptToFile in browser-engine.mjs).
    inlinePromptMax: Math.min(31000, Math.max(4000, Number(env.GEMINI_WEB_INLINE_PROMPT_MAX ?? fileConfig.inlinePromptMax ?? 30000) || 30000)),
    // Gemini tabs per account inside one Chromium: turns for the same account run in parallel up to this.
    tabsPerAccount: clampTabsPerAccount(tabsRaw, defaultTabs),
    debug: env.GEMINI_WEB_DEBUG === '1' || fileConfig.debug === true,
  };
}

export function resolveAccountConfig(baseConfig, accountId) {
  const scoped = resolveAccountPaths(baseConfig.configDir, accountId);
  return {
    ...baseConfig,
    accountId: scoped.accountId,
    accountDir: scoped.accountDir,
    sessionFile: scoped.sessionFile,
    modelsCacheFile: scoped.modelsCacheFile,
    profileDir: scoped.profileDir,
    usageFile: scoped.usageFile,
  };
}

export function maskEmail(raw, env = process.env) {
  const str = String(raw || '').trim();
  if (!str) return null;
  const exposeRaw = String(env?.GEMINI_WEB_EXPOSE_EMAIL ?? '1').trim().toLowerCase();
  if (!['0', 'false', 'off', 'no'].includes(exposeRaw)) return str;
  const at = str.indexOf('@');
  if (at <= 0) return '***';
  const local = str.slice(0, at);
  const domain = str.slice(at + 1);
  const prefix = local.length > 3 ? local.slice(0, 2) : local.slice(0, 1);
  return `${prefix}***@${domain}`;
}

export function recommendMaxActiveBrowsers(totalMemBytes = os.totalmem()) {
  const gb = (Number(totalMemBytes) || 0) / 1073741824;
  if (gb < 5.5) return 1;
  if (gb < 10) return 2;
  if (gb < 18) return 3;
  if (gb < 30) return 4;
  if (gb < 48) return 6;
  return 8;
}

export function evaluateHardwareSizing({
  totalMemBytes = os.totalmem(),
  maxActiveBrowsers = 1,
  pooledCount = 1,
  tabsPerAccount = 1,
} = {}) {
  const ramGb = (Number(totalMemBytes) || 0) / 1073741824;
  const recommendedMax = recommendMaxActiveBrowsers(totalMemBytes);
  const configuredMax = Math.max(1, Number(maxActiveBrowsers) || 1);
  const tabs = Math.max(1, Math.min(MAX_TABS_PER_ACCOUNT, Math.floor(Number(tabsPerAccount)) || 1));
  const perBrowserGb = CHROME_BASE_GB + (tabs - 1) * EXTRA_TAB_GB;
  const effectiveWarm = Math.max(1, Math.min(configuredMax, Math.max(1, Number(pooledCount) || 1)));
  const configuredPeakGb = Number((0.07 + configuredMax * perBrowserGb).toFixed(1));
  const estimatedActiveGb = Number((0.07 + effectiveWarm * perBrowserGb).toFixed(1));

  let level = 'ok';
  let warning = null;
  if (ramGb > 0 && ramGb < 1.8) {
    level = 'critical';
    warning = `Low-end machine detected (${ramGb.toFixed(1)} GB RAM): headless Chrome needs ~0.9-1.2 GB RAM (+ swap). Even 1 active browser may be unstable or crash (OOM).`;
  } else if (ramGb > 0 && ramGb < 2.6) {
    level = 'tight';
    warning = `Limited RAM detected (${ramGb.toFixed(1)} GB RAM): keep max-active-browsers=1 and ensure >= 2 GB swap on Linux.`;
  } else if (
    (effectiveWarm > 1 && estimatedActiveGb > ramGb * 0.72) ||
    (configuredMax > 1 && configuredPeakGb > ramGb * 0.75)
  ) {
    level = 'overallocated';
    warning = `max-active-browsers=${configuredMax} (~${configuredPeakGb} GB ceiling) exceeds safe headroom for ${ramGb.toFixed(1)} GB RAM; lower max-active-browsers in option 4.`;
  }

  return {
    ramGb: Number(ramGb.toFixed(1)),
    tabsPerAccount: tabs,
    perBrowserGb: Number(perBrowserGb.toFixed(2)),
    recommendedMax,
    configuredMax,
    effectiveWarm,
    configuredPeakGb,
    estimatedActiveGb,
    level,
    warning,
  };
}
