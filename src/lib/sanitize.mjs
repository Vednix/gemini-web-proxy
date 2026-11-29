export function stripNullBytes(text) {
  return String(text ?? '').replace(/\u0000/g, '');
}

/**
 * Escapes raw newlines/tabs/control chars appearing inside JSON string literals
 * while leaving structural whitespace outside quotes untouched.
 */
export function repairJsonControlChars(input) {
  const src = stripNullBytes(input);
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const code = src.charCodeAt(i);

    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }

    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }

    if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }

  return out;
}

export function estimateTextTokens(text) {
  const s = stripNullBytes(text);
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / 4));
}

export function estimatePromptTokens(messages = []) {
  let tokens = 0;
  for (const msg of messages) {
    if (!msg) continue;
    tokens += 4; // message framing overhead
    const content = msg.content;
    if (typeof content === 'string') {
      tokens += estimateTextTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' || part.type === 'input_text') {
          tokens += estimateTextTokens(part.text || '');
        } else if (part.type === 'image_url' || part.type === 'input_image') {
          tokens += 258;
        } else if (part.type === 'file' || part.type === 'input_file') {
          tokens += 512;
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      tokens += estimateTextTokens(JSON.stringify(msg.tool_calls));
    }
  }
  return tokens;
}
