export const THINKING_LEVELS = Object.freeze({
  low: { code: 1, label: 'Low', slug: 'low' },
  medium: { code: 4, label: 'Medium', slug: 'medium' },
  high: { code: 2, label: 'High', slug: 'high' },
});

export const THINKING_CODE_TO_KEY = Object.freeze({
  1: 'low',
  4: 'medium',
  2: 'high',
});

// window: the context Gemini Web really reads, measured 2026-12-01 (docs/MODELS.md): a request
// longer than the 32,000-character chat box travels as an attached file, and Gemini reads an
// attached file whole only up to about 100k tokens; above that it searches it (finds a code word
// or a record anywhere, but cannot reason over the whole). outputLimit: a fifth of the window
// (clients compact at window - output); Gemini cut single answers at ~24k characters on the new
// UI and ~65k on the old one.
export const KNOWN_MODELS_FALLBACK = [
  {
    modelId: '8c46e95b1a07cecc',
    modelNumber: 6,
    label: 'Auto',
    slugBase: 'gemini-4-auto',
    aliases: ['auto', 'gemini-auto', '4-auto'],
    supportsThinking: false,
    defaultThinkingCode: null,
    contextWindow: 1_000_000,
    window: 100_000,
    outputLimit: 20_000,
  },
  {
    modelId: '56fdd199312815e2',
    modelNumber: 1,
    label: '4 Hydrogen',
    slugBase: 'gemini-4-hydrogen',
    aliases: ['4-hydrogen', 'hydrogen', '4 hydrogen'],
    supportsThinking: true,
    defaultThinkingCode: 4,
    contextWindow: 1_000_000,
    window: 100_000,
    outputLimit: 20_000,
  },
  {
    modelId: 'e6fa609c3fa255c0',
    modelNumber: 3,
    label: '4 Neon',
    slugBase: 'gemini-4-neon',
    aliases: ['4-neon', 'neon', '4 neon', 'neon pro'],
    supportsThinking: true,
    defaultThinkingCode: 4,
    contextWindow: 1_000_000,
    window: 100_000,
    outputLimit: 20_000,
  },
  {
    modelId: '95a4c0abcba24364',
    modelNumber: 8,
    label: 'Carbon',
    slugBase: 'gemini-4-carbon',
    aliases: ['carbon', '4-carbon', '4 carbon'],
    supportsThinking: true,
    defaultThinkingCode: 4,
    contextWindow: 1_000_000,
    window: 100_000,
    outputLimit: 20_000,
  },
  {
    modelId: 'cf41b0e0dd7d53e5',
    modelNumber: 2,
    label: '3.5 Flash-Lite',
    slugBase: 'gemini-3.5-flash-lite',
    aliases: ['3.5-flash-lite', 'flash-lite'],
    supportsThinking: false,
    defaultThinkingCode: null,
    contextWindow: 128_000,
    window: 105_000,
    outputLimit: 8_192,
  },
];

const HEX_ID_RE = /^[0-9a-f]{16}$/i;

function normalizeSlug(label) {
  const clean = String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!clean) return 'gemini-model';
  if (clean.startsWith('gemini-')) return clean;
  if (clean === 'neon') return 'gemini-4-neon';
  if (clean === 'carbon' || clean === '4-carbon') return 'gemini-4-carbon';
  if (clean === 'auto') return 'gemini-4-auto';
  return `gemini-${clean}`;
}

function collectStrings(node, out = [], depth = 0, maxDepth = 5) {
  if (depth > maxDepth || node == null) return out;
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, out, depth + 1, maxDepth);
  }
  return out;
}

function collectNumbers(node, out = [], depth = 0, maxDepth = 5) {
  if (depth > maxDepth || node == null) return out;
  if (typeof node === 'number' && Number.isInteger(node)) out.push(node);
  else if (Array.isArray(node)) {
    for (const item of node) collectNumbers(item, out, depth + 1, maxDepth);
  }
  return out;
}

export function extractModelEntries(otAQ7b) {
  const rawModelsBlock = Array.isArray(otAQ7b?.[15]) ? otAQ7b[15] : [];
  const discovered = new Map();

  for (const node of rawModelsBlock) {
    if (!Array.isArray(node) || typeof node[0] !== 'string' || !HEX_ID_RE.test(node[0])) {
      continue;
    }

    const modelId = node[0];
    if (discovered.has(modelId)) continue;

    const topLabel = typeof node[1] === 'string' ? node[1].trim() : '';
    const subLabel = typeof node[2] === 'string' ? node[2].trim() : '';
    const known = KNOWN_MODELS_FALLBACK.find((m) => m.modelId === modelId);
    const displayName =
      known?.label ||
      (subLabel && /^4\s+/i.test(subLabel) ? subLabel : topLabel) ||
      modelId;

    const nums = collectNumbers(node.slice(1), [], 0, 4);
    const modelNumber =
      known?.modelNumber ??
      nums.find((n) => n === 1 || n === 3 || n === 6 || n === 8) ??
      null;

    discovered.set(modelId, {
      modelId,
      modelNumber,
      label: displayName,
      rawLabel: topLabel || subLabel || displayName,
      slugBase: known?.slugBase || normalizeSlug(displayName),
      aliases: known?.aliases || [displayName.toLowerCase()],
      rawStrings: [topLabel, subLabel].filter(Boolean),
    });
  }

  return [...discovered.values()];
}

export function extractPolicyInfo(otAQ7b) {
  const rawPolicy = Array.isArray(otAQ7b) ? otAQ7b[24] : null;
  if (!Array.isArray(rawPolicy)) {
    return {
      policyName: null,
      unlockedModelNumbers: null,
      unlockedModelNames: new Set(),
      lockedModelIds: new Set(),
      thinkingCodesByModelNumber: new Map(),
    };
  }

  const policyName = typeof rawPolicy[0] === 'string' ? rawPolicy[0] : null;
  const rows = Array.isArray(rawPolicy[1]) ? rawPolicy[1] : [];

  const unlockedModelNumbers = new Set();
  const unlockedModelNames = new Set();
  const lockedModelIds = new Set();
  const thinkingCodesByModelNumber = new Map();

  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const desc = Array.isArray(row[0]) ? row[0] : null;
    if (!desc) continue;

    const modelNumber = typeof desc[1] === 'number' ? desc[1] : null;
    const disabledFlag = desc[2] === true;
    const nameCandidates = [desc[4], desc[5], desc[6]]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((s) => s.trim().toLowerCase());

    if (modelNumber != null && !disabledFlag) {
      unlockedModelNumbers.add(modelNumber);
    }
    if (!disabledFlag) {
      for (const n of nameCandidates) unlockedModelNames.add(n);
    }

    const thinkingList = Array.isArray(row[1]) ? row[1] : [];
    const codes = new Set();
    for (const t of thinkingList) {
      if (Array.isArray(t) && (t[0] === 1 || t[0] === 4 || t[0] === 2) && t[3] !== true) {
        codes.add(t[0]);
      }
    }
    if (modelNumber != null && codes.size > 0) {
      thinkingCodesByModelNumber.set(modelNumber, codes);
    }
  }

  // Also check explicit "Unlock ..." upsell strings in otAQ7b[15]
  const rawModelsBlock = Array.isArray(otAQ7b?.[15]) ? otAQ7b[15] : [];
  for (const node of rawModelsBlock) {
    if (!Array.isArray(node) || typeof node[0] !== 'string' || !HEX_ID_RE.test(node[0])) continue;
    const strs = collectStrings(node, [], 0, 4);
    if (strs.some((s) => /unlock\s+(carbon|ultra|pro)|subscribe\s+to\s+ultra/i.test(s))) {
      lockedModelIds.add(node[0]);
    }
  }

  return {
    policyName,
    unlockedModelNumbers: unlockedModelNumbers.size > 0 ? unlockedModelNumbers : null,
    unlockedModelNames,
    lockedModelIds,
    thinkingCodesByModelNumber,
  };
}

export function extractMediaTools(otAQ7b) {
  const rawTools = Array.isArray(otAQ7b) ? otAQ7b[19] : null;
  const tools = {
    sources: { enabled: false, toolCode: 1 },
    image: {
      enabled: false,
      toolCode: 14,
      aspectRatios: {
        '1:1': 61,
        '9:16': 59,
        '3:4': 60,
        '4:3': 62,
        '16:9': 63,
      },
      formats: { image: 65, gif: 64 },
    },
    video: {
      enabled: false,
      toolCode: 11,
      aspectRatios: {
        '16:9': 16,
        '9:16': 17,
      },
      formats: { video: 67, gif: 66 },
    },
    music: {
      enabled: false,
      toolCode: 21,
    },
  };

  if (!Array.isArray(rawTools)) return tools;

  const toolStrs = new Set(collectStrings(rawTools, [], 0, 4).map((s) => s.toLowerCase()));
  const toolNums = new Set(collectNumbers(rawTools, [], 0, 4));

  if (toolNums.has(1)) tools.sources.enabled = true;
  if (toolNums.has(14) || [...toolStrs].some((s) => s.includes('image') || s.includes('imagem'))) {
    tools.image.enabled = true;
  }
  if (toolNums.has(11) || [...toolStrs].some((s) => s.includes('video') || s.includes('vídeo'))) {
    tools.video.enabled = true;
  }
  if (toolNums.has(21) || [...toolStrs].some((s) => s.includes('music') || s.includes('música'))) {
    tools.music.enabled = true;
  }

  return tools;
}

export function extractTierLabel(otAQ7b, jSf9Qc, policyInfo) {
  const joined = [
    policyInfo?.policyName || '',
    ...collectStrings(jSf9Qc, [], 0, 5),
  ]
    .join(' ')
    .toLowerCase();

  if (joined.includes('ultra') || policyInfo?.unlockedModelNumbers?.has(8)) {
    return 'Google AI Ultra';
  }
  if (
    joined.includes('neon_pro') ||
    joined.includes('ai_pro') ||
    joined.includes('one_pro') ||
    policyInfo?.unlockedModelNumbers?.has(3)
  ) {
    return 'Google AI Pro';
  }
  if (joined.includes('plus')) return 'Google AI Plus';
  return 'Free / Standard';
}

export function parseQuotaStatus(jSf9Qc) {
  const rows = Array.isArray(jSf9Qc?.[1]) ? jSf9Qc[1] : [];
  if (rows.length === 0) return null;

  const parseWindow = (entry) => {
    if (!Array.isArray(entry)) return null;
    const remaining = typeof entry[0] === 'number' ? entry[0] : null;
    const usedFraction = typeof entry[1] === 'number' ? entry[1] : null;
    const windowCode = typeof entry[2] === 'number' ? entry[2] : null;
    const resetPair = Array.isArray(entry[3]?.[0]) ? entry[3][0] : null;
    const resetSec = typeof resetPair?.[0] === 'number' ? resetPair[0] : null;
    const total = typeof entry[6] === 'number' ? entry[6] : null;
    const remainingPercent =
      remaining != null && total
        ? Math.round((remaining / total) * 1000) / 10
        : usedFraction != null
          ? Math.round((1 - usedFraction) * 1000) / 10
          : null;
    return {
      windowCode,
      remaining,
      total,
      usedFraction,
      remainingPercent,
      resetAt: resetSec ? new Date(resetSec * 1000).toISOString() : null,
    };
  };

  let fiveHour = null;
  let weekly = null;
  for (const row of rows) {
    const parsed = parseWindow(row);
    if (!parsed) continue;
    if (parsed.windowCode === 1) fiveHour = parsed;
    else if (parsed.windowCode === 2) weekly = parsed;
  }

  return fiveHour || weekly
    ? {
        tierCode: typeof jSf9Qc?.[0] === 'number' ? jSf9Qc[0] : null,
        fiveHour,
        weekly,
      }
    : null;
}

export function parseAccountModels(otAQ7b, jSf9Qc = null) {
  const rawEntries = extractModelEntries(otAQ7b);
  const policy = extractPolicyInfo(otAQ7b);
  const tools = extractMediaTools(otAQ7b);
  const tier = extractTierLabel(otAQ7b, jSf9Qc, policy);
  const quota = parseQuotaStatus(jSf9Qc);

  const baseEntries =
    rawEntries.length > 0
      ? rawEntries
      : KNOWN_MODELS_FALLBACK.map((m) => ({
          ...m,
          rawLabel: m.label,
          rawStrings: [],
        }));

  const models = [];

  for (const base of baseEntries) {
    const known = KNOWN_MODELS_FALLBACK.find(
      (k) => k.modelId === base.modelId || k.modelNumber === base.modelNumber,
    );

    let unlocked = true;
    if (policy.lockedModelIds.has(base.modelId)) {
      unlocked = false;
    } else if (policy.unlockedModelNumbers) {
      const numMatch =
        base.modelNumber != null && policy.unlockedModelNumbers.has(base.modelNumber);
      const nameMatch =
        policy.unlockedModelNames.has(base.label.toLowerCase()) ||
        policy.unlockedModelNames.has(String(base.rawLabel || '').toLowerCase());
      unlocked = numMatch || nameMatch;
    }

    const isSingleMode =
      base.modelNumber === 6 ||
      base.modelNumber === 2 ||
      known?.supportsThinking === false ||
      /auto|flash-lite/i.test(base.label);
    if (isSingleMode) {
      const isFlashLite = /flash-lite/i.test(base.label);
      models.push({
        id: base.slugBase,
        name: `Gemini ${base.label}`,
        family: base.label,
        modelId: base.modelId,
        modelNumber: base.modelNumber,
        thinkingLevels: [],
        thinkingCode: null,
        thinkingLabel: null,
        thinkingKey: null,
        unlocked,
        contextWindow: known?.contextWindow || 1_000_000,
        window: known?.window || 100_000,
        outputLimit: known?.outputLimit || 20_000,
        capabilities: {
          reasoning: !isFlashLite,
          vision: true,
          pdf: true,
          tools: true,
          imageGen: tools.image.enabled,
          videoGen: tools.video.enabled,
          musicGen: tools.music.enabled,
        },
        aliases: [...new Set([base.slugBase, base.modelId, ...(base.aliases || [])])],
      });
      continue;
    }

    const detectedCodes = policy.thinkingCodesByModelNumber.get(base.modelNumber);
    const supportedCodes = detectedCodes?.size
      ? [1, 4, 2].filter((c) => detectedCodes.has(c))
      : [1, 4, 2];
    const thinkingLevels = supportedCodes.map((c) => THINKING_CODE_TO_KEY[c]).filter(Boolean);
    const defaultKey = thinkingLevels.includes('medium') ? 'medium' : thinkingLevels[0] || 'medium';
    const defaultInfo = THINKING_LEVELS[defaultKey];
    const familyDisplay = base.label.replace(/^4\s+/i, '');
    const familyLower = familyDisplay.toLowerCase();
    const aliasSet = new Set([
      base.slugBase,
      base.modelId,
      familyLower,
      `4-${familyLower}`,
      ...(base.aliases || []),
    ]);
    for (const lvl of thinkingLevels) {
      aliasSet.add(`${base.slugBase}-${lvl}`);
      aliasSet.add(`${familyLower}-${lvl}`);
      aliasSet.add(`4-${familyLower}-${lvl}`);
      aliasSet.add(`${base.label.toLowerCase()} ${lvl}`);
      aliasSet.add(`${familyLower} ${lvl}`);
    }

    models.push({
      id: base.slugBase,
      name: `Gemini 4 ${familyDisplay}`,
      family: base.label,
      modelId: base.modelId,
      modelNumber: base.modelNumber,
      thinkingLevels,
      thinkingCode: defaultInfo.code,
      thinkingLabel: defaultInfo.label,
      thinkingKey: defaultKey,
      unlocked,
      contextWindow: known?.contextWindow || 1_000_000,
      window: known?.window || 100_000,
      outputLimit: known?.outputLimit || 20_000,
      capabilities: {
        reasoning: true,
        vision: true,
        pdf: true,
        tools: true,
        imageGen: tools.image.enabled,
        videoGen: tools.video.enabled,
        musicGen: tools.music.enabled,
      },
      aliases: [...aliasSet],
    });
  }

  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    tier,
    policyName: policy.policyName,
    quota,
    tools,
    models,
  };
}

export function normalizeCatalogModels(catalog) {
  if (!catalog || !Array.isArray(catalog.models)) return catalog;
  const hasSplit = catalog.models.some((m) => /-(low|medium|high)$/i.test(String(m.id || '')));
  if (catalog.version === 2 && !hasSplit) return catalog;

  const grouped = new Map();
  for (const m of catalog.models) {
    const baseId = String(m.id || '').replace(/-(low|medium|high)$/i, '');
    const key = m.modelId || baseId;
    if (!grouped.has(key)) {
      grouped.set(key, { baseId, entries: [] });
    }
    grouped.get(key).entries.push(m);
  }

  const normalized = [];
  for (const { baseId, entries } of grouped.values()) {
    const first = entries[0];
    const hasMulti = entries.length > 1 || (first.thinkingLevels && first.thinkingLevels.length > 0) || Boolean(first.thinkingKey);
    const levelsSet = new Set();
    for (const e of entries) {
      if (Array.isArray(e.thinkingLevels)) e.thinkingLevels.forEach((l) => levelsSet.add(l));
      if (e.thinkingKey) levelsSet.add(e.thinkingKey);
    }
    const thinkingLevels = hasMulti
      ? ['low', 'medium', 'high'].filter((l) => levelsSet.has(l))
      : [];
    const defaultKey = thinkingLevels.includes('medium') ? 'medium' : thinkingLevels[0] || null;
    const defaultInfo = defaultKey ? THINKING_LEVELS[defaultKey] : null;
    const aliasSet = new Set([baseId]);
    for (const e of entries) {
      aliasSet.add(e.id);
      (e.aliases || []).forEach((a) => aliasSet.add(a));
    }
    const known = KNOWN_MODELS_FALLBACK.find(
      (k) => k.slugBase === baseId || k.modelId === first.modelId || k.modelNumber === first.modelNumber,
    );
    normalized.push({
      ...first,
      id: baseId,
      name: String(first.name || baseId).replace(/\s+\((Low|Medium|High)\)$/i, ''),
      contextWindow: known?.contextWindow || first.contextWindow || 1_000_000,
      window: first.window || known?.window || 100_000,
      outputLimit: known?.outputLimit || first.outputLimit || 20_000,
      thinkingLevels,
      thinkingKey: defaultKey,
      thinkingLabel: defaultInfo?.label || null,
      thinkingCode: defaultInfo?.code || null,
      unlocked: entries.some((e) => e.unlocked !== false),
      aliases: [...aliasSet],
    });
  }

  return {
    ...catalog,
    version: 2,
    models: normalized,
  };
}

export function normalizeReasoningEffort(effort) {
  if (typeof effort === 'number' && Number.isFinite(effort)) {
    if (effort <= 2048) return 'low';
    if (effort <= 12000) return 'medium';
    return 'high';
  }
  const e = String(effort || '').trim().toLowerCase();
  if (!e) return null;
  if (e === 'minimal' || e === 'low' || e === '1') return 'low';
  if (e === 'medium' || e === 'med' || e === '4') return 'medium';
  if (e === 'high' || e === 'max' || e === 'xhigh' || e === '2') return 'high';
  return null;
}

function resolveWithEffort(model, targetEffort) {
  if (!model) return null;
  const levels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels : [];
  if (levels.length === 0) return model;
  const effKey =
    (targetEffort && levels.includes(targetEffort) ? targetEffort : null) ||
    (model.thinkingKey && levels.includes(model.thinkingKey) ? model.thinkingKey : null) ||
    (levels.includes('medium') ? 'medium' : levels[0]);
  const info = THINKING_LEVELS[effKey];
  if (!info) return model;
  return {
    ...model,
    thinkingKey: effKey,
    thinkingLabel: info.label,
    thinkingCode: info.code,
  };
}

export function resolveModelRequest(rawCatalog, requestedModel, body = {}) {
  const catalog = normalizeCatalogModels(rawCatalog);
  const allModels = catalog?.models || [];
  const unlockedModels = allModels.filter((m) => m.unlocked !== false);
  const pool = unlockedModels.length > 0 ? unlockedModels : allModels;

  const query = String(requestedModel || '').trim().toLowerCase();
  const cleanQuery = query.includes('/') ? query.split('/').pop() : query;
  const suffixEffort = /(?:-| )(low|medium|high)$/i.exec(cleanQuery)?.[1]?.toLowerCase() || null;
  const bodyEffort =
    normalizeReasoningEffort(body.reasoning_effort) ||
    normalizeReasoningEffort(body.reasoningEffort) ||
    normalizeReasoningEffort(body.reasoning?.effort) ||
    normalizeReasoningEffort(body.thinking_level) ||
    normalizeReasoningEffort(body.thinking?.level) ||
    normalizeReasoningEffort(body.thinking?.budget_tokens);
  const targetEffort = bodyEffort || suffixEffort;

  if (!cleanQuery) {
    const def =
      pool.find((m) => m.id === 'gemini-4-hydrogen') ||
      pool.find((m) => m.id === 'gemini-4-auto') ||
      pool[0] ||
      null;
    return resolveWithEffort(def, targetEffort);
  }

  const exact = pool.find(
    (m) =>
      m.id.toLowerCase() === cleanQuery ||
      m.aliases?.some((a) => a.toLowerCase() === cleanQuery),
  );
  if (exact) {
    return resolveWithEffort(exact, targetEffort);
  }

  const familyMatches = pool.filter(
    (m) =>
      m.modelId.toLowerCase() === cleanQuery ||
      cleanQuery.startsWith(`${m.id.toLowerCase()}-`) ||
      cleanQuery === m.family.toLowerCase().replace(/\s+/g, '-') ||
      cleanQuery === m.family.toLowerCase() ||
      (cleanQuery.includes('neon') && /neon/i.test(m.family)) ||
      (cleanQuery.includes('hydrogen') && /hydrogen/i.test(m.family)) ||
      (cleanQuery.includes('carbon') && /carbon/i.test(m.family)),
  );
  if (familyMatches.length > 0) {
    return resolveWithEffort(familyMatches[0], targetEffort);
  }

  const lockedMatch = allModels.find(
    (m) =>
      m.unlocked === false &&
      (m.id.toLowerCase() === cleanQuery ||
        cleanQuery.includes(m.family.toLowerCase()) ||
        m.aliases?.some((a) => a.toLowerCase() === cleanQuery)),
  );
  if (lockedMatch) {
    const err = new Error(
      `Model "${requestedModel}" (${lockedMatch.family}) is locked for tier "${catalog?.tier || 'current account'}".`,
    );
    err.statusCode = 403;
    throw err;
  }

  const fallback =
    pool.find((m) => m.id === 'gemini-4-hydrogen') ||
    pool.find((m) => m.id === 'gemini-4-auto') ||
    pool[0] ||
    null;
  return resolveWithEffort(fallback, targetEffort);
}

export function openCodeModel(model) {
  const out = {
    name: model.name,
    attachment: true,
    limit: {
      context: model.window || model.contextWindow || 100_000,
      output: model.outputLimit || 20_000,
    },
    modalities: {
      input: ['text', 'image', 'pdf'],
      output: ['text'],
    },
    reasoning: model.capabilities?.reasoning !== false,
    tool_call: model.capabilities?.tools !== false,
  };
  if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0) {
    out.variants = Object.fromEntries(model.thinkingLevels.map((k) => [k, { reasoningEffort: k }]));
  }
  return out;
}

/**
 * Context the proxy can really give a model. The page path reads ~100k tokens (the chat box plus
 * an attached file Gemini only searches above that); the HTTP transport sends the prompt inline,
 * read whole up to the 1 MiB request cap (~250k tokens): advertise 240k there (docs/HTTP-TRANSPORT.md).
 */
export const HTTP_TRANSPORT_WINDOW = 240_000;
export function effectiveWindow(model, transport = 'page') {
  const base = model.window || model.contextWindow || 100_000;
  if (transport !== 'http' || !/^gemini-4-/.test(String(model.id || model.slugBase || ''))) return base;
  return Math.max(base, HTTP_TRANSPORT_WINDOW);
}

export function toOpenAIModelObject(model, providerID = 'gemini-web', { transport = 'page' } = {}) {
  const hasThinking = Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0;
  const reasoning = model.capabilities?.reasoning !== false;
  const vision = model.capabilities?.vision !== false;
  const documents = model.capabilities?.pdf !== false;
  const tools = model.capabilities?.tools !== false;
  return {
    id: model.id,
    object: 'model',
    created: 1764000000,
    owned_by: providerID || 'gemini-web',
    name: model.name,
    context_length: effectiveWindow(model, transport),
    max_output_tokens: model.outputLimit || 20_000,
    capabilities: {
      tools,
      reasoning,
      vision,
      documents,
    },
    architecture: {
      input_modalities: ['text', ...(vision ? ['image'] : []), ...(documents ? ['file'] : [])],
      output_modalities: ['text'],
    },
    supported_parameters: [...(tools ? ['tools', 'tool_choice'] : []), ...(hasThinking ? ['reasoning_effort'] : [])],
    gemini_web: {
      model_id: model.modelId,
      model_number: model.modelNumber,
      family: model.family,
      catalogue_context_length: model.contextWindow || 1_000_000,
      supported_reasoning_efforts: model.thinkingLevels || [],
      default_reasoning_effort: model.thinkingKey || null,
      thinking_level: model.thinkingLabel,
      thinking_code: model.thinkingCode,
      unlocked: model.unlocked !== false,
      capabilities: model.capabilities,
    },
  };
}
