#!/usr/bin/env node
import { findChromeExecutable } from './lib/browser-signin.mjs';
import { loadConfig } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import {
  findInstalledPortableChrome,
  installPortableChrome,
  readPortableChromeMetadata,
} from './lib/portable-chrome.mjs';

loadEnvFiles();

async function main() {
  const args = new Set(process.argv.slice(2));
  const config = loadConfig();

  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-browser [--status | --install [--force] | --path]

Manages the isolated portable Chrome for Testing runtime inside configDir/chromium.

Options:
  --status   Show active system/portable Chrome paths and metadata (default)
  --install  Download and install official Chrome for Testing portable binary
  --force    Re-download portable Chrome even if already installed
  --path     Print the active Chrome executable path`);
    return;
  }

  if (args.has('--install')) {
    const res = await installPortableChrome(config.configDir, { force: args.has('--force') });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  const portablePath = findInstalledPortableChrome(config.configDir);
  const activePath = findChromeExecutable(config.chromePath, config.configDir);

  if (args.has('--path')) {
    if (!activePath) {
      console.error('No Chrome/Chromium binary found. Run `gemini-web-browser --install`.');
      process.exit(1);
    }
    console.log(activePath);
    return;
  }

  const meta = readPortableChromeMetadata(config.configDir);
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        activeExecutable: activePath || null,
        portableInstalled: Boolean(portablePath),
        portablePath: portablePath || null,
        portableVersion: meta?.version || null,
        configDir: config.configDir,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`Browser setup failed: ${err.message}`);
  process.exit(1);
});
