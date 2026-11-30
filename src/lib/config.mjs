import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

export const LOG_LEVELS = ['standard', 'full', 'errors', 'off'];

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

export function loadConfig(env = process.env, overrides = {}) {
  const configDir = defaultConfigDir(env);
  const fileConfig = readJsonSafe(path.join(configDir, 'config.json'), {}) || {};

  const accountId = sanitizeAccountId(
    overrides.account ?? env.GEMINI_WEB_ACCOUNT ?? fileConfig.account ?? 'default',
  );
  const scoped = resolveAccountPaths(configDir, accountId);

  const portRaw = overrides.port ?? env.GEMINI_WEB_PORT ?? fileConfig.port ?? 4458;
  const port = Number(portRaw);
  const timeoutRaw = env.GEMINI_WEB_TIMEOUT_MS ?? fileConfig.requestTimeoutMs ?? 300000;
  const maxBrowsersRaw =
    overrides.maxActiveBrowsers ??
    env.GEMINI_WEB_MAX_ACTIVE_BROWSERS ??
    fileConfig.maxActiveBrowsers ??
    2;
  const idleMsRaw = env.GEMINI_WEB_BROWSER_IDLE_MS ?? fileConfig.browserIdleMs ?? 600000;

  const rawAccounts = overrides.accounts ?? env.GEMINI_WEB_ACCOUNTS ?? fileConfig.accounts ?? '';
  const accountsList = Array.isArray(rawAccounts)
    ? rawAccounts.map(sanitizeAccountId)
    : String(rawAccounts)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(sanitizeAccountId);

  const isDefault = accountId === 'default';

  return {
    configDir,
    accountId,
    accountDir: scoped.accountDir,
    accountsList,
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
    temporaryChat: (env.GEMINI_WEB_TEMP_CHAT ?? (fileConfig.temporaryChat === false ? '0' : '1')) !== '0',
    requestTimeoutMs: Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0 ? Number(timeoutRaw) : 300000,
    maxActiveBrowsers: Number.isFinite(Number(maxBrowsersRaw)) && Number(maxBrowsersRaw) > 0 ? Number(maxBrowsersRaw) : 2,
    browserIdleMs: Number.isFinite(Number(idleMsRaw)) && Number(idleMsRaw) >= 0 ? Number(idleMsRaw) : 600000,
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
  if (env?.GEMINI_WEB_EXPOSE_EMAIL === '1') return str;
  const at = str.indexOf('@');
  if (at <= 0) return '***';
  const local = str.slice(0, at);
  const domain = str.slice(at + 1);
  const prefix = local.length > 3 ? local.slice(0, 2) : local.slice(0, 1);
  return `${prefix}***@${domain}`;
}
