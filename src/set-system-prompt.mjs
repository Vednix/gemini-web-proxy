#!/usr/bin/env node
/**
 * gemini-web set-system-prompt - manage default system prompt(s) for requests
 * that send none: GEMINI_WEB_SYSTEM_PROMPT and GEMINI_WEB_SYSTEM_PROMPT_<MODEL>.
 * Supports single-line with `\n` or `@path/to/prompt.txt`.
 *
 * Exits with 3 ("Back") when cancelled without changes.
 */
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, readJsonSafe } from './lib/config.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import { KNOWN_MODELS_FALLBACK, normalizeCatalogModels, parseAccountModels } from './lib/models.mjs';
import {
  readCustomSystemPrompt,
  resolveSystemPromptMode,
  SYSTEM_PROMPT_KEY,
  SYSTEM_PROMPT_MODE_KEY,
  systemPromptKey,
  writeCustomSystemPrompt,
} from './lib/system-prompt.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';

const args = process.argv.slice(2);
const ui = createTui();
const short = (text) => (text.length > 70 ? `${text.slice(0, 67)}...` : text);
const asSetting = (text) => {
  const val = String(text ?? '').replace(/\r?\n/g, '\\n').trim();
  return /^(['"]).*\1$/.test(val) ? `"${val}"` : val;
};

function flag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function listAvailableIds(config) {
  const cached = normalizeCatalogModels(readJsonSafe(config.modelsCacheFile));
  const models = cached?.models?.length
    ? cached.models.filter((m) => m.unlocked !== false)
    : parseAccountModels(null, null).models;
  const ids = (models.length > 0 ? models : KNOWN_MODELS_FALLBACK.map((m) => ({
    id: m.slugBase,
  }))).map((m) => m.id);
  return [...new Set(ids)];
}

function currentPrompts(config, ids) {
  const general = process.env[SYSTEM_PROMPT_KEY] ?? readCustomSystemPrompt(config) ?? '';
  const perModel = ids
    .map((id) => [id, process.env[systemPromptKey(id)] ?? ''])
    .filter(([, val]) => Boolean(val));
  return { general, perModel };
}

function modeSummaryText(mode) {
  if (mode === 'fallback') return 'fallback (only used when app sends NO system prompt)';
  if (mode === 'override') return 'override (REPLACES app system prompt — may break coding agents!)';
  return 'prepend (default: placed BEFORE the app prompt so both apply cleanly)';
}

function showPrompts(config, ids) {
  const { general, perModel } = currentPrompts(config, ids);
  const mode = resolveSystemPromptMode();
  if (args.includes('--json')) {
    console.log(JSON.stringify({ mode, general, perModel: Object.fromEntries(perModel) }, null, 2));
    return;
  }
  ui.section('System prompt settings');
  console.log(`   ${ui.dim('Mode'.padEnd(32))} ${modeSummaryText(mode)}`);
  console.log(`   ${ui.dim('Every model'.padEnd(32))} ${general ? short(general) : ui.dim('none')}`);
  for (const [id, val] of perModel) {
    console.log(`   ${ui.dim(id.padEnd(32))} ${short(val)}`);
  }
}

function saveEnv(updates) {
  const savedFile = writeEnvValues(updates, envFilePath());
  console.log(ui.dim(`  saved in ${savedFile}`));
}

async function pickModel(rl, ids) {
  ids.forEach((id, i) => {
    const val = process.env[systemPromptKey(id)];
    const pad = String(i + 1).padStart(2);
    console.log(`   ${ui.violet(`${pad})`)} ${id}${val ? `  ${ui.dim(short(val))}` : ''}`);
  });
  const ans = (await rl.question(ui.prompt('Model number', 'Enter: back'))).trim();
  const idx = Number(ans) - 1;
  return Number.isInteger(idx) && idx >= 0 && idx < ids.length ? ids[idx] : null;
}

async function askPromptText(rl, label) {
  console.log(ui.dim('  One line. Use \\n for newlines, or @path/to/file.txt to load from a file.'));
  console.log(ui.dim(`  Active mode: ${modeSummaryText(resolveSystemPromptMode())}`));
  return (await rl.question(ui.prompt(`Prompt for ${label}`, 'Enter: back'))).trim();
}

async function askInteractive(config, ids) {
  const rl = lineReader();
  try {
    showPrompts(config, ids);
    const { general, perModel } = currentPrompts(config, ids);
    ui.section('What do you want to do?');
    ui.option(1, 'Set the prompt for every model');
    ui.option(2, 'Set the prompt for one model', '(overrides the global prompt)');
    ui.option(3, 'Choose how proxy prompt combines with app prompts', '(prepend / fallback / override)');
    if (general || perModel.length > 0) ui.option(4, 'Remove a prompt');
    ui.option(0, 'Back', '(change nothing)');

    const choice = (await rl.question(ui.prompt('Choose', '0'))).trim();
    if (choice === '1') {
      const text = await askPromptText(rl, 'every model');
      if (!text) return false;
      saveEnv({ [SYSTEM_PROMPT_KEY]: asSetting(text) });
      if (existsSync(config.systemPromptFile)) {
        try { unlinkSync(config.systemPromptFile); } catch {}
      }
      console.log(`  ${ui.green('[ok]')} every model: ${short(text)}`);
      return true;
    }
    if (choice === '2') {
      const id = await pickModel(rl, ids);
      if (!id) return false;
      const text = await askPromptText(rl, id);
      if (!text) return false;
      saveEnv({ [systemPromptKey(id)]: asSetting(text) });
      console.log(`  ${ui.green('[ok]')} ${id}: ${short(text)}`);
      return true;
    }
    if (choice === '3') {
      ui.section('How should your custom prompt interact with OpenCode / OpenCodex / Traycer?');
      ui.option(1, 'Prepend (recommended)', 'Proxy prompt runs BEFORE the app prompt — preserves agent tools');
      ui.option(2, 'Fallback only', 'Proxy prompt runs ONLY if the client app sent no system prompt');
      ui.option(3, 'Override', 'Replaces the app prompt completely (may break coding agents)');
      ui.option(0, 'Back');
      const mChoice = (await rl.question(ui.prompt('Choose', '1'))).trim();
      if (mChoice === '0' || !mChoice) return false;
      const nextMode = mChoice === '2' ? 'fallback' : mChoice === '3' ? 'override' : 'prepend';
      saveEnv({ [SYSTEM_PROMPT_MODE_KEY]: nextMode === 'prepend' ? null : nextMode });
      console.log(`  ${ui.green('[ok]')} mode: ${modeSummaryText(nextMode)}`);
      return true;
    }
    if (choice === '4' && (general || perModel.length > 0)) {
      const entries = [
        ...(general ? [['every model', SYSTEM_PROMPT_KEY, general]] : []),
        ...perModel.map(([id, val]) => [id, systemPromptKey(id), val]),
      ];
      ui.section('Which one to remove?');
      entries.forEach(([label, , val], i) => ui.option(i + 1, label, short(val)));
      ui.option(0, 'Back');
      const idx = Number((await rl.question(ui.prompt('Choose', '0'))).trim()) - 1;
      if (!(idx >= 0 && idx < entries.length)) return false;
      saveEnv({ [entries[idx][1]]: null });
      if (entries[idx][1] === SYSTEM_PROMPT_KEY) writeCustomSystemPrompt(config, '');
      console.log(`  ${ui.green('[ok]')} removed prompt for ${entries[idx][0]}`);
      return true;
    }
    return false;
  } finally {
    rl.close();
  }
}

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      `Usage: gemini-web-system-prompt [--list | --show | --set <text> | --all <text> | --model <id> <text> | --file <path> | --clear | --remove]`,
    );
    return;
  }

  const config = loadConfig();
  const ids = listAvailableIds(config);

  if (args.includes('--list') || args.includes('--show')) {
    showPrompts(config, ids);
    return;
  }

  const targetModel = flag('model');
  if (args.includes('--clear') || args.includes('--remove')) {
    if (targetModel) {
      saveEnv({ [systemPromptKey(targetModel)]: null });
    } else {
      saveEnv({ [SYSTEM_PROMPT_KEY]: null });
      writeCustomSystemPrompt(config, '');
    }
    console.log(JSON.stringify({ ok: true, cleared: targetModel || 'all' }));
    return;
  }

  const setVal = flag('set') ?? flag('all');
  if (setVal !== undefined) {
    saveEnv({ [SYSTEM_PROMPT_KEY]: asSetting(setVal) });
    writeCustomSystemPrompt(config, '');
    console.log(JSON.stringify({ ok: true, key: SYSTEM_PROMPT_KEY, length: setVal.length }));
    return;
  }

  if (targetModel) {
    const val = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--model').join(' ');
    if (!val.trim()) throw new Error('Prompt text is empty (use --remove to clear)');
    const k = systemPromptKey(targetModel);
    saveEnv({ [k]: asSetting(val) });
    console.log(JSON.stringify({ ok: true, key: k, length: val.length }));
    return;
  }

  const fileVal = flag('file');
  if (fileVal !== undefined) {
    const srcPath = path.resolve(fileVal);
    const content = readFileSync(srcPath, 'utf8');
    const saved = writeCustomSystemPrompt(config, content);
    saveEnv({ [SYSTEM_PROMPT_KEY]: `@${srcPath}` });
    console.log(JSON.stringify({ ok: true, length: saved.length, file: srcPath }));
    return;
  }

  if (!(await askInteractive(config, ids))) {
    console.log(ui.dim('  nothing changed'));
    process.exitCode = BACK;
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
