import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function parseSelectionList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseNumbers(input, max) {
  const clean = String(input || '').trim();
  if (!clean) return null;
  const picked = new Set();
  for (const part of clean.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > max || start > end) {
        return null;
      }
      for (let i = start; i <= end; i++) picked.add(i - 1);
      continue;
    }
    if (!/^\d+$/.test(token)) return null;
    const num = Number(token);
    if (num < 1 || num > max) return null;
    picked.add(num - 1);
  }
  return picked.size > 0 ? [...picked].sort((a, b) => a - b) : null;
}

export function resolveVisibleModels(catalogModels = [], config = {}, env = process.env) {
  const unlocked = (catalogModels || []).filter((m) => m.unlocked !== false);
  const envSpec = String(env?.GEMINI_WEB_MODELS || '').trim();
  if (envSpec) {
    const lower = envSpec.toLowerCase();
    if (lower === 'none') return [];
    if (lower === 'all') return unlocked;
    if (lower === 'thinking') {
      return unlocked.filter((m) => (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0) || m.id.endsWith('-high'));
    }
    if (lower === 'fast') {
      return unlocked.filter((m) => m.id === 'gemini-4-auto' || m.id === 'gemini-4-hydrogen' || m.id.includes('flash') || m.id.endsWith('-low'));
    }
    return filterModels(unlocked, parseSelectionList(envSpec));
  }
  if (config?.configDir) {
    const legacyPath = path.join(config.configDir, 'selected-models.json');
    if (existsSync(legacyPath)) {
      try {
        const list = parseSelectionList(JSON.parse(readFileSync(legacyPath, 'utf8')));
        if (list.length > 0) return filterModels(unlocked, list);
      } catch {
        // Ignore corrupt legacy filter file
      }
    }
  }
  return unlocked;
}

export function filterModels(models = [], selectedIds = []) {
  const unlocked = models.filter((m) => m.unlocked !== false);
  const selected = parseSelectionList(selectedIds);
  if (selected.length === 0) return unlocked;

  const wanted = new Set(selected.map((s) => s.toLowerCase()));
  return unlocked.filter(
    (m) =>
      wanted.has(m.id.toLowerCase()) ||
      m.aliases?.some((a) => wanted.has(a.toLowerCase())),
  );
}

export function configDrift(catalog, openCodeConfig, providerID = 'gemini-web') {
  const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
  const catalogIds = new Set(unlocked.map((m) => m.id));
  const configuredModels = openCodeConfig?.provider?.[providerID]?.models || {};
  const configuredIds = new Set(Object.keys(configuredModels));

  const missingInConfig = [...catalogIds].filter((id) => !configuredIds.has(id));
  const extraInConfig = [...configuredIds].filter((id) => !catalogIds.has(id));
  const missingVariants = unlocked.filter(
    (m) =>
      Array.isArray(m.thinkingLevels) &&
      m.thinkingLevels.length > 0 &&
      configuredModels[m.id] &&
      !configuredModels[m.id].variants,
  ).length;
  const changed = missingInConfig.length > 0 || extraInConfig.length > 0 || missingVariants > 0;

  return {
    changed,
    missingInConfig,
    extraInConfig,
    missingVariants,
    catalogCount: catalogIds.size,
    configuredCount: configuredIds.size,
  };
}

export function describeDrift(drift) {
  if (!drift?.changed) {
    return `OpenCode config is in sync (${drift?.configuredCount ?? 0} models).`;
  }
  const parts = [];
  if (drift.missingInConfig.length > 0) {
    parts.push(`+${drift.missingInConfig.length} available (${drift.missingInConfig.join(', ')})`);
  }
  if (drift.extraInConfig.length > 0) {
    parts.push(`-${drift.extraInConfig.length} stale (${drift.extraInConfig.join(', ')})`);
  }
  if (drift.missingVariants > 0) {
    parts.push(`${drift.missingVariants} missing reasoning variants`);
  }
  return parts.join('; ');
}
