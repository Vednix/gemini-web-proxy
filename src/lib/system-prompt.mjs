import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { writeSecretFile } from './env.mjs';

export function readCustomSystemPrompt(config) {
  const filePath = config?.systemPromptFile;
  if (!filePath || !existsSync(filePath)) return '';
  try {
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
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
