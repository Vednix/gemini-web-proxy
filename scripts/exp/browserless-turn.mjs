#!/usr/bin/env node
// EXPERIMENT: one turn with no browser at all (session.json + RotateCookies + GET /app + headers built in Node).
//   node scripts/exp/browserless-turn.mjs --session <session.json> [--model 56fdd199312815e2] [--thinking medium] [--prompt text]
import { HttpSession } from '../../src/lib/http-session.mjs';
import { getHttpClient, runHttpTurn } from '../../src/lib/http-transport.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const sess = new HttpSession({ sessionFile: opt('session'), log: { debug: (m) => console.error(m), warn: (m) => console.error(m) } });
const model = { modelId: opt('model', '56fdd199312815e2'), thinkingKey: opt('thinking', 'medium'), name: 'model' };
const t0 = Date.now();
const context = await sess.context(model, { temporaryChat: true });
const contextMs = Date.now() - t0;
const turn = await runHttpTurn({ context, prompt: opt('prompt', 'What is 17*23? Answer with just the number.'), model, client: await getHttpClient(), contextMs });
console.log(JSON.stringify({ contextMs, served: turn.servedModelLabel, level: turn.servedThinkingLevel, timings: turn.timings, text: turn.text.slice(0, 200) }));
process.exit(0);
