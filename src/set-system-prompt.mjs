#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { readCustomSystemPrompt, writeCustomSystemPrompt } from './lib/system-prompt.mjs';

loadEnvFiles();

const args = process.argv.slice(2);
const config = loadConfig();

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: gemini-web-system-prompt [--show | --set <text> | --file <path> | --clear]`);
  process.exit(0);
}

if (args.includes('--clear')) {
  writeCustomSystemPrompt(config, '');
  console.log(JSON.stringify({ ok: true, cleared: true, file: config.systemPromptFile }));
  process.exit(0);
}

const setIdx = args.indexOf('--set');
if (setIdx >= 0) {
  const val = args[setIdx + 1] ?? '';
  const saved = writeCustomSystemPrompt(config, val);
  console.log(JSON.stringify({ ok: true, length: saved.length, file: config.systemPromptFile }));
  process.exit(0);
}

const fileIdx = args.indexOf('--file');
if (fileIdx >= 0) {
  const srcPath = path.resolve(args[fileIdx + 1] || '');
  const content = readFileSync(srcPath, 'utf8');
  const saved = writeCustomSystemPrompt(config, content);
  console.log(JSON.stringify({ ok: true, length: saved.length, file: config.systemPromptFile }));
  process.exit(0);
}

const current = readCustomSystemPrompt(config);
console.log(JSON.stringify({ file: config.systemPromptFile, configured: Boolean(current), content: current }, null, 2));
