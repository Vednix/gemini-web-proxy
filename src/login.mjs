#!/usr/bin/env node
import { interactiveSignIn, refreshSessionFromProfile } from './lib/browser-signin.mjs';
import { loadConfig, readJsonSafe } from './lib/config.mjs';
import { loadEnvFiles } from './lib/load-env.mjs';

loadEnvFiles();

async function main() {
  const args = new Set(process.argv.slice(2));
  const config = loadConfig();

  if (args.has('--help') || args.has('-h')) {
    console.log(`Usage: gemini-web-login [--refresh | --status]

Options:
  (default)   Launch visible browser window to sign into gemini.google.com
  --refresh   Refresh session cookies and account model catalog from saved profile
  --status    Print sanitized session & model catalog status`);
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

  const result = args.has('--refresh')
    ? await refreshSessionFromProfile(config)
    : await interactiveSignIn(config);

  const unlocked = result.catalog.models.filter((m) => m.unlocked !== false);
  console.log(
    JSON.stringify(
      {
        ok: true,
        tier: result.catalog.tier,
        cookieCount: result.cookieCount,
        unlockedModelCount: unlocked.length,
        unlockedModels: unlocked.map((m) => m.id),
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
