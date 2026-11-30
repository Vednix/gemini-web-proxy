import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const shPath = fileURLToPath(new URL('../install.sh', import.meta.url));
const ps1Path = fileURLToPath(new URL('../install.ps1', import.meta.url));
const preflightPath = fileURLToPath(new URL('../src/preflight.mjs', import.meta.url));
const sh = readFileSync(shPath, 'utf8');
const ps1 = readFileSync(ps1Path, 'utf8');
const code = ps1.replace(/<#[\s\S]*?#>/g, '').replace(/(^|\s)#.*$/gm, '$1');

function findShBinary() {
  if (process.platform !== 'win32') return 'sh';
  const gitSh = 'C:\\Program Files\\Git\\bin\\sh.exe';
  return existsSync(gitSh) ? gitSh : null;
}

test('install.sh uses LF line endings and parses as POSIX sh', (t) => {
  assert.equal(sh.includes('\r'), false, 'install.sh must use LF line endings only');
  const shBin = findShBinary();
  if (!shBin) return t.skip('no POSIX sh binary found');
  const check = spawnSync(shBin, ['-n', shPath], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const help = spawnSync(shBin, [shPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Gemini Web Proxy/);
});

test('install.ps1 is ASCII-only, PowerShell 5.1 safe, and parses cleanly', () => {
  const nonAscii = [...ps1].findIndex((c) => c.charCodeAt(0) > 127);
  assert.equal(nonAscii, -1, `non-ASCII character at index ${nonAscii}`);
  assert.doesNotMatch(code, /^\s*exit\b|[;{]\s*exit\b/m);
  assert.doesNotMatch(code, /\?\?|\s&&\s|\s\|\|\s/);
  assert.doesNotMatch(code, /\$\w+\s*\?\s*[^:]+\s:\s/);

  const badColon = code
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) =>
      /\$[A-Za-z_]\w*:(?![A-Za-z_])/.test(line.replace(/\$(script|env|global|local|using|private):/gi, '')),
    );
  assert.deepEqual(badColon, [], 'Write ${name}: instead of "$name:"');

  if (process.platform === 'win32') {
    const parseCmd =
      '$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile(' +
      JSON.stringify(ps1Path) +
      ', [ref]$null, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { Write-Error $_ }; throw "Parse errors" }';
    const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', parseCmd], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  }
});

test('both installers point to Vednix/gemini-web-proxy on port 3458 and omit client --connect', () => {
  assert.match(sh, /github\.com\/Vednix\/gemini-web-proxy/);
  assert.match(ps1, /\$RepoSlug = 'Vednix\/gemini-web-proxy'/);
  assert.match(sh, /3458/);
  assert.match(ps1, /3458/);
  assert.doesNotMatch(sh, /--connect\b/);
  assert.doesNotMatch(ps1, /-ConnectTo\b/);
});

test('preflight reachability uses httpsRequest (128 KB header limit), not undici fetch()', () => {
  const preflight = readFileSync(preflightPath, 'utf8');
  assert.match(preflight, /httpsRequest\(/);
  assert.doesNotMatch(preflight, /\bfetch\s*\(\s*['"]https:\/\/gemini\.google\.com/);
});
