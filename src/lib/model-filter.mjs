export function parseSelectionList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
  const changed = missingInConfig.length > 0 || extraInConfig.length > 0;

  return {
    changed,
    missingInConfig,
    extraInConfig,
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
  return parts.join('; ');
}
