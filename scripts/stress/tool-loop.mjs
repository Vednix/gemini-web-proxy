#!/usr/bin/env node
/**
 * Multi-turn tool-calling stress test against a running gemini-web-proxy.
 *
 * Plays the agent side of an OpenCode/Codex-style loop with real file tools inside a temporary
 * sandbox: the model must list a folder, read a file, write a new file and then answer. Every
 * tool call is checked against its JSON schema; the run fails on malformed calls, unknown tools,
 * or when the task is not completed within the step budget.
 *
 * Usage: node scripts/stress/tool-loop.mjs [--base http://127.0.0.1:4458/v1] [--model gemini-4-hydrogen]
 *          [--effort low|medium|high] [--runs 3] [--steps 8] [--stream] [--api-key KEY]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const BASE = opt('base', process.env.GEMINI_PROXY_URL || 'http://127.0.0.1:4458/v1').replace(/\/$/, '');
const MODEL = opt('model', 'gemini-4-hydrogen');
const EFFORT = opt('effort', 'low');
const RUNS = Number(opt('runs', 3));
const STEPS = Number(opt('steps', 8));
const STREAM = argv.includes('--stream');
const KEY = opt('api-key', process.env.GEMINI_WEB_API_KEY || '');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List the files in a folder of the workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file in the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
];

function checkArgs(name, args) {
  const spec = TOOLS.find((t) => t.function.name === name)?.function.parameters;
  if (!spec) return `unknown tool ${name}`;
  for (const req of spec.required) {
    if (typeof args?.[req] !== 'string') return `${name}: missing/invalid "${req}"`;
  }
  return null;
}

function runTool(root, name, args) {
  const target = path.resolve(root, String(args.path || '.').replace(/^[/\\]+/, ''));
  if (!target.startsWith(root)) return 'error: path outside workspace';
  if (name === 'list_files') {
    return existsSync(target) ? readdirSync(target).join('\n') || '(empty)' : 'error: no such folder';
  }
  if (name === 'read_file') return existsSync(target) ? readFileSync(target, 'utf8') : 'error: no such file';
  if (name === 'write_file') {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, args.content);
    return `wrote ${args.content.length} characters to ${args.path}`;
  }
  return 'error: unknown tool';
}

async function chat(messages) {
  const body = { model: MODEL, reasoning_effort: EFFORT, messages, tools: TOOLS, tool_choice: 'auto', stream: STREAM };
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  if (!STREAM) {
    const json = await res.json();
    return { message: json.choices[0].message, served: json.gemini_web?.served_model, fallback: json.gemini_web?.fallback_from };
  }
  // Rebuild the assistant message from SSE deltas (content + tool_calls).
  const text = await res.text();
  const message = { role: 'assistant', content: '', tool_calls: [] };
  let served = null;
  let fallback = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const chunk = JSON.parse(line.slice(6));
    if (chunk.gemini_web) {
      served = chunk.gemini_web.served_model;
      fallback = chunk.gemini_web.fallback_from || null;
    }
    const delta = chunk.choices?.[0]?.delta || {};
    if (delta.content) message.content += delta.content;
    for (const tc of delta.tool_calls || []) {
      const slot = (message.tool_calls[tc.index] ||= { id: tc.id, type: 'function', function: { name: '', arguments: '' } });
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.function.name += tc.function.name;
      if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
    }
  }
  if (message.tool_calls.length === 0) delete message.tool_calls;
  return { message, served, fallback };
}

async function oneRun(n) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gwp-stress-'));
  const secret = `K-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  mkdirSync(path.join(root, 'notes'));
  writeFileSync(path.join(root, 'notes', 'brief.txt'), `The project code is ${secret}. Keep it exact.\n`);
  const messages = [
    { role: 'system', content: 'You are a coding agent working in a workspace through the provided tools only.' },
    {
      role: 'user',
      content:
        'Look in the "notes" folder, read the file you find there, then create "result.txt" in the workspace root ' +
        'containing exactly the project code from that file and nothing else. When done, reply with the code.',
    },
  ];
  const log = [];
  const started = Date.now();
  try {
    for (let step = 1; step <= STEPS; step++) {
      const t = Date.now();
      const { message, served, fallback } = await chat(messages);
      const calls = message.tool_calls || [];
      log.push(`step ${step}: ${((Date.now() - t) / 1000).toFixed(1)}s ${calls.length ? calls.map((c) => c.function.name).join(',') : 'answer'}${served ? ` [${served}${fallback ? ` fallback from ${fallback}` : ''}]` : ''}`);
      messages.push({ role: 'assistant', content: message.content || '', ...(calls.length ? { tool_calls: calls } : {}) });
      if (calls.length === 0) {
        const written = existsSync(path.join(root, 'result.txt')) ? readFileSync(path.join(root, 'result.txt'), 'utf8').trim() : null;
        const ok = written === secret && String(message.content || '').includes(secret);
        return { n, ok, reason: ok ? 'completed' : `final answer without the expected file/content (file=${JSON.stringify(written)})`, log, secs: (Date.now() - started) / 1000 };
      }
      for (const call of calls) {
        let args;
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          return { n, ok: false, reason: `malformed JSON arguments for ${call.function.name}`, log, secs: (Date.now() - started) / 1000 };
        }
        const problem = checkArgs(call.function.name, args);
        if (problem) return { n, ok: false, reason: problem, log, secs: (Date.now() - started) / 1000 };
        messages.push({ role: 'tool', tool_call_id: call.id, content: runTool(root, call.function.name, args) });
      }
    }
    return { n, ok: false, reason: `not finished within ${STEPS} steps`, log, secs: (Date.now() - started) / 1000 };
  } catch (err) {
    return { n, ok: false, reason: err.message, log, secs: (Date.now() - started) / 1000 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const results = [];
for (let i = 1; i <= RUNS; i++) {
  const r = await oneRun(i);
  results.push(r);
  console.log(`run ${i}: ${r.ok ? 'PASS' : 'FAIL'} (${r.secs.toFixed(1)}s) ${r.reason}`);
  for (const line of r.log) console.log(`   ${line}`);
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} runs passed (${MODEL}, effort ${EFFORT}, ${STREAM ? 'stream' : 'non-stream'})`);
process.exitCode = passed === results.length ? 0 : 1;
