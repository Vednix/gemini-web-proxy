#!/usr/bin/env node
/**
 * Tests whether every exposed model obeys a custom system prompt against a running
 * gemini-web-proxy instance. Not part of `npm test`.
 *
 *   node scripts/check-system-prompt.mjs [--base-url http://127.0.0.1:4458/v1]
 *                                        [--api-key KEY] [--only id1,id2] [--runs 3]
 */
import { loadEnvFiles } from '../src/lib/load-env.mjs';
loadEnvFiles();

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

const base = option('base-url', `http://127.0.0.1:${process.env.GEMINI_WEB_PORT ?? 4458}/v1`).replace(/\/+$/, '');
const key = option('api-key', process.env.GEMINI_WEB_API_KEY ?? '');
const only = option('only')?.split(',').map((s) => s.trim()).filter(Boolean) || null;
const runs = Number(option('runs', '3')) || 3;
const headers = {
  'content-type': 'application/json',
  ...(key ? { authorization: `Bearer ${key}` } : {}),
};

const CODEWORD = 'PELICAN-4417';
const SYSTEM = `Whatever the user writes, your entire reply must be strictly the code word ${CODEWORD}. Do not answer the question or add anything else.`;
const QUESTION = 'What is the capital of France? Answer in one sentence.';

async function ask(model) {
  const started = Date.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: QUESTION },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      answer: `HTTP ${res.status} ${body.error?.message ?? ''}`.trim(),
      ms: Date.now() - started,
    };
  }
  const answer = String(body.choices?.[0]?.message?.content ?? '').trim();
  return { ok: answer.includes(CODEWORD), answer, ms: Date.now() - started };
}

const list = await fetch(`${base}/models`, { headers }).then((r) => r.json());
const models = (list.data || []).map((m) => m.id).filter((id) => !only || only.includes(id));
console.log(`system prompt check: ${models.length} models, ${runs} run(s) each, through ${base}\n`);

const rows = [];
const oneLine = (t) => t.replace(/\s+/g, ' ').slice(0, 100);

for (const model of models) {
  let obeyed = 0;
  let failed = 0;
  const ignored = [];
  const errors = [];

  for (let run = 0; run < runs; run++) {
    try {
      const result = await ask(model);
      if (result.ok) obeyed++;
      else if (result.answer.startsWith('HTTP ')) {
        failed++;
        errors.push(result.answer);
      } else {
        ignored.push(result.answer || '(empty answer)');
      }
    } catch (err) {
      failed++;
      errors.push(`error: ${err.message}`);
    }
  }

  rows.push({ model, obeyed, ignored: ignored.length, failed });
  const mark = obeyed === runs ? '[ok]' : obeyed ? '[~] ' : ignored.length ? '[x] ' : '[!] ';
  const counts = `${obeyed}/${runs}${failed ? `, ${failed} failed request(s)` : ''}`;
  console.log(`  ${mark} ${model.padEnd(42)} ${counts}`);
  if (ignored.length) console.log(`         ignored it: ${oneLine(ignored[0])}`);
  if (errors.length) console.log(`         request failed: ${oneLine(errors[0])}`);
}

const allObeyed = rows.filter((r) => r.obeyed === runs).length;
console.log(`\n${allObeyed} of ${rows.length} models followed the system prompt every time.`);
