import crypto from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractEnvelopeObject, readLenientJson } from './lenient-json.mjs';
import { stripNullBytes } from './sanitize.mjs';

const CODE_MODE_WRAPPERS = new Set(['execute', 'search']);

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
};

export function normalizeTools(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fnObj = t.function && typeof t.function === 'object' ? t.function : null;
    const name = String(fnObj?.name || t.name || '').trim();
    if (!name) continue;
    const type = String(t.type || 'function').toLowerCase();
    if (type !== 'function' && type !== 'custom' && !fnObj && !t.inputSchema && !t.parameters) {
      continue;
    }
    out.push({
      type: 'function',
      function: {
        name,
        description: String(fnObj?.description || t.description || ''),
        parameters: fnObj?.parameters || t.parameters || t.inputSchema || t.input_schema || {
          type: 'object',
          properties: {},
        },
      },
    });
  }
  return out;
}

export function filterCodeModeWrappers(tools = []) {
  const normalized = normalizeTools(tools);
  if (normalized.length === 0) return [];
  const nonWrappers = normalized.filter((t) => {
    if (!CODE_MODE_WRAPPERS.has(t.function.name)) return true;
    // Keep non-Code-Mode execute/search tools unless they look like Code Mode wrappers
    return !/code\s*mode|sandbox|javascript|snippet/i.test(t.function.description || '') && nonWrappersHint(normalized);
  });
  return nonWrappers.length > 0 ? nonWrappers : normalized;
}

function nonWrappersHint(normalized) {
  return normalized.length <= 2;
}

export function normalizeToolChoice(toolChoice) {
  if (!toolChoice) return { mode: 'auto', name: null };
  if (typeof toolChoice === 'string') {
    const lc = toolChoice.toLowerCase();
    if (lc === 'none') return { mode: 'none', name: null };
    if (lc === 'required') return { mode: 'required', name: null };
    return { mode: 'auto', name: null };
  }
  if (typeof toolChoice === 'object') {
    const name = toolChoice.function?.name || toolChoice.name;
    if ((toolChoice.type === 'function' || toolChoice.type === 'custom') && name) {
      return { mode: 'specific', name };
    }
  }
  return { mode: 'auto', name: null };
}

export function buildToolInstructions(tools = [], toolChoice = 'auto', responseFormat = null) {
  const parts = [];

  if (tools.length > 0) {
    const choice = normalizeToolChoice(toolChoice);
    const defs = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      parameters: t.function.parameters || { type: 'object', properties: {} },
    }));

    let choiceDirective = 'You may set "tool_calls" to [] when answering directly, or provide one or more tool calls.';
    if (choice.mode === 'none') {
      choiceDirective = 'Do NOT call any tools. Set "tool_calls": [] and answer in "content".';
    } else if (choice.mode === 'required') {
      choiceDirective = 'You MUST return at least one item in "tool_calls" and set "status": "continue".';
    } else if (choice.mode === 'specific' && choice.name) {
      choiceDirective = `You MUST call the tool "${choice.name}" in "tool_calls" and set "status": "continue".`;
    }

    parts.push(
      [
        '### Tool Calling Protocol (STRICT JSON ENVELOPE)',
        'You MUST respond with ONLY a single valid JSON object matching this exact schema (no markdown commentary outside JSON):',
        '{"status":"continue|done|ask","content":"optional text for the user","tool_calls":[{"name":"tool_name","arguments":{}}]}',
        '- Tools are executed by the caller harness on the user machine (shell, local files, MCP). NEVER say you lack filesystem/shell access, and NEVER invoke or mention built-in Google Workspace, Google Drive, or Gmail extensions.',
        '- Use "status": "continue" whenever "tool_calls" is non-empty.',
        '- Use "status": "done" (and "tool_calls": []) when the task is complete and you are giving the final reply in "content".',
        '- Use "status": "ask" when you need clarification from the user in "content" and "tool_calls": [].',
        '- Never invent tools not listed below. Arguments MUST match each tool JSON schema types strictly.',
        `- ${choiceDirective}`,
        '',
        'Available tools:',
        JSON.stringify(defs, null, 2),
      ].join('\n'),
    );
  }

  if (responseFormat && typeof responseFormat === 'object') {
    if (responseFormat.type === 'json_object') {
      parts.push('Response constraint: Your output MUST be a valid JSON object.');
    } else if (responseFormat.type === 'json_schema' && responseFormat.json_schema?.schema) {
      parts.push(
        `Response constraint: Your output MUST strictly conform to this JSON Schema:\n${JSON.stringify(responseFormat.json_schema.schema)}`,
      );
    }
  }

  return parts.join('\n\n');
}

function decodeBase64Payload(rawUrlOrData, explicitMime = '') {
  const str = String(rawUrlOrData || '');
  const dataMatch = str.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  if (dataMatch) {
    return {
      mimeType: dataMatch[1].toLowerCase(),
      buffer: Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64'),
    };
  }
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(str) && str.length >= 16) {
    return {
      mimeType: explicitMime || 'application/octet-stream',
      buffer: Buffer.from(str.replace(/\s+/g, ''), 'base64'),
    };
  }
  return null;
}

export function stageMultimodalAttachments(messages = [], options = {}) {
  const stageDir = path.join(os.tmpdir(), `gemini-web-proxy-${crypto.randomUUID()}`);
  const filePaths = [];
  let created = false;
  const omit =
    options?.omitImageIndices instanceof Set
      ? options.omitImageIndices
      : new Set(options?.omitImageIndices || []);
  let imageCount = 0;

  const writeStaged = (decoded, suggestedName = '') => {
    if (!decoded || !decoded.buffer?.length) return null;
    if (!created) {
      mkdirSync(stageDir, { recursive: true });
      created = true;
    }
    const ext = MIME_TO_EXT[decoded.mimeType] || 'bin';
    const base = path
      .basename(String(suggestedName || `upload_${filePaths.length + 1}.${ext}`))
      .replace(/[^A-Za-z0-9._-]/g, '_');
    const finalName = base.includes('.') ? base : `${base}.${ext}`;
    const fullPath = path.join(stageDir, `${filePaths.length + 1}_${finalName}`);
    writeFileSync(fullPath, decoded.buffer);
    filePaths.push(fullPath);
    return path.basename(fullPath);
  };

  const cleanup = () => {
    if (created) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    }
  };

  let sanitizedMessages;
  try {
    sanitizedMessages = messages.map((msg) => {
      if (!msg || !Array.isArray(msg.content)) return msg;
      const nextParts = [];
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' || part.type === 'input_text') {
          nextParts.push(part);
          continue;
        }
        if (part.type === 'image_url' || part.type === 'input_image') {
          const idx = imageCount++;
          if (omit.has(idx)) {
            nextParts.push({
              type: 'text',
              text: '[Note: Gemini could not read or refused an attached image, so the proxy left that image out to keep the session running.]',
            });
            continue;
          }
          const rawUrl = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url || part.url || '';
          const decoded = decodeBase64Payload(rawUrl, 'image/png');
          if (decoded) {
            const name = writeStaged(decoded, 'image.png');
            nextParts.push({ type: 'text', text: `[Attached image: ${name}]` });
          } else if (rawUrl) {
            nextParts.push({ type: 'text', text: `[Referenced image URL: ${rawUrl}]` });
          }
          continue;
        }
        if (part.type === 'file' || part.type === 'input_file') {
          const fileObj = part.file || part;
          const rawData = fileObj.file_data || fileObj.data || '';
          const filename = fileObj.filename || 'document.pdf';
          const decoded = decodeBase64Payload(rawData, 'application/pdf');
          if (decoded) {
            const name = writeStaged(decoded, filename);
            nextParts.push({ type: 'text', text: `[Attached file: ${name}]` });
          }
          continue;
        }
        nextParts.push(part);
      }
      return { ...msg, content: nextParts };
    });
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    messages: sanitizedMessages,
    attachments: filePaths,
    imageCount,
    cleanup,
  };
}

function extractMessageText(content) {
  if (typeof content === 'string') return stripNullBytes(content);
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return stripNullBytes(part);
        if (part && typeof part === 'object' && (part.type === 'text' || part.type === 'input_text')) {
          return stripNullBytes(part.text || '');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function serializeMessagesToPrompt({
  messages = [],
  customSystemPrompt = '',
  systemPromptMode = 'prepend',
  tools = [],
  toolChoice = 'auto',
  responseFormat = null,
}) {
  const activeTools = filterCodeModeWrappers(tools);
  const clientSystemTexts = [];
  const dialogue = [];

  for (const msg of messages) {
    if (!msg) continue;
    const role = String(msg.role || 'user').toLowerCase();
    const text = extractMessageText(msg.content);

    if (role === 'system' || role === 'developer') {
      if (text) clientSystemTexts.push(text);
      continue;
    }

    if (role === 'assistant') {
      if (activeTools.length > 0 && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const envelope = {
          status: 'continue',
          content: text || '',
          tool_calls: msg.tool_calls.map((tc) => ({
            name: tc.function?.name || tc.name,
            arguments:
              typeof tc.function?.arguments === 'string'
                ? readLenientJson(tc.function.arguments) ?? {}
                : tc.function?.arguments || tc.arguments || {},
          })),
        };
        dialogue.push(`Assistant:\n${JSON.stringify(envelope)}`);
      } else if (activeTools.length > 0 && text) {
        dialogue.push(`Assistant:\n${JSON.stringify({ status: 'done', content: text, tool_calls: [] })}`);
      } else if (text) {
        dialogue.push(`Assistant:\n${text}`);
      }
      continue;
    }

    if (role === 'tool') {
      const callId = msg.tool_call_id ? ` (call_id: ${msg.tool_call_id})` : '';
      const toolName = msg.name ? ` [${msg.name}]` : '';
      dialogue.push(`Tool Result${toolName}${callId}:\n${text || '(empty output)'}`);
      continue;
    }

    if (text) {
      dialogue.push(`User:\n${text}`);
    }
  }

  const systemSections = [];
  const mode = String(systemPromptMode || 'prepend').toLowerCase();
  if (mode === 'override' && customSystemPrompt) {
    systemSections.push(stripNullBytes(customSystemPrompt));
  } else if (mode === 'fallback') {
    if (clientSystemTexts.length > 0) {
      systemSections.push(...clientSystemTexts);
    } else if (customSystemPrompt) {
      systemSections.push(stripNullBytes(customSystemPrompt));
    }
  } else {
    if (customSystemPrompt) systemSections.push(stripNullBytes(customSystemPrompt));
    if (clientSystemTexts.length > 0) systemSections.push(...clientSystemTexts);
  }

  const toolInstructions = buildToolInstructions(activeTools, toolChoice, responseFormat);
  if (toolInstructions) systemSections.push(toolInstructions);

  const blocks = [];
  if (systemSections.length > 0) {
    blocks.push(`### Active Session Rules & Instructions\n${systemSections.join('\n\n')}`);
  }
  if (dialogue.length > 0) {
    blocks.push(dialogue.join('\n\n'));
  }

  if (activeTools.length > 0) {
    const choice = normalizeToolChoice(toolChoice);
    const mustCall =
      choice.mode === 'required'
        ? 'You must invoke at least one tool now.'
        : choice.mode === 'specific'
          ? `You must invoke tool "${choice.name}" now.`
          : 'Respond ONLY with the single JSON envelope object {"status":...,"content":...,"tool_calls":[...]}.';
    blocks.push(`[REMINDER] ${mustCall}`);
  }

  return {
    prompt: blocks.join('\n\n'),
    activeTools,
    // What must stay in the chat box when a long prompt is sent as a file: the tool definitions
    // and the response-format reminder (see overflowPromptToFile in browser-engine.mjs).
    essentials: activeTools.length > 0 ? [toolInstructions, blocks[blocks.length - 1]].filter(Boolean).join('\n\n') : '',
  };
}

function coerceAndValidateArgs(rawArgs, schema) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const parsed = readLenientJson(args);
    args = parsed && typeof parsed === 'object' ? parsed : {};
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    args = {};
  }

  const required = Array.isArray(schema?.required) ? schema.required : [];
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return { ok: false, error: `Missing required argument "${key}"`, args };
    }
  }

  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  for (const [key, def] of Object.entries(props)) {
    if (!(key in args) || args[key] == null) continue;
    const expected = def?.type;
    const val = args[key];
    if (expected === 'string' && typeof val !== 'string') {
      args[key] = typeof val === 'number' || typeof val === 'boolean' ? String(val) : args[key];
    } else if ((expected === 'number' || expected === 'integer') && typeof val === 'string' && val.trim() !== '' && !Number.isNaN(Number(val))) {
      args[key] = Number(val);
    } else if (expected === 'boolean' && typeof val === 'string') {
      if (val.toLowerCase() === 'true') args[key] = true;
      else if (val.toLowerCase() === 'false') args[key] = false;
    }
  }

  return { ok: true, args };
}

export function isGeminiServerExtensionError(text = '', hasTools = false) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/I encountered an error doing what you asked\.\s*Could you try again\?/i.test(s)) return true;
  if (/I'm having a hard time fulfilling your request/i.test(s)) return true;
  // Gemini's own error banners, seen verbatim on 2026-11-30 (short replies only, so a real answer
  // that quotes them is not retried).
  if (
    s.length < 160 &&
    (/^Sorry, something went wrong\.?(\s*Please try (your request )?again\.?)?$/i.test(s) ||
      /^I seem to be encountering an error(?=[\s.,!])/i.test(s))
  ) {
    return true;
  }
  if (
    hasTools &&
    (/Google Drive Activity|Workspace extension/i.test(s) ||
      /não tenho acesso direto ao sistema de arquivos|do not have direct access to (the )?local file/i.test(s))
  ) {
    return true;
  }
  return false;
}

/**
 * Gemini Web sometimes stops mid-task claiming "I have reached the tool call limit" (its own
 * internal tool budget leaking through; the proxy has no such limit). Seen 2026-11-30.
 */
export function claimsToolCallLimit(text = '') {
  return /\b(reached|hit|exceeded|ran out of)\b[^.\n]{0,40}\btool[- ]?calls?\b[^.\n]{0,12}\blimit\b/i.test(String(text || ''));
}

const TOOL_LIMIT_HINT =
  'There is NO tool-call limit in this session. Continue the task: return ONLY the JSON envelope {"status":"continue","content":"","tool_calls":[...]} with the next tool call(s).';

export function parseEmulatedResponse(rawText, tools = [], toolChoice = 'auto') {
  const activeTools = filterCodeModeWrappers(tools);
  const text = stripNullBytes(rawText).trim();

  if (activeTools.length === 0) {
    if (!text || isGeminiServerExtensionError(text, false)) {
      return {
        content: text,
        toolCalls: [],
        finishReason: 'stop',
        needsRetry: true,
        retryHint: !text
          ? 'Previous response was empty. Please provide a clear answer.'
          : 'Do NOT use built-in Google extensions or return an internal error banner. Answer the user prompt directly.',
      };
    }
    return {
      content: text,
      toolCalls: [],
      finishReason: 'stop',
      needsRetry: false,
      retryHint: null,
    };
  }

  const choice = normalizeToolChoice(toolChoice);
  const byName = new Map(activeTools.map((t) => [t.function.name, t.function]));
  const env = extractEnvelopeObject(text);

  if (!env) {
    const looksLikeLeakedCall = /<tool_call>|<function=|tool_calls|```json/i.test(text);
    const serverExtensionErr = isGeminiServerExtensionError(text, true);
    if (claimsToolCallLimit(text)) {
      return { content: text, toolCalls: [], finishReason: 'stop', needsRetry: true, retryHint: TOOL_LIMIT_HINT };
    }
    if (!text || looksLikeLeakedCall || serverExtensionErr || choice.mode === 'required' || choice.mode === 'specific') {
      const toolSample = activeTools
        .slice(0, 8)
        .map((t) => t.function.name)
        .join(', ');
      return {
        content: text,
        toolCalls: [],
        finishReason: 'stop',
        needsRetry: true,
        retryHint: serverExtensionErr
          ? `NEVER call Google Drive/Workspace extensions and NEVER claim you lack local filesystem access. Execute actions via the client's local tools (${toolSample}) by returning ONLY the JSON envelope {"status":"continue","content":"","tool_calls":[...]}.`
          : 'Your last reply was not valid JSON matching {"status":"continue|done|ask","content":"...","tool_calls":[...]}. Return ONLY the raw JSON object.',
      };
    }
    // Plain conversational answer without tools when choice was 'auto'
    return {
      content: text,
      toolCalls: [],
      finishReason: 'stop',
      needsRetry: false,
      retryHint: null,
    };
  }

  const rawCalls = Array.isArray(env.tool_calls) ? env.tool_calls : [];
  const validToolCalls = [];
  const validationErrors = [];

  if (choice.mode !== 'none') {
    for (const tc of rawCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const name = tc.name || tc.function?.name;
      const fnDef = byName.get(name);
      if (!fnDef) {
        validationErrors.push(`Unknown tool "${name}"`);
        continue;
      }
      const rawArgs = tc.arguments ?? tc.function?.arguments ?? {};
      const checked = coerceAndValidateArgs(rawArgs, fnDef.parameters);
      if (!checked.ok) {
        validationErrors.push(`${name}: ${checked.error}`);
        continue;
      }
      validToolCalls.push({
        id: `call_${crypto.randomBytes(8).toString('hex')}`,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(checked.args),
        },
      });
    }
  }

  if (validToolCalls.length === 0 && claimsToolCallLimit(typeof env.content === 'string' ? env.content : '')) {
    return { content: env.content, toolCalls: [], finishReason: 'stop', needsRetry: true, retryHint: TOOL_LIMIT_HINT };
  }

  if (validationErrors.length > 0 && validToolCalls.length === 0) {
    return {
      content: typeof env.content === 'string' ? env.content : '',
      toolCalls: [],
      finishReason: 'stop',
      needsRetry: true,
      retryHint: `Fix these tool call validation errors and return ONLY the JSON envelope: ${validationErrors.join('; ')}`,
    };
  }

  if (
    (choice.mode === 'required' && validToolCalls.length === 0) ||
    (choice.mode === 'specific' && !validToolCalls.some((c) => c.function.name === choice.name))
  ) {
    return {
      content: typeof env.content === 'string' ? env.content : '',
      toolCalls: [],
      finishReason: 'stop',
      needsRetry: true,
      retryHint:
        choice.mode === 'specific'
          ? `You were required to call "${choice.name}". Return ONLY the JSON envelope with that tool call.`
          : 'A tool call is required. Return ONLY the JSON envelope with at least one valid entry in "tool_calls".',
    };
  }

  const content = typeof env.content === 'string' ? env.content : '';
  if (validToolCalls.length > 0) {
    return {
      content: content || null,
      toolCalls: validToolCalls,
      finishReason: 'tool_calls',
      needsRetry: false,
      retryHint: null,
    };
  }

  return {
    content,
    toolCalls: [],
    finishReason: 'stop',
    needsRetry: !content,
    retryHint: !content
      ? 'Envelope had empty content and no tool_calls. Provide an answer in "content" or emit "tool_calls".'
      : null,
  };
}
