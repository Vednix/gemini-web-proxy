#!/usr/bin/env node
/**
 * gemini-web settings - "Advanced settings" menu: transport, attestation, privacy, parallel tabs, stalled-reply
 * watchdog, fallback model, reply timeout and temporary chats, all stored in <configDir>/env.
 *
 * Exits with 0 when something changed (installer menus restart the proxy), 3 for "Back".
 * Non-interactive: --list prints current values; --set KEY=VALUE writes one setting.
 */
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { clampTabsPerAccount, MAX_TABS_PER_ACCOUNT, recommendTabsPerAccount } from './lib/config.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';

const ui = createTui();
const OFF_RE = /^(0|off|false|no|none)$/i;

/** Each setting: env key, label, how to show the current value, and how to parse a new one. */
const SETTINGS = [
  {
    key: 'GEMINI_WEB_TRANSPORT',
    label: 'How text turns reach Gemini',
    hint: 'http (sends the request itself: faster, up to ~250k tokens read whole) or page (types into the Gemini page); images/video always use the page',
    show: (v) => (/^http$/i.test(String(v ?? '')) ? 'http' : 'page'),
    parse: (input) => (/^(http|page)$/i.test(input) ? input.toLowerCase() : undefined),
  },
  {
    key: 'GEMINI_WEB_ATTESTATION',
    label: 'Attest HTTP turns with the browser (BotGuard)',
    hint: 'auto: Chromium only for Neon turns (Neon needs it); on: every turn; off: never (no browser at all, Neon refuses)',
    show: (v) => (OFF_RE.test(String(v ?? 'auto')) ? 'off' : /^(1|on|yes|true|all)$/i.test(String(v ?? '')) ? 'on' : 'auto'),
    parse: (input) => (OFF_RE.test(input) ? 'off' : /^(1|on|yes|true|all)$/i.test(input) ? 'on' : /^auto$/i.test(input) ? 'auto' : undefined),
  },
  {
    key: 'GEMINI_WEB_HTTP_CLIENT',
    label: 'Network client for HTTP turns',
    hint: 'https (Node) or cycletls (Chrome TLS fingerprint; needs `npm install cycletls`, see docs/HTTP-TRANSPORT.md)',
    show: (v) => (/^cycletls$/i.test(String(v ?? '')) ? 'cycletls' : 'https'),
    parse: (input) => (/^(https|cycletls)$/i.test(input) ? input.toLowerCase() : undefined),
  },
  {
    key: 'GEMINI_WEB_EXPOSE_EMAIL',
    label: 'Show account emails in /v1/quota and /v1/accounts',
    hint: 'on/off; off masks them as ab***@gmail.com (never shown on /health)',
    show: (v) => (OFF_RE.test(String(v ?? '1')) ? 'off' : 'on'),
    parse: (input) => (OFF_RE.test(input) ? '0' : /^(1|on|yes|true)$/i.test(input) ? '1' : undefined),
  },
  {
    key: 'GEMINI_WEB_TABS_PER_ACCOUNT',
    label: 'Parallel Gemini tabs per account',
    hint: `1-${MAX_TABS_PER_ACCOUNT}; each extra tab ~0.3 GB RAM and runs one more reply at the same time`,
    show: (v) => String(clampTabsPerAccount(v ?? recommendTabsPerAccount())),
    parse: (input) => {
      const n = Number(input);
      return Number.isInteger(n) && n >= 1 && n <= MAX_TABS_PER_ACCOUNT ? String(n) : undefined;
    },
  },
  {
    key: 'GEMINI_WEB_FIRST_FRAME_TIMEOUT_MS',
    label: 'Give up on a reply that has not started after (seconds)',
    hint: '0 = never; a stalled reply is retried once (default 90)',
    show: (v) => (v === undefined ? '90' : String(Math.round(Number(v) / 1000))),
    parse: (input) => {
      const n = Number(input);
      return Number.isFinite(n) && n >= 0 && n <= 600 ? String(Math.round(n * 1000)) : undefined;
    },
  },
  {
    key: 'GEMINI_WEB_STALL_FALLBACK',
    label: 'Model to retry on when the requested one stalls',
    hint: 'a model id such as gemini-4-hydrogen, or off (retries the same model)',
    show: (v) => (v === undefined ? 'gemini-4-hydrogen' : OFF_RE.test(v) ? 'off' : v),
    parse: (input) => (OFF_RE.test(input) ? 'off' : /^[a-z0-9][a-z0-9.\-]*$/i.test(input) ? input.toLowerCase() : undefined),
  },
  {
    key: 'GEMINI_WEB_TIMEOUT_MS',
    label: 'Maximum wait for new reply output (seconds)',
    hint: '30-1800 (default 300)',
    show: (v) => (v === undefined ? '300' : String(Math.round(Number(v) / 1000))),
    parse: (input) => {
      const n = Number(input);
      return Number.isFinite(n) && n >= 30 && n <= 1800 ? String(Math.round(n * 1000)) : undefined;
    },
  },
  {
    key: 'GEMINI_WEB_TEMP_CHAT',
    label: 'Use Gemini temporary chats',
    hint: 'on keeps proxy conversations out of your Gemini history (default on)',
    show: (v) => (OFF_RE.test(String(v ?? '1')) ? 'off' : 'on'),
    parse: (input) => (OFF_RE.test(input) ? '0' : /^(1|on|yes|true)$/i.test(input) ? '1' : undefined),
  },
];

function currentValues(env = process.env) {
  return SETTINGS.map((s) => ({ ...s, value: s.show(env[s.key]) }));
}

function setOne(key, rawValue) {
  const setting = SETTINGS.find((s) => s.key === key);
  if (!setting) throw new Error(`unknown setting ${key} (${SETTINGS.map((s) => s.key).join(', ')})`);
  const parsed = setting.parse(String(rawValue).trim());
  if (parsed === undefined) throw new Error(`invalid value for ${key}: ${rawValue} (${setting.hint})`);
  writeEnvValues({ [key]: parsed }, envFilePath());
  process.env[key] = parsed;
  return parsed;
}

async function interactive() {
  const rl = lineReader();
  let changed = false;
  try {
    for (;;) {
      ui.section('Advanced settings');
      const rows = currentValues();
      rows.forEach((row, i) => ui.option(i + 1, `${row.label}: ${ui.green(row.value)}`, `(${row.hint})`));
      ui.option(0, 'Back');
      const pick = Number((await rl.question(ui.prompt('Choose', '0'))).trim());
      const row = rows[pick - 1];
      if (!row) break;
      const answer = (await rl.question(ui.prompt(`New value for "${row.label}"`, row.value))).trim();
      if (!answer || answer === row.value) continue;
      try {
        setOne(row.key, answer);
        changed = true;
        console.log(`  ${ui.green('[ok]')} ${row.label}: ${row.show(process.env[row.key])}`);
      } catch (err) {
        console.log(`  ${ui.yellow('[!]')}  ${err.message}`);
      }
    }
  } finally {
    rl.close();
  }
  if (changed) console.log(ui.dim('   The proxy restarts to apply the new settings.'));
  return changed;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: gemini-web-settings [--list | --set KEY=VALUE]');
    return;
  }
  if (args.includes('--list')) {
    for (const row of currentValues()) console.log(`${row.key}=${row.value}`);
    return;
  }
  const setIdx = args.indexOf('--set');
  if (setIdx >= 0) {
    const pair = String(args[setIdx + 1] || '');
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error('--set expects KEY=VALUE');
    console.log(`${pair.slice(0, eq)}=${setOne(pair.slice(0, eq), pair.slice(eq + 1))}`);
    return;
  }
  if (!(await interactive())) process.exitCode = BACK;
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
