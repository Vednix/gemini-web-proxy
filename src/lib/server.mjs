import crypto from 'node:crypto';
import http from 'node:http';
import { isGeminiServerExtensionError } from './emulate.mjs';
import { maskEmail, readJsonSafe } from './config.mjs';
import {
  parseEmulatedResponse,
  serializeMessagesToPrompt,
  stageMultimodalAttachments,
} from './emulate.mjs';
import {
  editImage,
  generateImage,
  listImageModels,
  parseMultipartFormData,
} from './imagegen.mjs';
import { describePool, recentStalls, recordSlotStall, slotLoad } from './account-pool.mjs';
import { createLogger, excerpt } from './log.mjs';
import { filterModels, resolveVisibleModels } from './model-filter.mjs';
import { normalizeCatalogModels, resolveModelRequest, toOpenAIModelObject } from './models.mjs';
import { estimatePromptTokens, estimateTextTokens } from './sanitize.mjs';
import { resolveSystemPrompt, resolveSystemPromptMode } from './system-prompt.mjs';
import { UsageTracker } from './usage-tracker.mjs';
import { generateVideo, listVideoModels } from './videogen.mjs';

function constantTimeTokenEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isAuthorized(req, apiKey) {
  if (!apiKey) return true;
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    return constantTimeTokenEqual(auth.slice(7).trim(), apiKey);
  }
  const xKey = String(req.headers['x-api-key'] || '').trim();
  if (xKey) {
    return constantTimeTokenEqual(xKey, apiKey);
  }
  return false;
}

function quotaHeaders(slot, catalog) {
  const headers = {
    'X-Gemini-Account': slot?.accountId || 'default',
  };
  if (catalog?.tier) headers['X-Gemini-Tier'] = catalog.tier;
  const five = catalog?.quota?.fiveHour || slot?.usageTracker?.state?.latestQuota?.fiveHour;
  const weekly = catalog?.quota?.weekly || slot?.usageTracker?.state?.latestQuota?.weekly;
  if (five?.total != null) headers['X-RateLimit-Limit-Requests'] = String(five.total);
  if (five?.remaining != null) headers['X-RateLimit-Remaining-Requests'] = String(five.remaining);
  if (five?.resetAt) headers['X-RateLimit-Reset-Requests'] = five.resetAt;
  if (weekly?.remaining != null) headers['X-Gemini-Weekly-Remaining'] = String(weekly.remaining);
  return headers;
}

/** Quota headers plus the model Gemini actually used for an image/video response. */
function mediaHeaders(slot, catalog, out) {
  const headers = quotaHeaders(slot, catalog);
  const served = out?.gemini_web?.served_model;
  if (served) headers['X-Gemini-Served-Model'] = String(served);
  return headers;
}

function applyQuotaHeaders(res, slot, catalog) {
  for (const [k, v] of Object.entries(quotaHeaders(slot, catalog))) {
    res.setHeader(k, v);
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

const MAX_IMAGE_RETRIES = 2;
// Gemini sometimes answers with its own error banner or an invalid envelope twice in a row
// (seen in tool-calling stress runs on 2026-11-30), so a reply is corrected up to twice.
const MAX_REPLY_RETRIES = 2;

/**
 * After the corrective retries, a reply that is still only Gemini's own error banner ("I'm having
 * a hard time fulfilling your request", ...) is an error, not an answer: returned as one, an agent
 * (Codex) took it as the final reply and stopped. Seen 2026-12-02 when Neon refused every turn on
 * both accounts while Hydrogen worked.
 */
function failOnErrorBanner(parsed, text, modelLabel) {
  if (parsed?.toolCalls?.length) return;
  const shown = String(parsed?.content ?? text ?? '').trim();
  if (!isGeminiServerExtensionError(shown, false)) return;
  const err = new Error(
    `${modelLabel} answered only with Gemini's error message ("${shown.slice(0, 90)}") after ${MAX_REPLY_RETRIES + 1} attempts. ` +
      'The model may be unavailable on this account right now; try another model (for example gemini-4-hydrogen).',
  );
  err.statusCode = 503;
  err.code = 'gemini_error';
  err.errorCode = 'gemini_error';
  throw err;
}

/**
 * Model to retry on when the requested one accepted the prompt but never streamed a frame
 * (Gemini Web "high demand"). Keeps the caller's reasoning effort. Null when disabled, when the
 * fallback is the same family, or when it is not unlocked on this account.
 */
export function resolveStallFallback(config, slot, currentModel) {
  const target = String(config?.stallFallback || '').trim();
  if (!target || !currentModel) return null;
  const catalog = slot?.catalogCache;
  if (!catalog?.models?.length) return null;
  let fallback = null;
  try {
    fallback = resolveModelRequest(catalog, target, { reasoning_effort: currentModel.thinkingKey || undefined });
  } catch {
    return null;
  }
  if (!fallback || fallback.unlocked === false) return null;
  // resolveModelRequest answers an unknown name with the catalogue's default; a stale catalogue
  // (only "3.5 Flash-Lite", saved while the account's quota was spent) turned the Hydrogen
  // fallback into a Flash-Lite retry that the menu no longer offered. Only the configured model.
  const want = target.toLowerCase().replace(/-(low|medium|high)$/, '');
  const names = [fallback.id, fallback.baseId, fallback.modelId, ...(fallback.aliases || [])].filter(Boolean).map((n) => String(n).toLowerCase());
  if (!names.includes(want)) return null;
  if (fallback.modelId === currentModel.modelId || fallback.family === currentModel.family) return null;
  return fallback;
}

function servedInfo(turn, resolvedModel) {
  const info = {
    served_model: turn?.servedModelLabel || turn?.effectiveModel?.name || resolvedModel?.name || null,
    served_model_number: turn?.servedModelNumber ?? null,
    served_thinking_level: turn?.servedThinkingLevel ?? null,
  };
  if (turn?.fallbackFrom) {
    info.fallback_from = turn.fallbackFrom.id;
    info.fallback_reason = 'gemini_no_response';
  }
  return info;
}

function isRecoverableImageError(err) {
  const status = Number(err?.statusCode);
  if ([401, 403, 429].includes(status)) return false;
  const msg = String(err?.message || '');
  if (err?.name === 'AbortError' || /abort|sign-in|expired|quota|limit/i.test(msg)) return false;
  return err?.isAttachmentError === true || /image|upload|attach|compos|png|jpeg|media|400|413|415|422/i.test(msg);
}

async function runTurnWithImageFallback({
  body,
  config,
  resolvedModel,
  customSystemPrompt,
  systemPromptMode,
  slot,
  pool = null,
  abortController,
  logger,
  stagedState,
  onDelta,
}) {
  const omitted = new Set();
  let currentModel = resolvedModel;
  let fallbackFrom = null;
  let stallRetried = false;
  let activeSlot = slot;
  for (;;) {
    let answered = false;
    const wrappedDelta = onDelta
      ? (delta) => {
          if (delta?.thinkingDelta || (!stagedState.hasTools && delta?.contentDelta)) {
            answered = true;
          }
          onDelta(delta);
        }
      : null;

    const borrowedSlot = activeSlot !== slot ? activeSlot : null;
    if (borrowedSlot) borrowedSlot.inflight = (Number(borrowedSlot.inflight) || 0) + 1;
    try {
      const turn = await activeSlot.engine.generateTurn({
        model: currentModel,
        prompt: stagedState.prompt,
        essentials: stagedState.essentials,
        attachments: stagedState.staged.attachments,
        temporaryChat: config.temporaryChat,
        signal: abortController.signal,
        ...(wrappedDelta ? { onDelta: wrappedDelta } : {}),
      });
      turn.effectiveModel = currentModel;
      turn.fallbackFrom = fallbackFrom;
      turn.accountId = activeSlot.accountId;
      turn.engine = activeSlot.engine;
      turn.slot = activeSlot;
      return turn;
    } catch (err) {
      // Google signed this account out: stop routing to it and answer from another pooled account.
      if (err?.code === 'session_signed_out' && !abortController.signal.aborted) {
        activeSlot.signedOutAt = Date.now();
        const alternate = pickStallAlternate(pool, activeSlot);
        logger.warn(
          `~ account "${activeSlot.accountId}" is signed out of Gemini (sign in again: menu 3)${alternate ? `; answering via account "${alternate.accountId}"` : ''}.`,
        );
        if (alternate) {
          activeSlot = alternate;
          continue;
        }
        throw err;
      }
      // A stalled turn (prompt accepted, no reply) is retried exactly once on a freshly reloaded
      // tab: preferably on another pooled account (a degraded profile tends to stall repeatedly),
      // and on the configured fallback model when the stalled one differs from it (Neon -> Hydrogen).
      const stalled =
        err?.code === 'gemini_no_response' && !answered && !stallRetried && !abortController.signal.aborted;
      if (stalled) {
        stallRetried = true;
        recordSlotStall(activeSlot);
        activeSlot.usageTracker?.recordStall?.(currentModel?.id, err.waitedMs);
        const stalledOn = activeSlot.accountId;
        activeSlot = pickStallAlternate(pool, activeSlot) || activeSlot;
        const fallback = resolveStallFallback(config, activeSlot, currentModel);
        const where = activeSlot.accountId === stalledOn ? 'the same account' : `account "${activeSlot.accountId}"`;
        if (fallback) {
          logger.warn(
            `~ ${currentModel.id} never started answering on account "${stalledOn}"; retrying once on ${fallback.id}[${fallback.thinkingKey || '-'}] via ${where} (GEMINI_WEB_STALL_FALLBACK=${config.stallFallback}).`,
          );
          fallbackFrom = currentModel;
          currentModel = fallback;
        } else {
          logger.warn(`~ ${currentModel.id} never started answering on account "${stalledOn}"; retrying once via ${where}.`);
        }
        continue;
      }
      const canRetry =
        !answered &&
        omitted.size < MAX_IMAGE_RETRIES &&
        stagedState.staged.imageCount > omitted.size &&
        !abortController.signal.aborted &&
        isRecoverableImageError(err);
      if (!canRetry) throw err;

      const dropIdx = stagedState.staged.imageCount - 1 - omitted.size;
      omitted.add(dropIdx);
      stagedState.staged.cleanup();
      stagedState.staged = stageMultimodalAttachments(body.messages || [], { omitImageIndices: omitted });
      const rebuilt = serializeMessagesToPrompt({
        messages: stagedState.staged.messages,
        customSystemPrompt,
        systemPromptMode,
        tools: body.tools || [],
        toolChoice: body.tool_choice || 'auto',
        responseFormat: body.response_format || null,
      });
      stagedState.prompt = rebuilt.prompt;
      stagedState.activeTools = rebuilt.activeTools;
      stagedState.essentials = rebuilt.essentials;
      stagedState.hasTools = rebuilt.activeTools.length > 0;
      logger.warn(
        `~ Gemini rejected attached image (${excerpt(err.message, 80, config.logContent)}); resending without newest image (${omitted.size} omitted, ${stagedState.staged.imageCount - omitted.size} remaining)`,
      );
    } finally {
      if (borrowedSlot) borrowedSlot.inflight = Math.max(0, (Number(borrowedSlot.inflight) || 1) - 1);
    }
  }
}

/** Another signed-in pooled account with spare capacity and 5h quota, for retrying a stalled turn. */
function pickStallAlternate(pool, current) {
  const slots = typeof pool?.getAllSlots === 'function' ? pool.getAllSlots() : [];
  const candidates = slots.filter(
    (s) =>
      s !== current &&
      s.engine &&
      !s.signedOutAt &&
      readJsonSafe(s.config?.sessionFile)?.cookies?.length > 0 &&
      (s.catalogCache?.quota?.fiveHour?.remaining ?? 1) > 0 &&
      slotLoad(s) < 1,
  );
  candidates.sort((a, b) => slotLoad(a) - slotLoad(b) || recentStalls(a) - recentStalls(b));
  return candidates[0] || null;
}

function logChatSummary(logger, config, modelLabel, accountId, parsed, timings = null) {
  if (parsed.toolCalls.length > 0) {
    const toolSummary = parsed.toolCalls
      .map((tc) =>
        config.logContent
          ? `${tc.function.name}(${excerpt(tc.function.arguments, 80, true)})`
          : `${tc.function.name}(${String(tc.function.arguments || '').length} characters)`,
      )
      .join(' | ');
    logger.info(`<- chat ${modelLabel} (${accountId})${formatTimings(timings)} • <- tools: ${toolSummary}`);
  } else {
    logger.info(`<- chat ${modelLabel} (${accountId})${formatTimings(timings)} • text: ${excerpt(parsed.content, 120, config.logContent)}`);
  }
}

/** " [setup 1.2s, send 0.4s, gemini 5.1s]": where a turn spent its time (empty when unknown). */
export function formatTimings(timings) {
  if (!timings) return '';
  const s = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const parts = [];
  if (timings.promptChars != null) {
    const c = timings.promptChars;
    parts.push(`prompt ${c >= 1000 ? `${Math.round(c / 1000)}k` : c} chars`);
  }
  if (timings.setupMs != null) {
    const split =
      timings.prepareMs != null && timings.selectMs != null
        ? ` (chat ${(timings.prepareMs / 1000).toFixed(1)}, model ${(timings.selectMs / 1000).toFixed(1)})`
        : '';
    parts.push(`setup ${s(timings.setupMs)}${split}`);
  }
  if (timings.sendMs != null) parts.push(`send ${s(timings.sendMs)}`);
  if (timings.geminiMs != null) parts.push(`gemini ${s(timings.geminiMs)}`);
  if (timings.transport) parts.push(`via ${timings.transport}`);
  if (timings.streamingMs != null) parts.push(`streaming after ${s(timings.streamingMs)}`);
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

function warnIfSilentDowngrade(logger, resolvedModel, turn, accountId, catalog) {
  const served = turn?.servedModelLabel;
  if (!served || !resolvedModel) return;
  const requestedIsFlashLite = resolvedModel.modelNumber === 2 || /auto|flash-lite/i.test(resolvedModel.id || '');
  if (!requestedIsFlashLite && /flash-lite/i.test(served)) {
    const fiveRem = catalog?.quota?.fiveHour?.remaining;
    const quotaNote = fiveRem === 0 ? ' (5h quota depleted: remaining=0)' : '';
    logger.warn(
      `Gemini silently downgraded ${resolvedModel.id} -> "${served}" for account "${accountId}"${quotaNote}.`,
    );
  }
}

function sendError(res, err) {
  const status =
    Number(err?.statusCode) ||
    (err?.message?.toLowerCase().includes('sign-in') || err?.message?.toLowerCase().includes('expired')
      ? 401
      : 500);
  const defaultType =
    status === 401
      ? 'authentication_error'
      : status === 403
        ? 'permission_error'
        : status === 429
          ? 'rate_limit_error'
          : status === 400 || status === 422
            ? 'invalid_request_error'
            : 'server_error';
  sendJson(res, status, {
    error: {
      message: err?.message || 'Internal proxy error',
      type: err?.errorType || defaultType,
      code: err?.errorCode ?? (status === 401 ? 'auth_error' : null),
      ...(err?.geminiMessage ? { gemini_message: err.geminiMessage } : {}),
    },
  });
}

async function readBodyBuffer(req, maxBytes = 64 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Request payload exceeds limit (${maxBytes} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('Invalid JSON request body');
    err.statusCode = 400;
    throw err;
  }
}

function writeSseChunk(res, dataObj) {
  res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
}

function emitToolCallDeltas(res, { completionId, created, modelId, toolCalls }) {
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    writeSseChunk(res, {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: i,
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.function.name,
                  arguments: tc.function.arguments,
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
}

function buildFallbackPool({ config, engine, getCatalog, refreshCatalog }) {
  const accountId = config?.accountId || 'default';
  const usageTracker = new UsageTracker(config?.usageFile || null, accountId);
  const slot = {
    accountId,
    config,
    engine,
    usageTracker,
    catalogCache: null,
    lastUsedAt: 0,
    lastQuotaSyncAt: 0,
    refreshCatalog: async () => {
      const cat = refreshCatalog ? await refreshCatalog() : await getCatalog(true);
      slot.catalogCache = cat;
      slot.lastQuotaSyncAt = Date.now();
      usageTracker.recordQuotaSnapshot(cat?.quota || null, cat?.tier || null);
      return cat;
    },
    getCatalog: async (fetchIfMissing = true) => {
      const cat = normalizeCatalogModels(await getCatalog(fetchIfMissing));
      if (cat) {
        slot.catalogCache = cat;
        usageTracker.recordQuotaSnapshot(cat?.quota || null, cat?.tier || null);
      }
      return cat;
    },
  };

  return {
    getDefaultSlot: () => slot,
    getSlot: (id) => (id === accountId || !id ? slot : null),
    getAllSlots: () => [slot],
    acquireSlot: async ({ requestedAccount = '', modelField = '' } = {}) => {
      if (requestedAccount && requestedAccount !== accountId) {
        const err = new Error(`Unknown Gemini account "${requestedAccount}". Configured accounts: ${accountId}`);
        err.statusCode = 404;
        err.errorCode = 'unknown_account';
        throw err;
      }
      slot.lastUsedAt = Date.now();
      const cleanModel = modelField?.startsWith(`${accountId}/`)
        ? modelField.slice(accountId.length + 1)
        : modelField;
      return { slot, cleanModel, release: () => {} };
    },
    listAccountsSummary: async () => {
      const cat = await slot.getCatalog(false);
      const session = config?.sessionFile ? readJsonSafe(config.sessionFile) : null;
      const unlocked = (cat?.models || []).filter((m) => m.unlocked !== false);
      const usage = usageTracker.getSummary();
      return [
        {
          accountId,
          email: maskEmail(session?.email || cat?.email || null),
          authenticated: Boolean(session?.cookies?.length),
          sessionUpdatedAt: session?.updatedAt || null,
          tier: cat?.tier || usage.tier || null,
          engineRunning: Boolean(engine?.started),
          unlockedModelsCount: unlocked.length,
          quota: cat?.quota || usage.latestQuota || null,
          usageTotals: usage.totals,
        },
      ];
    },
  };
}

function scheduleQuotaRefresh(slot) {
  if (!slot?.refreshCatalog) return;
  if (Date.now() - (slot.lastQuotaSyncAt || 0) < 45000) return;
  slot.lastQuotaSyncAt = Date.now();
  void slot.refreshCatalog().catch(() => {});
}

export function createProxyServer({
  config,
  accountPool = null,
  engine = null,
  getCatalog = null,
  refreshCatalog = null,
  logger = createLogger('proxy', config?.debug),
}) {
  const pool =
    accountPool ||
    buildFallbackPool({
      config,
      engine,
      getCatalog,
      refreshCatalog,
    });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${config.host}:${config.port}`}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';
    const headerAccount = String(req.headers['x-gemini-account'] || reqUrl.searchParams.get('account') || '').trim();

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key, X-Gemini-Account');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname !== '/health' && !isAuthorized(req, config.apiKey)) {
      sendJson(res, 401, {
        error: { message: 'Invalid or missing API key', type: 'authentication_error' },
      });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/health') {
        const slot = headerAccount ? (pool.getSlot(headerAccount) || pool.getDefaultSlot()) : pool.getDefaultSlot();
        const catalog = await slot.getCatalog(false);
        const session = slot.config?.sessionFile ? readJsonSafe(slot.config.sessionFile) : null;
        const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
        const allSlots = pool.getAllSlots();
        // Without X-Gemini-Account, a multi-account pool reports summed quota/usage (2 x AI Pro = 4,800 per 5h).
        const pooled = !headerAccount && allSlots.length > 1;
        const status = describePool(allSlots);
        sendJson(res, 200, {
          ok: true,
          service: 'gemini-web-proxy',
          accountId: slot.accountId,
          accountIds: allSlots.map((s) => s.accountId),
          accountsCount: allSlots.length,
          authenticatedAccounts: status.authenticatedCount,
          pooled,
          activeBrowsers: allSlots.filter((s) => s.engine?.started).length,
          authenticated: Boolean(session?.cookies?.length),
          tier: (pooled ? status.tier : catalog?.tier) || 'unknown',
          engineStarted: Boolean(slot.engine?.started),
          host: config.host,
          port: config.port,
          modelsCount: unlocked.length,
          quota: pooled ? status.quota : catalog?.quota || slot.usageTracker?.state?.latestQuota || null,
          usage: pooled ? status.usageTotals : slot.usageTracker.getSummary().totals,
          // No emails here: /health is reachable without the API key.
          accounts: status.accounts.map((a) => ({
            accountId: a.accountId,
            tier: a.tier,
            authenticated: a.authenticated,
            signedOut: a.signedOut || false,
            engineRunning: a.engineRunning,
            busy: a.busy,
            inflight: a.inflight,
            recentStalls: a.recentStalls,
            // Repeated stalls usually mean an aged profile: re-sign in with a clean profile (menu 3).
            degraded: a.degraded,
            // Send-to-first-content over the last 20 chat turns (persisted in usage.json).
            latency: a.latency || null,
            // classic (Angular) or base-ui (2026-12 rollout), and processSession vs executeGraphqlStream
            uiVariant: a.uiVariant || null,
            replyTransport: a.replyTransport || null,
            tabsOpen: a.tabsOpen,
            maxTabs: a.maxTabs,
            fiveHour: a.quota?.fiveHour
              ? { remaining: a.quota.fiveHour.remaining, total: a.quota.fiveHour.total, resetAt: a.quota.fiveHour.resetAt || null }
              : null,
            weekly: a.quota?.weekly
              ? { remaining: a.quota.weekly.remaining, total: a.quota.weekly.total, resetAt: a.quota.weekly.resetAt || null }
              : null,
          })),
          tools: {
            image: catalog?.tools?.image?.enabled ?? false,
            video: catalog?.tools?.video?.enabled ?? false,
            music: catalog?.tools?.music?.enabled ?? false,
          },
        });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/accounts' || pathname === '/accounts')) {
        const accounts = await pool.listAccountsSummary();
        sendJson(res, 200, {
          object: 'list',
          maxActiveBrowsers: config.maxActiveBrowsers ?? 2,
          data: accounts,
        });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/usage' || pathname === '/usage')) {
        const force = reqUrl.searchParams.get('refresh') === '1';
        const target = headerAccount ? pool.getSlot(headerAccount) : pool.getDefaultSlot();
        if (!target) {
          sendJson(res, 404, { error: { message: `Unknown account "${headerAccount}"`, code: 'unknown_account' } });
          return;
        }
        if (force) {
          await target.refreshCatalog().catch(() => {});
        } else {
          await target.getCatalog(false).catch(() => {});
        }
        sendJson(res, 200, target.usageTracker.getSummary());
        return;
      }

      if (method === 'GET' && (pathname === '/v1/quota' || pathname === '/quota')) {
        const force = reqUrl.searchParams.get('refresh') === '1';
        const allSlots = pool.getAllSlots();
        if (!headerAccount && allSlots.length > 1) {
          if (force) await Promise.all(allSlots.map((s) => s.refreshCatalog().catch(() => null)));
          const status = describePool(allSlots);
          const primaryCatalog = await pool.getDefaultSlot().getCatalog(false).catch(() => null);
          sendJson(res, 200, {
            accountId: 'pool',
            pooled: true,
            accountIds: allSlots.map((s) => s.accountId),
            accountsCount: status.accountsCount,
            authenticatedAccounts: status.authenticatedCount,
            email: null,
            tier: status.tier || 'unknown',
            updatedAt: new Date().toISOString(),
            quota: status.quota,
            usageTotals: status.usageTotals,
            accounts: status.accounts.map((a) => ({ ...a, email: maskEmail(a.email) })),
            tools: {
              image: primaryCatalog?.tools?.image?.enabled ?? false,
              video: primaryCatalog?.tools?.video?.enabled ?? false,
              music: primaryCatalog?.tools?.music?.enabled ?? false,
            },
          });
          return;
        }
        const target = headerAccount ? pool.getSlot(headerAccount) : pool.getDefaultSlot();
        if (!target) {
          sendJson(res, 404, { error: { message: `Unknown account "${headerAccount}"`, code: 'unknown_account' } });
          return;
        }
        const catalog = force ? await target.refreshCatalog() : await target.getCatalog(true);
        const session = target.config?.sessionFile ? readJsonSafe(target.config.sessionFile) : null;
        sendJson(res, 200, {
          accountId: target.accountId,
          email: maskEmail(session?.email || catalog?.email || null),
          tier: catalog?.tier || 'unknown',
          updatedAt: catalog?.updatedAt || new Date().toISOString(),
          quota: catalog?.quota || target.usageTracker?.state?.latestQuota || null,
          usageTotals: target.usageTracker.getSummary().totals,
          tools: {
            image: catalog?.tools?.image?.enabled ?? false,
            video: catalog?.tools?.video?.enabled ?? false,
            music: catalog?.tools?.music?.enabled ?? false,
          },
        });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        const force = reqUrl.searchParams.get('refresh') === '1';
        const showAll = reqUrl.searchParams.get('all') === '1';
        const target = headerAccount ? pool.getSlot(headerAccount) : pool.getDefaultSlot();
        const catalog = normalizeCatalogModels(force ? await target.refreshCatalog() : await target.getCatalog(true));
        const visible = showAll
          ? filterModels(catalog?.models || [], [])
          : resolveVisibleModels(catalog?.models || [], config);
        sendJson(res, 200, {
          object: 'list',
          data: visible.map((m) => toOpenAIModelObject(m, config?.providerID || 'gemini-web', { transport: config?.transport })),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/images/models') {
        if (String(process.env.GEMINI_WEB_IMAGE_MODELS || '').trim().toLowerCase() === 'none') {
          sendJson(res, 200, { object: 'list', data: [] });
          return;
        }
        const target = headerAccount ? pool.getSlot(headerAccount) : pool.getDefaultSlot();
        const catalog = await target.getCatalog(true);
        sendJson(res, 200, listImageModels(catalog));
        return;
      }

      if (method === 'GET' && pathname === '/v1/videos/models') {
        if (String(process.env.GEMINI_WEB_VIDEO_MODELS || '').trim().toLowerCase() === 'none') {
          sendJson(res, 200, { object: 'list', data: [] });
          return;
        }
        const target = headerAccount ? pool.getSlot(headerAccount) : pool.getDefaultSlot();
        const catalog = await target.getCatalog(true);
        sendJson(res, 200, listVideoModels(catalog));
        return;
      }

      if (method === 'POST' && pathname === '/v1/images/generations') {
        const startedAt = Date.now();
        const body = await readJsonBody(req);
        const { slot, cleanModel, release } = await pool.acquireSlot({
          requestedAccount: headerAccount || body.account || '',
          modelField: body.model || '',
        });
        res.once('close', () => release?.());
        if (cleanModel) body.model = cleanModel;
        const catalog = await slot.getCatalog(true);
        try {
          logger.info(
            `-> image (${slot.accountId}) • ${body.aspect_ratio || body.size || '1:1'} • prompt ${excerpt(body.prompt, 100, config.logContent)}`,
          );
          const out = await generateImage({ engine: slot.engine, catalog, body });
          slot.usageTracker.recordRequest({
            endpoint: '/v1/images/generations',
            model: out.gemini_web?.served_model || body.model || 'gemini-image',
            status: 200,
            durationMs: Date.now() - startedAt,
          });
          scheduleQuotaRefresh(slot);
          sendJson(res, 200, out, mediaHeaders(slot, catalog, out));
        } catch (err) {
          slot.usageTracker.recordRequest({
            endpoint: '/v1/images/generations',
            model: body.model || 'gemini-image',
            status: Number(err?.statusCode) || 500,
            durationMs: Date.now() - startedAt,
            errorCode: err?.errorCode || 'server_error',
          });
          throw err;
        }
        return;
      }

      if (method === 'POST' && pathname === '/v1/images/edits') {
        const startedAt = Date.now();
        const ct = String(req.headers['content-type'] || '');
        let fields = {};
        let files = [];
        let body = null;
        if (ct.toLowerCase().includes('multipart/form-data')) {
          const buf = await readBodyBuffer(req);
          ({ fields, files } = parseMultipartFormData(ct, buf));
        } else {
          body = await readJsonBody(req);
        }
        const params = body || fields;
        const { slot, cleanModel, release } = await pool.acquireSlot({
          requestedAccount: headerAccount || params.account || '',
          modelField: params.model || '',
        });
        res.once('close', () => release?.());
        if (cleanModel) params.model = cleanModel;
        const catalog = await slot.getCatalog(true);
        try {
          logger.info(
            `-> edit (${slot.accountId}) • prompt ${excerpt(params.prompt, 100, config.logContent)}`,
          );
          const out = await editImage({
            engine: slot.engine,
            catalog,
            fields,
            files,
            body,
          });
          slot.usageTracker.recordRequest({
            endpoint: '/v1/images/edits',
            model: params.model || 'gemini-image',
            status: 200,
            durationMs: Date.now() - startedAt,
          });
          scheduleQuotaRefresh(slot);
          sendJson(res, 200, out, mediaHeaders(slot, catalog, out));
        } catch (err) {
          slot.usageTracker.recordRequest({
            endpoint: '/v1/images/edits',
            model: params.model || 'gemini-image',
            status: Number(err?.statusCode) || 500,
            durationMs: Date.now() - startedAt,
            errorCode: err?.errorCode || 'server_error',
          });
          throw err;
        }
        return;
      }

      if (method === 'POST' && pathname === '/v1/videos/generations') {
        const startedAt = Date.now();
        const body = await readJsonBody(req);
        const { slot, cleanModel, release } = await pool.acquireSlot({
          requestedAccount: headerAccount || body.account || '',
          modelField: body.model || '',
        });
        res.once('close', () => release?.());
        if (cleanModel) body.model = cleanModel;
        const catalog = await slot.getCatalog(true);
        try {
          logger.info(
            `-> video (${slot.accountId}) • ${body.aspect_ratio || '16:9'} • prompt ${excerpt(body.prompt, 100, config.logContent)}`,
          );
          const out = await generateVideo({ engine: slot.engine, catalog, body });
          slot.usageTracker.recordRequest({
            endpoint: '/v1/videos/generations',
            model: out.gemini_web?.served_model || body.model || 'gemini-video',
            status: 200,
            durationMs: Date.now() - startedAt,
          });
          scheduleQuotaRefresh(slot);
          sendJson(res, 200, out, mediaHeaders(slot, catalog, out));
        } catch (err) {
          slot.usageTracker.recordRequest({
            endpoint: '/v1/videos/generations',
            model: body.model || 'gemini-video',
            status: Number(err?.statusCode) || 500,
            durationMs: Date.now() - startedAt,
            errorCode: err?.errorCode || 'server_error',
          });
          throw err;
        }
        return;
      }

      if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
        const startedAt = Date.now();
        const body = await readJsonBody(req);
        const acquired = await pool.acquireSlot({
          requestedAccount: headerAccount || body.account || '',
          modelField: body.model || '',
        });
        const { cleanModel, release } = acquired;
        res.once('close', () => release?.());
        // `slot` / `catalog` follow the account that actually answered: a stalled turn may be
        // retried on another pooled account, and logs, quota headers, usage and corrective
        // retries must then use that account, not the one that stalled.
        let slot = acquired.slot;
        let catalog = await slot.getCatalog(true);
        const adoptServingSlot = (turn) => {
          if (turn?.slot && turn.slot !== slot) {
            slot = turn.slot;
            catalog = slot.catalogCache || catalog;
          }
        };
        const resolvedModel = resolveModelRequest(catalog, cleanModel, body);
        const modelLabel = resolvedModel?.id || cleanModel || 'gemini-4-hydrogen';
        const logLabel = resolvedModel?.thinkingKey ? `${modelLabel}[${resolvedModel.thinkingKey}]` : modelLabel;
        const customSystemPrompt = resolveSystemPrompt(config, modelLabel, process.env, resolvedModel?.thinkingKey || '');
        const systemPromptMode = resolveSystemPromptMode(process.env);
        const stream = Boolean(body.stream);
        const completionId = `chatcmpl_${crypto.randomBytes(12).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);

        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) abortController.abort();
        });

        const initialStaged = stageMultimodalAttachments(body.messages || []);
        const stagedState = { staged: initialStaged, prompt: '', activeTools: [], hasTools: false };
        try {
          const built = serializeMessagesToPrompt({
            messages: stagedState.staged.messages,
            customSystemPrompt,
            systemPromptMode,
            tools: body.tools || [],
            toolChoice: body.tool_choice || 'auto',
            responseFormat: body.response_format || null,
          });
          stagedState.prompt = built.prompt;
          stagedState.activeTools = built.activeTools;
          stagedState.essentials = built.essentials;
          stagedState.hasTools = built.activeTools.length > 0;
          const promptTokens = estimatePromptTokens(body.messages || []);

          if (stream) {
            applyQuotaHeaders(res, slot, catalog);
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            });

            writeSseChunk(res, {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelLabel,
              choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
            });

            const keepaliveTimer = setInterval(() => {
              if (!res.writableEnded) res.write(': keepalive\n\n');
            }, 10000);

            try {
              const turn1 = await runTurnWithImageFallback({
                body,
                pool,
                config,
                resolvedModel,
                customSystemPrompt,
                systemPromptMode,
                slot,
                abortController,
                logger,
                stagedState,
                onDelta: ({ thinkingDelta, contentDelta }) => {
                  if (res.writableEnded) return;
                  if (thinkingDelta) {
                    writeSseChunk(res, {
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: modelLabel,
                      choices: [{ index: 0, delta: { reasoning_content: thinkingDelta }, finish_reason: null }],
                    });
                  }
                  if (!stagedState.hasTools && contentDelta) {
                    writeSseChunk(res, {
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: modelLabel,
                      choices: [{ index: 0, delta: { content: contentDelta }, finish_reason: null }],
                    });
                  }
                },
              });

              adoptServingSlot(turn1);
              let finalTurn = turn1;
              let finalText = turn1.text;
              let totalThoughts = turn1.thoughts || '';
              let parsed = parseEmulatedResponse(finalText, stagedState.activeTools, body.tool_choice);

              for (let attempt = 1; parsed.needsRetry && attempt <= MAX_REPLY_RETRIES && !abortController.signal.aborted; attempt++) {
                logger.warn(`Retrying turn for ${modelLabel} (${attempt}/${MAX_REPLY_RETRIES}): ${parsed.retryHint}`);
                const retryPrompt = `${stagedState.prompt}\n\n[CORRECTION REQUIRED]\n${parsed.retryHint}`;
                const turn2 = await slot.engine.generateTurn({
                  model: turn1.effectiveModel || resolvedModel,
                  prompt: retryPrompt,
                  essentials: stagedState.essentials,
                  attachments: stagedState.staged.attachments,
                  temporaryChat: config.temporaryChat,
                  signal: abortController.signal,
                  onDelta: ({ thinkingDelta, contentDelta }) => {
                    if (res.writableEnded) return;
                    if (thinkingDelta) {
                      writeSseChunk(res, {
                        id: completionId,
                        object: 'chat.completion.chunk',
                        created,
                        model: modelLabel,
                        choices: [{ index: 0, delta: { reasoning_content: thinkingDelta }, finish_reason: null }],
                      });
                    }
                    if (!stagedState.hasTools && contentDelta && !turn1.text) {
                      writeSseChunk(res, {
                        id: completionId,
                        object: 'chat.completion.chunk',
                        created,
                        model: modelLabel,
                        choices: [{ index: 0, delta: { content: contentDelta }, finish_reason: null }],
                      });
                    }
                  },
                });
                turn2.effectiveModel = turn1.effectiveModel;
                turn2.fallbackFrom = turn1.fallbackFrom;
                finalTurn = turn2;
                finalText = turn2.text;
                totalThoughts += turn2.thoughts || '';
                parsed = parseEmulatedResponse(finalText, stagedState.activeTools, body.tool_choice);
              }

              failOnErrorBanner(parsed, finalText, modelLabel);
              warnIfSilentDowngrade(logger, resolvedModel, finalTurn, slot.accountId, catalog);
              logChatSummary(logger, config, logLabel, slot.accountId, parsed, finalTurn.timings);
              const textToks = estimateTextTokens(finalText);
              const reasonToks = estimateTextTokens(totalThoughts);
              const completionTokens = textToks + reasonToks;

              slot.usageTracker.recordRequest({
                endpoint: '/v1/chat/completions',
                model: modelLabel,
                status: 200,
                durationMs: Date.now() - startedAt,
                promptTokens,
                completionTokens,
                reasoningTokens: reasonToks,
                isToolCall: parsed.toolCalls.length > 0,
                timings: finalTurn.timings || null,
              });
              scheduleQuotaRefresh(slot);

              // Gemini stopped a long answer without finishing it (about 30k output tokens).
              if (finalTurn?.truncated && parsed.finishReason === 'stop') parsed = { ...parsed, finishReason: 'length' };
              if (!res.writableEnded) {
                if (stagedState.hasTools) {
                  if (parsed.content) {
                    writeSseChunk(res, {
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: modelLabel,
                      choices: [{ index: 0, delta: { content: parsed.content }, finish_reason: null }],
                    });
                  }
                  if (parsed.toolCalls.length > 0) {
                    emitToolCallDeltas(res, {
                      completionId,
                      created,
                      modelId: modelLabel,
                      toolCalls: parsed.toolCalls,
                    });
                  }
                }

                writeSseChunk(res, {
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: modelLabel,
                  choices: [{ index: 0, delta: {}, finish_reason: parsed.finishReason }],
                  // Headers are already sent when streaming, so the served model travels in the last chunk.
                  gemini_web: { account_id: finalTurn.accountId || slot.accountId, ...servedInfo(finalTurn, resolvedModel) },
                });

                if (body.stream_options?.include_usage) {
                  writeSseChunk(res, {
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: modelLabel,
                    choices: [],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: completionTokens,
                      total_tokens: promptTokens + completionTokens,
                    },
                  });
                }

                res.write('data: [DONE]\n\n');
                res.end();
              }
            } catch (err) {
              slot.usageTracker.recordRequest({
                endpoint: '/v1/chat/completions',
                model: modelLabel,
                status: Number(err?.statusCode) || 500,
                durationMs: Date.now() - startedAt,
                promptTokens,
                errorCode: err?.errorCode || 'stream_error',
              });
              throw err;
            } finally {
              clearInterval(keepaliveTimer);
            }
            return;
          }

          // Non-streaming completion
          let turn = await runTurnWithImageFallback({
            body,
            pool,
            config,
            resolvedModel,
            customSystemPrompt,
            systemPromptMode,
            slot,
            abortController,
            logger,
            stagedState,
          });
          adoptServingSlot(turn);
          let parsed = parseEmulatedResponse(turn.text, stagedState.activeTools, body.tool_choice);

          for (let attempt = 1; parsed.needsRetry && attempt <= MAX_REPLY_RETRIES && !abortController.signal.aborted; attempt++) {
            logger.warn(`Retrying non-streaming turn for ${modelLabel} (${attempt}/${MAX_REPLY_RETRIES}): ${parsed.retryHint}`);
            const retryPrompt = `${stagedState.prompt}\n\n[CORRECTION REQUIRED]\n${parsed.retryHint}`;
            const firstTurn = turn;
            turn = await slot.engine.generateTurn({
              model: firstTurn.effectiveModel || resolvedModel,
              prompt: retryPrompt,
              essentials: stagedState.essentials,
              attachments: stagedState.staged.attachments,
              temporaryChat: config.temporaryChat,
              signal: abortController.signal,
            });
            turn.effectiveModel = firstTurn.effectiveModel;
            turn.fallbackFrom = firstTurn.fallbackFrom;
            parsed = parseEmulatedResponse(turn.text, stagedState.activeTools, body.tool_choice);
          }

          // Gemini stopped a long answer without finishing it (about 30k output tokens).
          if (turn.truncated && parsed.finishReason === 'stop') parsed = { ...parsed, finishReason: 'length' };
          failOnErrorBanner(parsed, turn.text, modelLabel);
          warnIfSilentDowngrade(logger, resolvedModel, turn, slot.accountId, catalog);
          logChatSummary(logger, config, logLabel, slot.accountId, parsed, turn.timings);
          const textToks = estimateTextTokens(turn.text);
          const reasonToks = estimateTextTokens(turn.thoughts);
          const completionTokens = textToks + reasonToks;

          slot.usageTracker.recordRequest({
            endpoint: '/v1/chat/completions',
            model: modelLabel,
            status: 200,
            durationMs: Date.now() - startedAt,
            promptTokens,
            completionTokens,
            reasoningTokens: reasonToks,
            isToolCall: parsed.toolCalls.length > 0,
            timings: turn.timings || null,
          });
          scheduleQuotaRefresh(slot);

          const message = {
            role: 'assistant',
            content: parsed.content,
          };
          if (turn.thoughts) message.reasoning_content = turn.thoughts;
          if (parsed.toolCalls.length > 0) message.tool_calls = parsed.toolCalls;

          const extraHeaders = quotaHeaders(slot, catalog);
          if (turn.servedModelLabel) extraHeaders['X-Gemini-Served-Model'] = turn.servedModelLabel;
          if (turn.fallbackFrom) extraHeaders['X-Gemini-Fallback-From'] = turn.fallbackFrom.id;

          sendJson(
            res,
            200,
            {
              id: completionId,
              object: 'chat.completion',
              created,
              model: modelLabel,
              choices: [
                {
                  index: 0,
                  message,
                  finish_reason: parsed.finishReason,
                },
              ],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
              },
              gemini_web: {
                account_id: turn.accountId || slot.accountId,
                ...servedInfo(turn, resolvedModel),
              },
            },
            extraHeaders,
          );
          return;
        } finally {
          stagedState.staged.cleanup();
        }
      }

      sendJson(res, 404, {
        error: { message: `Unknown endpoint: ${method} ${pathname}`, type: 'invalid_request_error' },
      });
    } catch (err) {
      const safeErrMsg = config?.logContent
        ? err?.stack || err?.message
        : String(err?.message || 'Internal proxy error').replace(/(Reason:\s+).*$/, '$1[conversation text hidden]');
      logger.error(`${method} ${pathname} error: ${safeErrMsg}${err?.promptChars ? ` (prompt ${Math.round(err.promptChars / 1000)}k chars)` : ''}`);
      if (!res.headersSent) {
        sendError(res, err);
      } else if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  });

  return server;
}
