import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEXT = /\.(mjs|js|md|py|ps1|sh|json|ya?ml)$/i;
const SKIP = new Set(['.git', 'node_modules']);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (TEXT.test(name)) yield full;
  }
}

// A "\a" or "\b" typed through a shell/heredoc once turned into BEL/backspace bytes and broke
// the Windows menu path to src\advanced-settings.mjs; keep every text file free of them.
test('repository text files contain no stray control characters', () => {
  const offenders = [];
  for (const file of walk(root)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(line.replace(/\r$/, ''))) {
        offenders.push(`${path.relative(root, file)}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});
