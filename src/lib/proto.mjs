export function readVarint(buf, pos) {
  let res = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const byte = BigInt(buf[pos++]);
    res |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) {
      const value = res <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(res) : res.toString();
      return [value, pos];
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error('Protobuf varint overflow');
    }
  }
  throw new Error('Unexpected EOF reading protobuf varint');
}

export function pbFields(buf) {
  const fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const [tag, afterTag] = readVarint(buf, pos);
    pos = afterTag;
    const tagNum = typeof tag === 'number' ? tag : Number(BigInt(tag));
    const fn = tagNum >>> 3;
    const wt = tagNum & 7;
    if (fn === 0) throw new Error('Invalid protobuf field number 0');

    let val;
    if (wt === 0) {
      [val, pos] = readVarint(buf, pos);
    } else if (wt === 1) {
      if (pos + 8 > buf.length) throw new Error('Unexpected EOF reading 64-bit field');
      val = buf.subarray(pos, pos + 8);
      pos += 8;
    } else if (wt === 2) {
      const [len, afterLen] = readVarint(buf, pos);
      pos = afterLen;
      const byteLen = Number(len);
      if (byteLen < 0 || pos + byteLen > buf.length) {
        throw new Error('Unexpected EOF reading length-delimited field');
      }
      val = buf.subarray(pos, pos + byteLen);
      pos += byteLen;
    } else if (wt === 5) {
      if (pos + 4 > buf.length) throw new Error('Unexpected EOF reading 32-bit field');
      val = buf.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wt}`);
    }

    let list = fields.get(fn);
    if (!list) {
      list = [];
      fields.set(fn, list);
    }
    list.push({ wt, val });
  }
  return fields;
}

export function getMsg(fields, fn) {
  const entry = fields?.get(fn)?.[0];
  if (!entry || entry.wt !== 2) return null;
  try {
    return pbFields(entry.val);
  } catch {
    return null;
  }
}

export function getAllMsgs(fields, fn) {
  const entries = fields?.get(fn);
  if (!entries?.length) return [];
  const out = [];
  for (const entry of entries) {
    if (entry.wt !== 2) continue;
    try {
      out.push(pbFields(entry.val));
    } catch {
      // Skip malformed nested message
    }
  }
  return out;
}

export function getBytes(fields, fn) {
  const entry = fields?.get(fn)?.[0];
  return entry?.wt === 2 ? entry.val : null;
}

export function getStr(fields, fn) {
  const buf = getBytes(fields, fn);
  return buf ? buf.toString('utf8') : null;
}

export function getAllStrs(fields, fn) {
  const entries = fields?.get(fn);
  if (!entries?.length) return [];
  return entries.filter((e) => e.wt === 2).map((e) => e.val.toString('utf8'));
}

export function getInt(fields, fn) {
  const entry = fields?.get(fn)?.[0];
  return entry?.wt === 0 ? entry.val : null;
}

function isPrintableUtf8(buf) {
  if (!buf.length) return true;
  const str = buf.toString('utf8');
  if (str.includes('\uFFFD')) return false;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return false;
    }
  }
  return true;
}

export function pbDecode(buf, depth = 0) {
  const fields = pbFields(buf);
  const out = {};
  for (const [fn, entries] of fields.entries()) {
    const key = `f${fn}`;
    const mapped = entries.map(({ wt, val }) => {
      if (wt === 0) return val;
      if (wt === 1 || wt === 5) return `0x${val.toString('hex')}`;
      if (val.length === 0) return '';
      if (isPrintableUtf8(val)) return val.toString('utf8');
      if (depth < 8) {
        try {
          const nested = pbDecode(val, depth + 1);
          if (Object.keys(nested).length > 0) return nested;
        } catch {
          // Fall back to hex summary
        }
      }
      return `0x${val.toString('hex')}`;
    });
    out[key] = mapped.length === 1 ? mapped[0] : mapped;
  }
  return out;
}

function collectMediaUrls(buf, outSet, depth = 0) {
  if (!buf || buf.length === 0 || depth > 10) return;

  let parsedChildren = null;
  try {
    const fields = pbFields(buf);
    if (fields.size > 0) {
      parsedChildren = fields;
    }
  } catch {
    parsedChildren = null;
  }

  if (parsedChildren) {
    let hadLengthField = false;
    for (const entries of parsedChildren.values()) {
      for (const entry of entries) {
        if (entry.wt === 2) {
          hadLengthField = true;
          collectMediaUrls(entry.val, outSet, depth + 1);
        }
      }
    }
    if (hadLengthField) return;
  }

  // Leaf string buffer: extract strictly ASCII-safe URLs cleanly bounded by field length
  if (!isPrintableUtf8(buf)) return;
  const str = buf.toString('utf8');
  for (const match of str.matchAll(/https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g)) {
    const url = match[0];
    if (
      url.includes('googleusercontent.com') ||
      url.includes('ggpht.com') ||
      url.includes('lh3.google') ||
      url.includes('storage.googleapis.com')
    ) {
      outSet.add(url);
    }
  }
}

// Gemini grounds answers about uploaded files with inline markers such as
// "[cite_start]...[cite: 1, 2]" that its own UI renders as chips. API clients get
// them as literal text, so they are removed. While a reply is still streaming, a
// trailing partial marker ("[ci", "[cite: 1") is held back so it is never emitted
// and then retracted.
const CITE_MARKER = /[ \t]*\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|\[cite_(?:start|end)\]/g;
const PARTIAL_CITE_TAIL = /\[(?:c(?:i(?:t(?:e(?:_[a-z]*|:[\d,\s]*)?)?)?)?)?$/;

export function stripCitationMarkers(text, { partial = false } = {}) {
  if (!text || !text.includes('[')) return text;
  let out = text.replace(CITE_MARKER, '');
  if (partial) out = out.replace(PARTIAL_CITE_TAIL, '');
  return out;
}

const MEDIA_HOST_RE = /googleusercontent\.com|ggpht\.com|lh3\.google|storage\.googleapis\.com/;

function collectJsonMediaUrls(node, out, depth = 0) {
  if (node == null || depth > 12) return;
  if (typeof node === 'string') {
    for (const m of node.matchAll(/https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g)) {
      if (MEDIA_HOST_RE.test(m[0])) out.add(m[0]);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const v of node) collectJsonMediaUrls(v, out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const v of Object.values(node)) collectJsonMediaUrls(v, out, depth + 1);
  }
}

function thoughtsText(mr) {
  const pick = (t) => {
    if (t == null) return '';
    if (typeof t === 'string') return t;
    if (Array.isArray(t)) return t.map(pick).filter(Boolean).join('\n\n');
    if (typeof t === 'object') return pick(t.text ?? t.content ?? t.summary ?? t.thoughts ?? t.parts ?? null);
    return '';
  };
  const text = pick(mr?.thoughts) || pick(mr?.structuredThought);
  return text || null;
}

/**
 * Gemini's new UI (rolled out from 2026-12-01) streams replies over
 * geminiweb-pa.clients6.google.com/v1/executeGraphqlStream: WebChannel frames whose payload is
 * { subscriptionId, event: { payloadJson } } and payloadJson is JSON with data.generate
 * { phase: ROUTED|STREAMING|COMPLETED, conversationId, requestId, turn.response { modelResponses[]
 * { textResponse.text (cumulative markdown), thoughts, completeness }, finalResponse,
 * modelAttributionName, thinkingLevel } }. Returns the same shape as decodeStreamFrame so the
 * engine handles both UIs alike; null for frames that carry no turn data.
 */
export function decodeGraphqlFrame(payload) {
  const json = payload?.event?.payloadJson;
  if (typeof json !== 'string') return null;
  let g;
  try {
    g = JSON.parse(json)?.data?.generate;
  } catch {
    return null;
  }
  if (!g || typeof g !== 'object') return null;
  const resp = g.turn?.response || {};
  const responses = Array.isArray(resp.modelResponses) ? resp.modelResponses : [];
  const mr = responses.find((r) => r?.responseId && r.responseId === resp.selectedResponseId) || responses[0] || null;
  const finished =
    g.phase === 'COMPLETED' || (resp.finalResponse === true && mr?.completeness?.state === 'STATE_COMPLETE');
  const rawText = mr?.textResponse?.text ?? (typeof mr?.markdownResponse === 'string' ? mr.markdownResponse : mr?.markdownResponse?.text) ?? null;
  const mediaUrls = new Set();
  if (mr) collectJsonMediaUrls(mr.attachments ?? null, mediaUrls);
  if (mr) collectJsonMediaUrls(mr.clientImmersiveArtifactContents ?? null, mediaUrls);
  if (resp.selectedParsedResponse) collectJsonMediaUrls(resp.selectedParsedResponse, mediaUrls);
  let errorMessage = null;
  if (g.error) errorMessage = typeof g.error === 'string' ? g.error : g.error.message || JSON.stringify(g.error).slice(0, 300);
  else if (resp.responseFailed) errorMessage = typeof resp.responseFailed === 'string' ? resp.responseFailed : JSON.stringify(resp.responseFailed).slice(0, 300);
  else if (resp.responseAborted) errorMessage = 'Gemini aborted the response';
  return {
    terminal: false,
    graphql: true,
    phase: g.phase || null,
    cid: g.conversationId || null,
    rid: g.requestId || null,
    rcid: resp.selectedResponseId || mr?.responseId || null,
    text: rawText == null ? null : stripCitationMarkers(rawText, { partial: !finished }),
    thoughts: thoughtsText(mr),
    finishCode: finished ? 2 : null,
    finished,
    mediaUrls: [...mediaUrls],
    servedModelId: null,
    servedModelLabel: resp.modelAttributionName || null,
    servedModelNumber: null,
    servedThinkingLevel: resp.thinkingLevel || null,
    errorMessage,
  };
}

/** Decode one WebChannel payload from either Gemini UI (base64 protobuf or GraphQL JSON). */
export function decodeAnyFrame(payload) {
  if (payload && typeof payload === 'object') return decodeGraphqlFrame(payload);
  return decodeStreamFrame(payload);
}

export function decodeStreamFrame(base64Payload) {
  if (!base64Payload || base64Payload === 'noop' || base64Payload === 'CgA=') {
    return null;
  }
  if (base64Payload === 'IgA=') {
    return { terminal: true };
  }

  let raw;
  try {
    raw = Buffer.from(base64Payload, 'base64');
  } catch {
    return null;
  }
  if (raw.length === 0) return null;

  let root;
  try {
    root = pbFields(raw);
  } catch {
    return null;
  }

  const envelope = getMsg(getMsg(getMsg(getMsg(getMsg(root, 2), 7), 1), 4), 4);
  if (!envelope) return null;

  const convPair = getMsg(envelope, 2);
  const cid = getStr(convPair, 1);
  const rid = getStr(convPair, 2);

  const cand = getMsg(envelope, 5);
  const rcid = getStr(cand, 1);
  const text = getStr(getMsg(cand, 2), 1);
  const finishCode = getInt(getMsg(cand, 9), 1);
  const thoughts = getStr(getMsg(getMsg(cand, 38), 1), 1);

  const mediaUrls = new Set();
  const richEntries = cand?.get(13) || [];
  for (const entry of richEntries) {
    if (entry.wt === 2) {
      collectMediaUrls(entry.val, mediaUrls, 0);
    }
  }

  return {
    terminal: false,
    cid: cid || null,
    rid: rid || null,
    rcid: rcid || null,
    text: text == null ? null : stripCitationMarkers(text, { partial: finishCode !== 2 }),
    thoughts: thoughts ?? null,
    finishCode: finishCode ?? null,
    finished: finishCode === 2,
    mediaUrls: [...mediaUrls],
    servedModelId: getStr(envelope, 40),
    servedModelLabel: getStr(envelope, 43),
    servedModelNumber: getInt(envelope, 59),
    servedThinkingLevel: getInt(envelope, 60),
  };
}

export class WebChannelStreamParser {
  constructor() {
    this.buffer = '';
  }

  feed(chunk) {
    this.buffer += String(chunk);
    const items = [];

    while (this.buffer.length > 0) {
      this.buffer = this.buffer.replace(/^[\r\n\s]+/, '');
      if (!this.buffer.length) break;

      const nlIdx = this.buffer.indexOf('\n');
      if (nlIdx < 0) break;

      const lenLine = this.buffer.slice(0, nlIdx).trim();
      if (!/^\d+$/.test(lenLine)) {
        // Skip unexpected leading line (e.g. XSSI prefix) and continue resyncing
        this.buffer = this.buffer.slice(nlIdx + 1);
        continue;
      }

      const expectedLen = Number(lenLine);
      const payloadStart = nlIdx + 1;
      // A frame is a JSON array. Digits followed by anything else are text from the middle of a
      // frame (a stream joined mid-way): skip the line instead of waiting for that many characters.
      let p = payloadStart;
      while (p < this.buffer.length && /\s/.test(this.buffer[p])) p++;
      const firstChar = this.buffer[p];
      if (firstChar !== undefined && firstChar !== '[') {
        this.buffer = this.buffer.slice(nlIdx + 1);
        continue;
      }
      if (this.buffer.length - payloadStart < expectedLen) {
        break;
      }

      const jsonText = this.buffer.slice(payloadStart, payloadStart + expectedLen);
      this.buffer = this.buffer.slice(payloadStart + expectedLen);

      try {
        const parsed = JSON.parse(jsonText);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const seq = entry[0];
            const payload = Array.isArray(entry[1]) ? entry[1][0] : entry[1];
            items.push({ seq, payload, rawEntry: entry });
          }
        }
      } catch {
        // Malformed frame JSON; continue parsing subsequent frames
      }
    }

    return items;
  }
}

export function computeTextDelta(previous, current) {
  const prev = previous || '';
  const next = current || '';
  if (!next) return { delta: '', nextText: prev };
  if (next.startsWith(prev)) {
    return { delta: next.slice(prev.length), nextText: next };
  }
  // An older frame delivered again (WebChannel re-sends frames when a stream is re-opened):
  // nothing new. Adopting its shorter text made the next frame re-send everything after it,
  // so streaming clients got the answer duplicated many times over.
  if (prev.startsWith(next)) {
    return { delta: '', nextText: prev };
  }
  let common = 0;
  const max = Math.min(prev.length, next.length);
  while (common < max && prev[common] === next[common]) {
    common++;
  }
  // Only treat slight suffix edits cleanly; otherwise emit remaining tail
  return { delta: next.slice(common), nextText: next };
}
