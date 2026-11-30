#!/usr/bin/env node
import {
  exportSessionBundle,
  importSessionBundle,
  interactiveSignIn,
  refreshSessionFromProfile,
} from './lib/browser-signin.mjs';
import { loadConfig, parseCliOverrides, readJsonSafe } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';
import { createTui } from './lib/tui.mjs';

loadEnvFiles();

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] || '' : '';
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const config = loadConfig(process.env, parseCliOverrides(argv));

  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-login [--refresh | --status | --vnc [--vnc-port 5999] | --x11 | --export <file> | --import <file>]

Options:
  (default)        Launch isolated Chrome for interactive sign-in (auto-detects desktop / SSH X11 / headless VNC)
  --vnc            Force headless Xvnc + browser noVNC display sign-in for SSH servers
  --x11            Force SSH X11 forwarded window (MobaXterm / ssh -X)
  --vnc-port N     Localhost VNC port (default: 5999)
  --refresh        Refresh session cookies, model catalog, and quotas from saved browser profile
  --status         Print sanitized session, quota, and unlocked model status
  --export <file>  Export portable session bundle (0600) — Note: cross-OS cookies may be revoked by Google
  --import <file>  Import session bundle, validate live account status, and populate models cache`);
    return;
  }

  if (args.has('--status')) {
    const session = readJsonSafe(config.sessionFile);
    const catalog = readJsonSafe(config.modelsCacheFile);
    const unlocked = (catalog?.models || []).filter((m) => m.unlocked !== false);
    console.log(
      JSON.stringify(
        {
          authenticated: Boolean(session?.cookies?.length),
          sessionUpdatedAt: session?.updatedAt || null,
          cookieCount: session?.cookies?.length || 0,
          tier: catalog?.tier || null,
          quota: catalog?.quota || null,
          unlockedModels: unlocked.map((m) => m.id),
          tools: catalog?.tools
            ? {
                image: catalog.tools.image?.enabled ?? false,
                video: catalog.tools.video?.enabled ?? false,
                music: catalog.tools.music?.enabled ?? false,
              }
            : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (args.has('--export')) {
    const outPath = readFlagValue(argv, '--export');
    if (!outPath) throw new Error('Specify an output file path after --export');
    process.stderr.write(
      'Warning: Moving cookies across different operating systems (e.g., Windows -> Linux) may trigger Google session revocation. Native sign-in (--vnc or --x11) on the host machine is recommended.\n',
    );
    const savedTo = exportSessionBundle(config, outPath);
    console.log(JSON.stringify({ ok: true, exportedTo: savedTo }, null, 2));
    return;
  }

  if (args.has('--import')) {
    const inPath = readFlagValue(argv, '--import');
    if (!inPath) throw new Error('Specify an input file path after --import');
    process.stderr.write(
      'Note: If Google revokes a cross-OS imported session, run `gemini-web-login --vnc` or `--x11` directly on this machine.\n',
    );
    const imported = await importSessionBundle(config, inPath);
    const unlocked = imported.catalog.models.filter((m) => m.unlocked !== false);
    console.log(
      JSON.stringify(
        {
          ok: true,
          tier: imported.catalog.tier,
          cookieCount: imported.cookieCount,
          unlockedModels: unlocked.map((m) => m.id),
          quota: imported.catalog.quota || null,
        },
        null,
        2,
      ),
    );
    return;
  }

  const vncPort = Number(readFlagValue(argv, '--vnc-port')) || 5999;
  const result = args.has('--refresh')
    ? await refreshSessionFromProfile(config)
    : await interactiveSignIn(config, {
        vnc: args.has('--vnc'),
        x11: args.has('--x11'),
        vncPort,
      });

  const unlocked = result.catalog.models.filter((m) => m.unlocked !== false);
  if (process.stdout.isTTY && !args.has('--json')) {
    const ui = createTui();
    const quota = result.catalog.quota?.fiveHour;
    const quotaPart = quota ? `, 5h quota ${quota.remaining}/${quota.total}` : '';
    console.log(
      `  ${ui.green('[ok]')} Signed in (${result.catalog.tier}, ${unlocked.length} models unlocked${quotaPart})`,
    );
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        tier: result.catalog.tier,
        cookieCount: result.cookieCount,
        unlockedModelCount: unlocked.length,
        unlockedModels: unlocked.map((m) => m.id),
        quota: result.catalog.quota || null,
        mediaTools: {
          image: result.catalog.tools.image.enabled,
          video: result.catalog.tools.video.enabled,
          music: result.catalog.tools.music.enabled,
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`Login failed: ${err.message}`);
  process.exit(1);
});
