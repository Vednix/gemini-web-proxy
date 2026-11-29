#!/usr/bin/env node
import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, readJsonSafe } from './lib/config.mjs';
import { writeSecretJson } from './lib/env.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { filterModels, parseSelectionList } from './lib/model-filter.mjs';

loadEnvFiles();

const args = process.argv.slice(2);
const config = loadConfig();
const selectionFile = path.join(config.configDir, 'selected-models.json');
const catalog = readJsonSafe(config.modelsCacheFile);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: gemini-web-models [--list | --select id1,id2 | --all]`);
  process.exit(0);
}

if (args.includes('--all')) {
  if (existsSync(selectionFile)) unlinkSync(selectionFile);
  console.log(JSON.stringify({ ok: true, mode: 'all-unlocked', selectionFile }));
  process.exit(0);
}

const selectIdx = args.indexOf('--select');
if (selectIdx >= 0) {
  const raw = args[selectIdx + 1] || '';
  const list = parseSelectionList(raw);
  if (list.length === 0) {
    console.error('Provide comma-separated model IDs after --select');
    process.exit(1);
  }
  if (catalog?.models?.length) {
    const matched = filterModels(catalog.models, list);
    if (matched.length === 0) {
      console.error('None of the specified model IDs matched unlocked models in cache.');
      process.exit(1);
    }
  }
  writeSecretJson(selectionFile, list);
  console.log(JSON.stringify({ ok: true, selected: list, selectionFile }, null, 2));
  process.exit(0);
}

const currentSelection = parseSelectionList(readJsonSafe(selectionFile));
const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
const active = filterModels(unlocked, currentSelection);

console.log(
  JSON.stringify(
    {
      tier: catalog?.tier || null,
      selectedFilter: currentSelection.length > 0 ? currentSelection : 'ALL_UNLOCKED',
      activeModels: active.map((m) => ({ id: m.id, name: m.name, thinking: m.thinkingLabel })),
      allUnlocked: unlocked.map((m) => ({ id: m.id, name: m.name, thinking: m.thinkingLabel })),
    },
    null,
    2,
  ),
);
