#!/usr/bin/env node
/**
 * gemini-web choose-models - choose which models your apps see (`/v1/models`,
 * `/v1/images/models`, `/v1/videos/models`, and OpenCode sync). Writes
 * GEMINI_WEB_MODELS, GEMINI_WEB_IMAGE_MODELS, and GEMINI_WEB_VIDEO_MODELS to
 * `<configDir>/env`.
 *
 * Exits with 3 ("Back") when cancelled without saving so installer menus skip restart.
 */
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, readJsonSafe } from './lib/config.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import {
  filterModels,
  parseNumbers,
  parseSelectionList,
  resolveVisibleModels,
} from './lib/model-filter.mjs';
import { KNOWN_MODELS_FALLBACK, normalizeCatalogModels, parseAccountModels } from './lib/models.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';

const args = process.argv.slice(2);
const ui = createTui();

function flag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function getUnlockedCatalog(config) {
  const cached = normalizeCatalogModels(readJsonSafe(config.modelsCacheFile));
  if (cached?.models?.length) {
    return cached.models.filter((m) => m.unlocked !== false);
  }
  const fallback = parseAccountModels(null, null);
  return fallback.models.length > 0 ? fallback.models : KNOWN_MODELS_FALLBACK.map((m) => ({
    id: m.slugBase,
    name: m.label,
    thinkingLevels: m.supportsThinking ? ['low', 'medium', 'high'] : [],
    thinkingLabel: m.supportsThinking ? 'Medium' : null,
    unlocked: true,
  }));
}

function describeSelection(selectedIds, unlockedIds) {
  if (selectedIds.length === unlockedIds.length) return `all ${unlockedIds.length}`;
  if (selectedIds.length === 0) return 'none';
  return `${selectedIds.length} of ${unlockedIds.length}`;
}

function modelSelectionValue(selectedModels, unlockedModels) {
  const selIds = selectedModels.map((m) => m.id);
  const allIds = unlockedModels.map((m) => m.id);
  if (selIds.length === 0) return 'none';
  if (selIds.length === allIds.length && selIds.every((id) => allIds.includes(id))) {
    return 'all';
  }
  return selIds.join(',');
}

function printTextModelLine(m, index, chosenSet) {
  const levels = Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0
    ? ` (reasoning: ${m.thinkingLevels.join('/')})`
    : '';
  const pad = String(index + 1).padStart(2);
  console.log(
    `   ${ui.violet(`${pad})`)} ${ui.mark(chosenSet.has(m.id))} ${m.id}  ${ui.dim(`${m.name || m.id}${levels}`)}`,
  );
}

async function pickOneByOne(rl, unlocked, currentVisible) {
  const chosenSet = new Set(currentVisible.map((m) => m.id));
  unlocked.forEach((m, i) => printTextModelLine(m, i, chosenSet));
  for (;;) {
    console.log(ui.dim('  Type numbers to show, e.g. 1,3-5. Press Enter to keep current selection.'));
    const answer = (await rl.question(ui.prompt('Models to show', 'Enter keeps them'))).trim();
    if (!answer) return currentVisible;
    if (answer === '0') return null;
    const indexes = parseNumbers(answer, unlocked.length);
    if (indexes) return indexes.map((i) => unlocked[i]);
    console.log(`  ${ui.yellow('[!]')}  Use numbers from 1 to ${unlocked.length}, comma-separated or ranges like 2-5`);
  }
}

function listModels(config, unlocked) {
  const visible = resolveVisibleModels(unlocked, config);
  const imgDisabled = String(process.env.GEMINI_WEB_IMAGE_MODELS || '').trim().toLowerCase() === 'none';
  const vidDisabled = String(process.env.GEMINI_WEB_VIDEO_MODELS || '').trim().toLowerCase() === 'none';

  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        {
          textModels: visible.map((m) => m.id),
          allUnlocked: unlocked.map((m) => m.id),
          imageModels: imgDisabled ? 'none' : 'all',
          videoModels: vidDisabled ? 'none' : 'all',
        },
        null,
        2,
      ),
    );
    return;
  }

  const chosenSet = new Set(visible.map((m) => m.id));
  ui.section(`Text models (${describeSelection(visible.map((m) => m.id), unlocked.map((m) => m.id))})`);
  unlocked.forEach((m, i) => printTextModelLine(m, i, chosenSet));

  ui.section(`Image generation (${imgDisabled ? 'hidden' : 'enabled'})`);
  console.log(`   ${ui.violet(' 1)')} ${ui.mark(!imgDisabled)} gemini-image  ${ui.dim('Imagen / Gemini image generation & editing')}`);

  ui.section(`Video generation (${vidDisabled ? 'hidden' : 'enabled'})`);
  console.log(`   ${ui.violet(' 1)')} ${ui.mark(!vidDisabled)} gemini-video  ${ui.dim('Veo video generation (Pro / Ultra)')}`);
}

async function askInteractive(config, unlocked) {
  const rl = lineReader();
  try {
    let visible = resolveVisibleModels(unlocked, config);
    const thinkingOnly = unlocked.filter((m) => (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0) || m.id.endsWith('-high'));
    const fastOnly = unlocked.filter((m) => m.id === 'gemini-4-auto' || m.id === 'gemini-4-hydrogen' || m.id.includes('flash') || m.id.endsWith('-low'));
    let imgVal = String(process.env.GEMINI_WEB_IMAGE_MODELS || '').trim().toLowerCase() === 'none' ? 'none' : 'all';
    let vidVal = String(process.env.GEMINI_WEB_VIDEO_MODELS || '').trim().toLowerCase() === 'none' ? 'none' : 'all';

    console.log(ui.dim('  Hidden models are only left out of /v1/models and OpenCode; explicit requests still work.'));
    console.log(ui.dim('  Reasoning effort (low / medium / high) is chosen inside your app/UI on each model.'));

    ui.section(`Text models (now: ${describeSelection(visible.map((m) => m.id), unlocked.map((m) => m.id))})`);
    ui.option(1, `All ${unlocked.length} unlocked models`, '(default)');
    if (fastOnly.length > 0) ui.option(2, `Fast & everyday (${fastOnly.length})`, '(Auto, Hydrogen)');
    if (thinkingOnly.length > 0) ui.option(3, `Reasoning-capable (${thinkingOnly.length})`, '(Hydrogen, Neon, Carbon)');
    ui.option(4, 'Choose them one by one');
    ui.option(0, 'Back', '(change nothing)');
    const textChoice = (await rl.question(ui.prompt('Choose', 'Enter keeps it'))).trim();
    if (textChoice === '0') return null;
    if (textChoice === '1') visible = unlocked;
    else if (textChoice === '2' && fastOnly.length > 0) visible = fastOnly;
    else if (textChoice === '3' && thinkingOnly.length > 0) visible = thinkingOnly;
    else if (textChoice === '4') {
      const picked = await pickOneByOne(rl, unlocked, visible);
      if (!picked) return null;
      visible = picked;
    }

    ui.section(`Image generation (now: ${imgVal === 'none' ? 'hidden' : 'enabled'})`);
    ui.option(1, 'Show image model (gemini-image)', '(default)');
    ui.option(2, 'Hide from model lists');
    ui.option(0, 'Back', '(change nothing)');
    const imgChoice = (await rl.question(ui.prompt('Choose', 'Enter keeps it'))).trim();
    if (imgChoice === '0') return null;
    if (imgChoice === '1') imgVal = 'all';
    else if (imgChoice === '2') imgVal = 'none';

    ui.section(`Video generation (now: ${vidVal === 'none' ? 'hidden' : 'enabled'})`);
    ui.option(1, 'Show video model (gemini-video)', '(default)');
    ui.option(2, 'Hide from model lists');
    ui.option(0, 'Back', '(change nothing)');
    const vidChoice = (await rl.question(ui.prompt('Choose', 'Enter keeps it'))).trim();
    if (vidChoice === '0') return null;
    if (vidChoice === '1') vidVal = 'all';
    else if (vidChoice === '2') vidVal = 'none';

    return {
      textValue: modelSelectionValue(visible, unlocked),
      imgValue: imgVal,
      vidValue: vidVal,
      textCount: visible.length,
    };
  } finally {
    rl.close();
  }
}

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: gemini-web-models [--list [--json] | --select id1,id2 | --all | --text <val> --images <all|none> --videos <all|none>]`);
    return;
  }

  const config = loadConfig();
  const unlocked = getUnlockedCatalog(config);
  const legacyFile = path.join(config.configDir, 'selected-models.json');

  if (args.includes('--list')) {
    listModels(config, unlocked);
    return;
  }

  let textValue = null;
  let imgValue = null;
  let vidValue = null;
  let textCount = unlocked.length;

  if (args.includes('--all')) {
    textValue = 'all';
    imgValue = 'all';
    vidValue = 'all';
  } else if (args.includes('--select') || flag('text') !== undefined || flag('images') !== undefined || flag('videos') !== undefined) {
    const rawSelect = flag('select') ?? flag('text');
    if (rawSelect !== undefined) {
      const lower = String(rawSelect).trim().toLowerCase();
      if (lower === 'all' || lower === 'none' || lower === 'thinking' || lower === 'fast') {
        textValue = lower;
        textCount = resolveVisibleModels(unlocked, config, { GEMINI_WEB_MODELS: lower }).length;
      } else {
        const list = parseSelectionList(rawSelect);
        const matched = filterModels(unlocked, list);
        if (matched.length === 0) {
          throw new Error('None of the specified model IDs matched unlocked models.');
        }
        textValue = matched.map((m) => m.id).join(',');
        textCount = matched.length;
      }
    }
    if (flag('images') !== undefined) {
      imgValue = String(flag('images')).trim().toLowerCase() === 'none' ? 'none' : 'all';
    }
    if (flag('videos') !== undefined) {
      vidValue = String(flag('videos')).trim().toLowerCase() === 'none' ? 'none' : 'all';
    }
  } else {
    const res = await askInteractive(config, unlocked);
    if (!res) {
      console.log(ui.dim('  nothing changed'));
      process.exitCode = BACK;
      return;
    }
    ({ textValue, imgValue, vidValue, textCount } = res);
  }

  const updates = {};
  if (textValue !== null) updates.GEMINI_WEB_MODELS = textValue === 'all' ? null : textValue;
  if (imgValue !== null) updates.GEMINI_WEB_IMAGE_MODELS = imgValue === 'all' ? null : imgValue;
  if (vidValue !== null) updates.GEMINI_WEB_VIDEO_MODELS = vidValue === 'all' ? null : vidValue;

  const savedFile = writeEnvValues(updates, envFilePath());
  if (existsSync(legacyFile)) {
    try {
      unlinkSync(legacyFile);
    } catch {}
  }

  console.log(
    `\n  ${ui.green('[ok]')} text models: ${textCount}/${unlocked.length}; images: ${imgValue || 'unchanged'}; videos: ${vidValue || 'unchanged'}`,
  );
  console.log(ui.dim(`  saved in ${savedFile}`));
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
