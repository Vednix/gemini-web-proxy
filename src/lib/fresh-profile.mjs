import { existsSync, renameSync, rmSync } from 'node:fs';
import { interactiveSignIn } from './browser-signin.mjs';

/**
 * Sign in on a brand-new browser profile, keeping the old one until the new sign-in succeeds
 * (restored on failure). Measured 2026-11-30: an old proxy profile answered with 50-78s
 * first-reply delays and stalls, while a fresh sign-in of the same account mostly answered in
 * 3-10s. Google may ask for a captcha during the fresh sign-in.
 */
export async function signInWithFreshProfile(cfg, signIn = interactiveSignIn, opts = {}) {
  const old = existsSync(cfg.profileDir) ? `${cfg.profileDir}.old-${Date.now()}` : null;
  if (old) renameSync(cfg.profileDir, old);
  try {
    const res = await signIn(cfg, opts);
    if (old) rmSync(old, { recursive: true, force: true });
    return res;
  } catch (err) {
    if (old) {
      rmSync(cfg.profileDir, { recursive: true, force: true });
      renameSync(old, cfg.profileDir);
    }
    throw err;
  }
}
