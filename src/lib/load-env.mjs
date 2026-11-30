import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultConfigDir } from './env.mjs';

export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(' #');
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

export function loadEnvFiles(env = process.env) {
  const configDir = defaultConfigDir(env);
  const candidates = [path.join(configDir, 'env')];
  if (env.GEMINI_WEB_LOAD_CWD_ENV === '1') {
    candidates.push(path.resolve('.env'));
  }

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = parseEnvFile(readFileSync(filePath, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        if (env[k] === undefined) {
          env[k] = v;
        }
      }
    } catch {
      // Ignore unreadable env file during startup
    }
  }
}

if (!process.env.NODE_TEST_CONTEXT) {
  loadEnvFiles();
}
