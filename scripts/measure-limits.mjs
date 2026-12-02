#!/usr/bin/env node
/**
 * Measures how much input a model really reads and how much output it writes, through a running
 * gemini-web-proxy. Not part of `npm test`; every run spends the account's quota.
 *
 *   node scripts/measure-limits.mjs context --model gemini-4-hydrogen --tokens 100000,300000
 *   node scripts/measure-limits.mjs output  --model gemini-4-hydrogen [--lines 30000] [--format list|numbers]
 *
 * Options: --base-url http://127.0.0.1:4458/v1, --api-key KEY, --account <id> (X-Gemini-Account),
 *          --effort low|medium|high, --out <file.jsonl> (one JSON line per run is appended).
 *
 * Context: a code word on the first line, a MARKER line every ~5k tokens and numbered records in
 * between; the question at the end asks for the code word, the first and last marker seen, one
 * record about 3% in, copied word for word (a summary keeps none of those), and the two marker
 * numbers left out of the sequence (a search through the file cannot find what is absent). Sizes are the proxy's
 * own token estimate (characters / 4, what clients compact on).
 *
 * Output: a numbered list the model is asked to write in full; reports the characters, the last
 * number reached and an estimated token count (Gemini's tokenizer splits digits one per token).
 */
import { appendFileSync } from 'node:fs';
import { loadEnvFiles } from '../src/lib/load-env.mjs';
loadEnvFiles();

const args = process.argv.slice(2);
const mode = args[0];
const option = (name, fallback) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};
if (!['context', 'output'].includes(mode)) {
  console.error('usage: measure-limits.mjs context|output --model <id> [--tokens a,b,c] [--lines N]');
  process.exit(2);
}

const base = option('base-url', `http://127.0.0.1:${process.env.GEMINI_WEB_PORT ?? 4458}/v1`).replace(/\/+$/, '');
const key = option('api-key', process.env.GEMINI_WEB_API_KEY ?? '');
const model = option('model', 'gemini-4-hydrogen');
const account = option('account', '');
const effort = option('effort', '');
const out = option('out', '');
const headers = {
  'content-type': 'application/json',
  ...(key ? { authorization: `Bearer ${key}` } : {}),
  ...(account ? { 'x-gemini-account': account } : {}),
};

// Deterministic pseudo-random filler, so a record cannot be guessed from its neighbours.
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}
const CITIES = ['Lisbon', 'Osaka', 'Quito', 'Tallinn', 'Accra', 'Hobart', 'Recife', 'Bergen', 'Tucson', 'Izmir', 'Perth', 'Leeds'];
const GOODS = ['copper wire', 'olive oil', 'glass beads', 'cotton rope', 'tin plates', 'cedar planks', 'wool socks', 'brass hinges', 'rice paper', 'iron nails'];
const COLORS = ['amber', 'teal', 'crimson', 'ivory', 'olive', 'slate', 'violet', 'ochre'];

function buildContextPrompt(tokens, seed = 1) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const targetChars = tokens * 4;
  const codeWord = `${pick(['ZEPHYR', 'MARLIN', 'QUARTZ', 'BISON', 'NIMBUS', 'FALCON'])}-${1000 + Math.floor(r() * 9000)}`;
  const lines = [`CODE WORD: ${codeWord}. Remember it; you will be asked for it at the end.`, ''];
  let chars = lines.join('\n').length;
  let marker = 0;
  let record = 0;
  let sinceMarker = Infinity;
  const records = [];
  // Two marker numbers are left out (about 37% and 71% in). Naming them needs the whole text:
  // a search through the file finds the code word, a marker or a record, but not what is absent.
  const expectedMarkers = Math.max(3, Math.floor(targetChars / 20000) + 1);
  const skip = [...new Set([Math.round(expectedMarkers * 0.37), Math.round(expectedMarkers * 0.71)].map((n) => Math.max(2, n)))];
  const missing = [];
  const tailReserve = 900;
  while (chars < targetChars - tailReserve) {
    if (sinceMarker >= 20000) {
      marker += 1;
      if (skip.includes(marker)) {
        missing.push(marker);
        marker += 1;
      }
      const m = `=== MARKER ${String(marker).padStart(4, '0')} ===`;
      lines.push(m);
      chars += m.length + 1;
      sinceMarker = 0;
    }
    record += 1;
    const id = String(record).padStart(6, '0');
    const line = `Record ${id}: crate ${Math.floor(r() * 9000) + 1000} of ${pick(GOODS)} left the ${pick(CITIES)} depot on day ${Math.floor(r() * 365) + 1} under seal ${pick(COLORS)}-${Math.floor(r() * 0xffff).toString(16)}.`;
    lines.push(line);
    records.push(line);
    chars += line.length + 1;
    sinceMarker += line.length + 1;
  }
  const target = records[Math.max(0, Math.floor(records.length * 0.03))];
  const targetId = target.slice(7, 13);
  lines.push(
    '',
    'Answer five questions about the text above. Reply with only this JSON object and nothing else:',
    '{"code_word": "...", "first_marker": <number>, "last_marker": <number>, "record": "...", "missing_markers": [<numbers>]}',
    '1. code_word: the code word stated on the very first line of the text.',
    '2. first_marker: the number of the first "=== MARKER" line you can see.',
    '3. last_marker: the number of the last "=== MARKER" line you can see.',
    `4. record: Record ${targetId}, copied word for word, the whole line.`,
    '5. missing_markers: the "=== MARKER" lines count up by one; list every number that is skipped in that sequence.',
    'If you cannot see something, use null. Do not guess.',
  );
  return { prompt: lines.join('\n'), codeWord, markers: marker, target, missing: missing.filter((n) => n < marker) };
}

function buildOutputPrompt(n, format = 'list') {
  // "numbers": one line of bare numbers. On the new UI every stream update re-sends the whole
  // answer as a formatted tree (a node per list item): a long list made each poll ~270 MB and
  // stopped the stream, while plain text stays one text node.
  // "words": one paragraph of an English sentence (about 10 tokens per 44 characters), to tell a
  // token limit (digits are one token each) from a size limit.
  if (format === 'words') {
    return [
      `Write the sentence "the quick brown fox jumps over the lazy dog" ${n} times in a row, as one single paragraph, separated by single spaces, with no numbering.`,
      'Write every repetition. Do not skip, abbreviate, summarize, use "..." or a code block, and add no other text before or after. Long output is expected and supported.',
    ].join('\n');
  }
  if (format === 'numbers') {
    return [
      `Write every whole number from 1 to ${n} in order, separated by single spaces, all on one line.`,
      'Write every single number. Do not skip, abbreviate, summarize, use "..." or a code block, and add no other text before or after. Long output is expected and supported.',
    ].join('\n');
  }
  return [
    `Write a numbered list from 1 to ${n}, one item per line, in exactly this format:`,
    '1. apple',
    '2. apple',
    '3. apple',
    `... and so on up to ${n}. apple`,
    'Write every single line. Do not skip, abbreviate, summarize, use "..." or a code block, and add no other text before or after the list. Long output is expected and supported.',
  ].join('\n');
}

async function chat(prompt) {
  const body = { model, stream: true, messages: [{ role: 'user', content: prompt }] };
  if (effort) body.reasoning_effort = effort;
  const started = Date.now();
  let firstAt = null;
  const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok || !res.body) {
    return { error: `HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`, ms: Date.now() - started };
  }
  const servedModel = res.headers.get('x-gemini-served-model');
  const servedAccount = res.headers.get('x-gemini-account');
  let text = '';
  let reasoning = '';
  let finish = null;
  let error = null;
  let buf = '';
  const decoder = new TextDecoder();
  let lastProgress = 0;
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of ev.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.error) error = j.error.message || JSON.stringify(j.error);
        const c = j.choices?.[0];
        if (c?.delta?.content) {
          if (firstAt == null) firstAt = Date.now();
          text += c.delta.content;
        }
        if (c?.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
        if (c?.finish_reason) finish = c.finish_reason;
      }
    }
    if (process.stderr.isTTY && text.length - lastProgress > 20000) {
      lastProgress = text.length;
      process.stderr.write(`\r  ${text.length} chars, ${Math.round((Date.now() - started) / 1000)}s`);
    }
  }
  if (lastProgress) process.stderr.write('\n');
  return {
    text,
    reasoningChars: reasoning.length,
    finish,
    error,
    servedModel,
    servedAccount,
    ms: Date.now() - started,
    firstMs: firstAt ? firstAt - started : null,
  };
}

function parseAnswer(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

async function quota() {
  try {
    const r = await fetch(`${base.replace(/\/v1$/, '')}/health`, { headers });
    const j = await r.json();
    const acc = (j.accounts || []).map((a) => `${a.accountId}=${a.fiveHour?.remaining ?? '?'}`).join(' ');
    return acc || `${j.quota?.fiveHour?.remaining ?? '?'}`;
  } catch {
    return '?';
  }
}

function record(entry) {
  console.log(JSON.stringify(entry));
  if (out) appendFileSync(out, `${JSON.stringify(entry)}\n`);
}

if (mode === 'context' && option('write-prompt')) {
  // --write-prompt <file>: save the prompt for one size (first of --tokens) to try it by hand in a
  // normal browser, then print what a correct answer contains.
  const tokens = Number(option('tokens', '100000').split(',')[0]) || 100000;
  const t = buildContextPrompt(tokens, tokens);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(option('write-prompt'), t.prompt, 'utf8');
  console.log(JSON.stringify({ tokens, chars: t.prompt.length, codeWord: t.codeWord, lastMarker: t.markers, missing: t.missing, record: t.target }));
  process.exit(0);
}

if (mode === 'context') {
  const sizes = option('tokens', '100000').split(',').map((s) => Number(s.trim())).filter((n) => n > 0);
  for (const tokens of sizes) {
    const t = buildContextPrompt(tokens, tokens);
    const before = await quota();
    console.error(`context ${model} ~${tokens} tokens (${t.prompt.length} chars, ${t.markers} markers)...`);
    const r = await chat(t.prompt);
    const a = parseAnswer(r.text);
    record({
      mode,
      model,
      effort: effort || null,
      tokens,
      chars: t.prompt.length,
      markers: t.markers,
      codeWord: a ? a.code_word === t.codeWord : null,
      firstMarker: a?.first_marker ?? null,
      lastMarker: a?.last_marker ?? null,
      lastMarkerOk: a ? Number(a.last_marker) === t.markers : null,
      recordOk: a ? String(a.record || '').trim() === t.target : null,
      missing: t.missing,
      missingAnswer: a?.missing_markers ?? null,
      missingOk: a
        ? JSON.stringify([...(a.missing_markers || [])].map(Number).sort((x, y) => x - y)) === JSON.stringify(t.missing)
        : null,
      answer: a ? null : String(r.text || '').slice(0, 300),
      error: r.error,
      finish: r.finish,
      servedModel: r.servedModel,
      account: r.servedAccount,
      seconds: Math.round(r.ms / 1000),
      firstTokenSeconds: r.firstMs != null ? Math.round(r.firstMs / 1000) : null,
      quotaBefore: before,
      quotaAfter: await quota(),
      at: new Date().toISOString(),
    });
  }
} else {
  const n = Number(option('lines', '30000')) || 30000;
  const format = option('format', 'list');
  const before = await quota();
  console.error(`output ${model}: ${format} up to ${n}...`);
  const r = await chat(buildOutputPrompt(n, format));
  const nums =
    format === 'numbers'
      ? String(r.text).trim().split(/\s+/).filter((w) => /^\d+$/.test(w)).map(Number)
      : [...String(r.text).matchAll(/^\s*(\d+)\.\s/gm)].map((m) => Number(m[1]));
  const digits = (String(r.text).match(/\d/g) || []).length;
  const lines = String(r.text).split('\n').filter((l) => l.trim()).length;
  const sentences = (String(r.text).match(/the quick brown fox jumps over the lazy dog/gi) || []).length;
  record({
    mode,
    format,
    model,
    effort: effort || null,
    asked: n,
    chars: r.text.length,
    lines,
    lastNumber: nums.length ? nums[nums.length - 1] : null,
    // Every number once and in order: a duplicated or rewound stream shows up here.
    inOrder: nums.length > 0 && nums.every((v, i) => v === i + 1 || (i === nums.length - 1 && String(i + 1).startsWith(String(v)))),
    endsMidLine:
      format === 'numbers' ? !String(r.text).trim().endsWith(String(n)) : !/\bapple\s*$/.test(String(r.text)),
    // Gemini's tokenizer splits every digit into its own token; ". apple\n" is about 3 more per
    // line, a separating space about 1 per number.
    estTokens: format === 'numbers' ? digits + nums.length : digits + lines * 3,
    charsOver4: Math.round(r.text.length / 4),
    ...(format === 'words' ? { sentences, estTokens: sentences * 10 } : {}),
    reasoningChars: r.reasoningChars,
    tail: String(r.text).slice(-160),
    error: r.error,
    finish: r.finish,
    servedModel: r.servedModel,
    account: r.servedAccount,
    seconds: Math.round(r.ms / 1000),
    quotaBefore: before,
    quotaAfter: await quota(),
    at: new Date().toISOString(),
  });
}
