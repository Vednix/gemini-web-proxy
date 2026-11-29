import { repairJsonControlChars, stripNullBytes } from './sanitize.mjs';

export function stripTrailingCommas(jsonText) {
  const src = String(jsonText || '');
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j++;
      if (src[j] === '}' || src[j] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

export function extractBalancedJson(text) {
  const src = stripNullBytes(text).trim();
  if (!src) return null;

  // Prefer explicit ```json fenced blocks if present
  const fenceMatches = [...src.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)];
  for (const m of fenceMatches) {
    const inner = m[1]?.trim();
    if (inner && (inner.startsWith('{') || inner.startsWith('['))) {
      return inner;
    }
  }

  const firstObj = src.indexOf('{');
  const firstArr = src.indexOf('[');
  let start = -1;
  if (firstObj >= 0 && firstArr >= 0) start = Math.min(firstObj, firstArr);
  else start = Math.max(firstObj, firstArr);
  if (start < 0) return null;

  const openChar = src[start];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }

  // Fallback truncated slice from start
  return src.slice(start);
}

export function readLenientJson(text) {
  const clean = stripNullBytes(text).trim();
  if (!clean) return null;

  const candidates = [clean];
  const extracted = extractBalancedJson(clean);
  if (extracted && extracted !== clean) candidates.push(extracted);

  for (const cand of candidates) {
    for (const attempt of [
      cand,
      repairJsonControlChars(cand),
      stripTrailingCommas(repairJsonControlChars(cand)),
    ]) {
      try {
        return JSON.parse(attempt);
      } catch {
        // Continue trying progressively relaxed repairs
      }
    }
  }

  return null;
}

export function extractEnvelopeObject(text) {
  const parsed = readLenientJson(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed;
  }
  return null;
}
