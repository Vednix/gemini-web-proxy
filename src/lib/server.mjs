import crypto from 'node:crypto';
import http from 'node:http';
import { readJsonSafe } from './config.mjs';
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
import { createLogger } from './log.mjs';
import { filterModels, parseSelectionList } from './model-filter.mjs';
import { resolveModelRequest, toOpenAIModelObject } from './models.mjs';
import { estimatePromptTokens, estimateTextTokens } from './sanitize.mjs';
import { readCustomSystemPrompt } from './system-prompt.mjs';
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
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

export function createProxyServer({
  config,
  engine,
  getCatalog,
  refreshCatalog,
  mediaStore,
  logger = createLogger('proxy', config?.debug),
}) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${config.host}:${config.port}`}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';
    const originBaseUrl = `http://${req.headers.host || `${config.host}:${config.port}`}`;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Media URLs can be fetched without bearer auth in browser/image previews if unauthenticated, or with key
    if (method === 'GET' && pathname.startsWith('/v1/media/')) {
      const id = decodeURIComponent(pathname.slice('/v1/media/'.length));
      const media = mediaStore?.readMedia(id);
      if (!media) {
        sendJson(res, 404, { error: { message: 'Media not found', type: 'not_found_error' } });
        return;
      }
      res.writeHead(200, {
        'Content-Type': media.mimeType,
        'Content-Length': media.buffer.length,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end(media.buffer);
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
        const catalog = await getCatalog(false);
        const session = readJsonSafe(config.sessionFile);
        const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
        sendJson(res, 200, {
          ok: true,
          authenticated: Boolean(session?.cookies?.length),
          tier: catalog?.tier || 'unknown',
          engineStarted: Boolean(engine?.started),
          host: config.host,
          port: config.port,
          modelsCount: unlocked.length,
          quota: catalog?.quota || null,
          tools: {
            image: catalog?.tools?.image?.enabled ?? false,
            video: catalog?.tools?.video?.enabled ?? false,
            music: catalog?.tools?.music?.enabled ?? false,
          },
        });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/quota' || pathname === '/quota')) {
        const force = reqUrl.searchParams.get('refresh') === '1';
        const catalog = (force || !refreshCatalog) && refreshCatalog ? await refreshCatalog() : await getCatalog(true);
        sendJson(res, 200, {
          tier: catalog?.tier || 'unknown',
          updatedAt: catalog?.updatedAt || new Date().toISOString(),
          quota: catalog?.quota || null,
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
        const catalog = force && refreshCatalog ? await refreshCatalog() : await getCatalog(true);
        const selected = !showAll
          ? parseSelectionList(readJsonSafe(`${config.configDir}/selected-models.json`))
          : [];
        const visible = filterModels(catalog?.models || [], selected);
        sendJson(res, 200, {
          object: 'list',
          data: visible.map(toOpenAIModelObject),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/images/models') {
        const catalog = await getCatalog(true);
        sendJson(res, 200, listImageModels(catalog));
        return;
      }

      if (method === 'GET' && pathname === '/v1/videos/models') {
        const catalog = await getCatalog(true);
        sendJson(res, 200, listVideoModels(catalog));
        return;
      }

      if (method === 'POST' && pathname === '/v1/images/generations') {
        const body = await readJsonBody(req);
        const catalog = await getCatalog(true);
        const out = await generateImage({ engine, catalog, mediaStore, body, originBaseUrl });
        sendJson(res, 200, out);
        return;
      }

      if (method === 'POST' && pathname === '/v1/images/edits') {
        const catalog = await getCatalog(true);
        const ct = String(req.headers['content-type'] || '');
        let out;
        if (ct.toLowerCase().includes('multipart/form-data')) {
          const buf = await readBodyBuffer(req);
          const { fields, files } = parseMultipartFormData(ct, buf);
          out = await editImage({ engine, catalog, mediaStore, fields, files, originBaseUrl });
        } else {
          const body = await readJsonBody(req);
          out = await editImage({ engine, catalog, mediaStore, body, originBaseUrl });
        }
        sendJson(res, 200, out);
        return;
      }

      if (method === 'POST' && pathname === '/v1/videos/generations') {
        const body = await readJsonBody(req);
        const catalog = await getCatalog(true);
        const out = await generateVideo({ engine, catalog, mediaStore, body, originBaseUrl });
        sendJson(res, 200, out);
        return;
      }

      if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
        const body = await readJsonBody(req);
        const catalog = await getCatalog(true);
        const resolvedModel = resolveModelRequest(catalog, body.model, body);
        const customSystemPrompt = readCustomSystemPrompt(config);
        const stream = Boolean(body.stream);
        const completionId = `chatcmpl_${crypto.randomBytes(12).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);
        const modelLabel = resolvedModel?.id || body.model || 'gemini-4-hydrogen-medium';

        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) abortController.abort();
        });

        const staged = stageMultimodalAttachments(body.messages || []);
        try {
          const { prompt, activeTools } = serializeMessagesToPrompt({
            messages: staged.messages,
            customSystemPrompt,
            tools: body.tools || [],
            toolChoice: body.tool_choice || 'auto',
            responseFormat: body.response_format || null,
          });
          const hasTools = activeTools.length > 0;
          const promptTokens = estimatePromptTokens(body.messages || []);

          if (stream) {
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
              const turn1 = await engine.generateTurn({
                model: resolvedModel,
                prompt,
                attachments: staged.attachments,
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
                  if (!hasTools && contentDelta) {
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

              let finalText = turn1.text;
              let totalThoughts = turn1.thoughts || '';
              let parsed = parseEmulatedResponse(finalText, activeTools, body.tool_choice);

              if (parsed.needsRetry && !abortController.signal.aborted) {
                logger.warn(`Retrying turn for ${modelLabel}: ${parsed.retryHint}`);
                const retryPrompt = `${prompt}\n\n[CORRECTION REQUIRED]\n${parsed.retryHint}`;
                const turn2 = await engine.generateTurn({
                  model: resolvedModel,
                  prompt: retryPrompt,
                  attachments: staged.attachments,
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
                    if (!hasTools && contentDelta && !turn1.text) {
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
                finalText = turn2.text;
                totalThoughts += turn2.thoughts || '';
                parsed = parseEmulatedResponse(finalText, activeTools, body.tool_choice);
              }

              if (!res.writableEnded) {
                if (hasTools) {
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

                const completionTokens = estimateTextTokens(finalText) + estimateTextTokens(totalThoughts);
                writeSseChunk(res, {
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: modelLabel,
                  choices: [{ index: 0, delta: {}, finish_reason: parsed.finishReason }],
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
            } finally {
              clearInterval(keepaliveTimer);
            }
            return;
          }

          // Non-streaming completion
          let turn = await engine.generateTurn({
            model: resolvedModel,
            prompt,
            attachments: staged.attachments,
            temporaryChat: config.temporaryChat,
            signal: abortController.signal,
          });
          let parsed = parseEmulatedResponse(turn.text, activeTools, body.tool_choice);

          if (parsed.needsRetry && !abortController.signal.aborted) {
            logger.warn(`Retrying non-streaming turn for ${modelLabel}: ${parsed.retryHint}`);
            const retryPrompt = `${prompt}\n\n[CORRECTION REQUIRED]\n${parsed.retryHint}`;
            turn = await engine.generateTurn({
              model: resolvedModel,
              prompt: retryPrompt,
              attachments: staged.attachments,
              temporaryChat: config.temporaryChat,
              signal: abortController.signal,
            });
            parsed = parseEmulatedResponse(turn.text, activeTools, body.tool_choice);
          }

          const completionTokens = estimateTextTokens(turn.text) + estimateTextTokens(turn.thoughts);
          const message = {
            role: 'assistant',
            content: parsed.content,
          };
          if (turn.thoughts) message.reasoning_content = turn.thoughts;
          if (parsed.toolCalls.length > 0) message.tool_calls = parsed.toolCalls;

          sendJson(res, 200, {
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
              served_model: turn.servedModelLabel || resolvedModel?.name || null,
              served_model_number: turn.servedModelNumber,
              served_thinking_level: turn.servedThinkingLevel,
            },
          });
          return;
        } finally {
          staged.cleanup();
        }
      }

      sendJson(res, 404, {
        error: { message: `Unknown endpoint: ${method} ${pathname}`, type: 'invalid_request_error' },
      });
    } catch (err) {
      logger.error(`${method} ${pathname} error:`, err);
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
