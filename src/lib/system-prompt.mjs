import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { expandHome, writeSecretFile } from './env.mjs';

export const SYSTEM_PROMPT_KEY = 'GEMINI_WEB_SYSTEM_PROMPT';
export const SYSTEM_PROMPT_MODE_KEY = 'GEMINI_WEB_SYSTEM_PROMPT_MODE';
export const SYSTEM_PROMPT_MODES = ['prepend', 'fallback', 'override'];

export function resolveSystemPromptMode(env = process.env) {
  const raw = String(env[SYSTEM_PROMPT_MODE_KEY] || '').trim().toLowerCase();
  if (raw === 'fallback' || raw === 'override') return raw;
  return 'prepend';
}

export function systemPromptKey(modelId) {
  return `${SYSTEM_PROMPT_KEY}_${String(modelId || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}`;
}

export function expandPromptValue(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value.startsWith('@') && value.length > 1) {
    const filePath = path.resolve(expandHome(value.slice(1).trim()));
    if (existsSync(filePath)) {
      try {
        return readFileSync(filePath, 'utf8').trim();
      } catch {
        return '';
      }
    }
    return '';
  }
  return value.replace(/\\n/g, '\n');
}

export function readCustomSystemPrompt(config) {
  const filePath = config?.systemPromptFile;
  if (!filePath || !existsSync(filePath)) return '';
  try {
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

export function resolveSystemPrompt(config, modelId = '', env = process.env, thinkingKey = '') {
  if (modelId && thinkingKey) {
    const levelVal = env[systemPromptKey(`${modelId}-${thinkingKey}`)];
    if (levelVal) {
      const expanded = expandPromptValue(levelVal);
      if (expanded) return expanded;
    }
  }
  if (modelId) {
    const modelVal = env[systemPromptKey(modelId)];
    if (modelVal) {
      const expanded = expandPromptValue(modelVal);
      if (expanded) return expanded;
    }
    const baseId = String(modelId).replace(/-(low|medium|high)$/i, '');
    if (baseId && baseId !== modelId) {
      const baseVal = env[systemPromptKey(baseId)];
      if (baseVal) {
        const expanded = expandPromptValue(baseVal);
        if (expanded) return expanded;
      }
    }
  }
  if (env[SYSTEM_PROMPT_KEY]) {
    const expanded = expandPromptValue(env[SYSTEM_PROMPT_KEY]);
    if (expanded) return expanded;
  }
  return readCustomSystemPrompt(config);
}

export function writeCustomSystemPrompt(config, text) {
  const filePath = config?.systemPromptFile;
  if (!filePath) throw new Error('systemPromptFile path is not configured');
  const trimmed = String(text ?? '').trim();
  if (!trimmed) {
    if (existsSync(filePath)) unlinkSync(filePath);
    return '';
  }
  writeSecretFile(filePath, `${trimmed}\n`);
  return trimmed;
}
