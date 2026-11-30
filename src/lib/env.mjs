import crypto from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function defaultConfigDir(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env.GEMINI_WEB_CONFIG_DIR) {
    return path.resolve(expandHome(env.GEMINI_WEB_CONFIG_DIR));
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'gemini-web-proxy');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'gemini-web-proxy');
}

export function defaultOpenCodeConfigPath(env = process.env, homeDir = os.homedir()) {
  if (env.OPENCODE_CONFIG) {
    return path.resolve(expandHome(env.OPENCODE_CONFIG));
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'opencode', 'opencode.json');
}

export function defaultAuthJsonPath(env = process.env, homeDir = os.homedir()) {
  const xdgData = env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
  return path.join(xdgData, 'opencode', 'auth.json');
}

export function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on platforms where POSIX modes are no-ops
  }
  return dirPath;
}

export function writeSecretFile(filePath, content) {
  ensurePrivateDir(path.dirname(filePath));
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where POSIX modes are no-ops
  }
  return filePath;
}

export function writeSecretJson(filePath, data) {
  return writeSecretFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function envFilePath(env = process.env) {
  return path.join(defaultConfigDir(env), 'env');
}

export function generateApiKey() {
  return `gw-${crypto.randomBytes(24).toString('base64url')}`;
}

export function writeEnvValues(updates = {}, filePath = envFilePath()) {
  const existingLines = existsSync(filePath)
    ? readFileSync(filePath, 'utf8').split(/\r?\n/)
    : ['# gemini-web-proxy settings'];

  const pending = new Map(Object.entries(updates));
  const nextLines = [];

  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (trimmed) nextLines.push(rawLine);
      continue;
    }
    const clean = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = clean.indexOf('=');
    if (eq <= 0) {
      nextLines.push(rawLine);
      continue;
    }
    const key = clean.slice(0, eq).trim();
    if (!pending.has(key)) {
      nextLines.push(rawLine);
      continue;
    }
    const nextVal = pending.get(key);
    pending.delete(key);
    if (nextVal !== null && nextVal !== undefined) {
      nextLines.push(`${key}=${nextVal}`);
    }
  }

  for (const [key, val] of pending.entries()) {
    if (val !== null && val !== undefined) {
      nextLines.push(`${key}=${val}`);
    }
  }

  ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${nextLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where POSIX modes are no-ops
  }
  return filePath;
}
