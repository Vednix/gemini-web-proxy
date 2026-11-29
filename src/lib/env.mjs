import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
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
