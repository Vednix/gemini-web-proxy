import { existsSync, readFileSync } from 'node:fs';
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

export function loadConfig(env = process.env) {
  const configDir = defaultConfigDir(env);
  const fileConfig = readJsonSafe(path.join(configDir, 'config.json'), {}) || {};

  const portRaw = env.GEMINI_WEB_PORT ?? fileConfig.port ?? 3458;
  const port = Number(portRaw);
  const timeoutRaw = env.GEMINI_WEB_TIMEOUT_MS ?? fileConfig.requestTimeoutMs ?? 300000;

  return {
    configDir,
    host: String(env.GEMINI_WEB_HOST ?? fileConfig.host ?? '127.0.0.1'),
    port: Number.isFinite(port) && port > 0 ? port : 3458,
    providerID: String(env.GEMINI_WEB_PROVIDER_ID ?? fileConfig.providerID ?? 'gemini-web'),
    providerName: String(env.GEMINI_WEB_PROVIDER_NAME ?? fileConfig.providerName ?? 'Gemini Web'),
    apiKey: String(env.GEMINI_WEB_API_KEY ?? fileConfig.apiKey ?? ''),
    sessionFile: path.resolve(expandHome(env.GEMINI_WEB_SESSION_FILE || fileConfig.sessionFile || path.join(configDir, 'session.json'))),
    modelsCacheFile: path.resolve(expandHome(env.GEMINI_WEB_MODELS_CACHE || fileConfig.modelsCacheFile || path.join(configDir, 'models-cache.json'))),
    profileDir: path.resolve(expandHome(env.GEMINI_WEB_PROFILE_DIR || fileConfig.profileDir || path.join(configDir, 'browser-profile'))),
    systemPromptFile: path.resolve(expandHome(env.GEMINI_WEB_SYSTEM_PROMPT_FILE || fileConfig.systemPromptFile || path.join(configDir, 'system-prompt.txt'))),
    mediaDir: path.resolve(expandHome(env.GEMINI_WEB_MEDIA_DIR || fileConfig.mediaDir || path.join(configDir, 'media'))),
    openCodeConfigPath: defaultOpenCodeConfigPath(env),
    authJsonPath: defaultAuthJsonPath(env),
    chromePath: String(env.GEMINI_WEB_CHROME_PATH ?? fileConfig.chromePath ?? ''),
    headless: (env.GEMINI_WEB_HEADLESS ?? (fileConfig.headless === false ? '0' : '1')) !== '0',
    temporaryChat: (env.GEMINI_WEB_TEMP_CHAT ?? (fileConfig.temporaryChat === false ? '0' : '1')) !== '0',
    requestTimeoutMs: Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0 ? Number(timeoutRaw) : 300000,
    debug: env.GEMINI_WEB_DEBUG === '1' || fileConfig.debug === true,
  };
}
