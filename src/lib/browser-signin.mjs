import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { CdpClient, fetchJsonTargets, waitForDevToolsActivePort } from './cdp.mjs';
import { ensurePrivateDir, writeSecretJson } from './env.mjs';
import { fetchAccountStatus } from './http.mjs';
import { parseAccountModels } from './models.mjs';
import { findInstalledPortableChrome, installPortableChrome } from './portable-chrome.mjs';
import {
  chooseLinuxSignInTransport,
  chooseVncExposure,
  createSignInCancelledError,
  runHeadlessVncSignIn,
  waitForSignInBrowser,
} from './vnc-login.mjs';

export const DBSC_DISABLED_FEATURES = 'DeviceBoundSessions,BoundSessionCredentials,EnableBoundSessionCredentials';

/**
 * Launch flags that stop Chromium from advertising automation to the pages it loads:
 * without this, navigator.webdriver is true (even in a visible window) whenever DevTools drives it.
 * An automated session that self-identifies degrades on Gemini within hours (measured 2026-11-30).
 */
export const AUTOMATION_MASK_FLAGS = ['--disable-blink-features=AutomationControlled'];

/** Headless reports an 800x600 screen smaller than its own window; declare a common desktop screen. */
export const HEADLESS_SCREEN_FLAG = '--screen-info={0,0 1920x1080}';

export function linuxServerFlags(platform = process.platform, env = process.env, getuid = process.getuid) {
  if (platform !== 'linux') return [];
  const flags = ['--disable-dev-shm-usage', '--password-store=basic'];
  const uid = typeof getuid === 'function' ? getuid() : null;
  if (uid === 0 || env.GEMINI_WEB_NO_SANDBOX === '1') {
    flags.push('--no-sandbox');
  }
  return flags;
}

export function findChromeExecutable(preferredPath = '', configDir = '') {
  if (preferredPath && existsSync(preferredPath)) return preferredPath;

  const portable = findInstalledPortableChrome(configDir);
  if (portable) return portable;

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
    );
  }

  return candidates.find((p) => p && existsSync(p)) || '';
}

export function cleanStaleDevToolsFile(profileDir) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  if (existsSync(portFile)) {
    try {
      unlinkSync(portFile);
    } catch {
      // Ignore if still locked
    }
  }
}

export function isProfileLocked(profileDir) {
  const lockCandidates = [
    path.join(profileDir, 'lockfile'),
    path.join(profileDir, 'SingletonLock'),
  ];
  return lockCandidates.some((p) => existsSync(p));
}

export function filterGoogleCookies(cookies = []) {
  return cookies
    .filter((c) => /(^|\.)google\.com(\.[a-z]{2,3})?$/i.test(String(c.domain || '')))
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      expires: c.expires ?? -1,
    }));
}

export async function extractSessionFromCdp(cdpClient) {
  const [{ cookies }, browserVersion] = await Promise.all([
    cdpClient.send('Storage.getCookies'),
    cdpClient.send('Browser.getVersion'),
  ]);

  const filtered = filterGoogleCookies(cookies);
  const hasPsid = filtered.some((c) => c.name === '__Secure-1PSID' && c.value);
  if (!hasPsid) {
    throw new Error('Google session cookie (__Secure-1PSID) not found in browser profile. Please sign in first.');
  }

  const userAgent = String(browserVersion.userAgent || '').replace(/HeadlessChrome\//g, 'Chrome/');
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    userAgent,
    cookies: filtered,
  };
}

export async function hydrateCookiesToCdp(cdpClient, cookies = []) {
  const mapped = [];
  for (const c of cookies) {
    if (!c?.name || c?.value == null || !c?.domain) continue;
    const param = {
      name: c.name,
      value: String(c.value),
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
    };
    if (String(c.name).startsWith('__Host-')) {
      const host = String(c.domain).replace(/^\./, '');
      param.url = `https://${host}${c.path || '/'}`;
    } else {
      param.domain = c.domain;
    }
    if (typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0) {
      param.expires = c.expires;
    }
    mapped.push(param);
  }
  if (mapped.length > 0) {
    await cdpClient.send('Storage.setCookies', { cookies: mapped });
  }
  return mapped.length;
}

export async function ensureChromeExecutable(config, autoInstallBrowser = true) {
  let chromeExe = findChromeExecutable(config.chromePath, config.configDir);
  if (!chromeExe && autoInstallBrowser) {
    const installed = await installPortableChrome(config.configDir);
    chromeExe = installed.executablePath;
  }
  if (!chromeExe) {
    throw new Error(
      'Could not find Chrome/Chromium/Edge executable. Run `gemini-web-browser --install` or set GEMINI_WEB_CHROME_PATH.',
    );
  }
  return chromeExe;
}

export async function refreshSessionFromProfile(config, options = {}) {
  const chromeExe = await ensureChromeExecutable(config, options.autoInstallBrowser !== false);
  if (!existsSync(config.profileDir)) {
    throw new Error(`Browser profile directory does not exist: ${config.profileDir}. Run gemini-web-login first.`);
  }

  ensurePrivateDir(config.profileDir);
  cleanStaleDevToolsFile(config.profileDir);

  const args = [
    '--headless=new',
    `--user-data-dir=${config.profileDir}`,
    '--remote-debugging-port=0',
    `--disable-features=${DBSC_DISABLED_FEATURES}`,
    ...AUTOMATION_MASK_FLAGS,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    ...linuxServerFlags(),
    'https://gemini.google.com/app?hl=en',
  ];

  const proc = spawn(chromeExe, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let browserCdp = null;
  try {
    const devTools = await waitForDevToolsActivePort(config.profileDir, proc, 20000);
    browserCdp = await CdpClient.connect(devTools.wsUrl, 10000);

    // Give initial page load a brief moment to settle any fresh cookie rotation
    const targets = await fetchJsonTargets(devTools.port);
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) {
      const pageCdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl, 10000);
      try {
        await pageCdp.send('Page.enable');
        await new Promise((r) => setTimeout(r, options.settleMs ?? 1500));
      } finally {
        pageCdp.close();
      }
    }

    const session = await extractSessionFromCdp(browserCdp);
    writeSecretJson(config.sessionFile, session);

    try {
      await browserCdp.send('Browser.close', {}, 5000);
    } catch {
      // Browser may close socket before sending response
    }
    browserCdp.close();
    browserCdp = null;

    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const account = await fetchAccountStatus(session, 'en');
    const catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
    delete session.expired;
    if (account.email) session.email = account.email;
    if (account.accountName) session.accountName = account.accountName;
    writeSecretJson(config.sessionFile, session);
    if (session.email) catalog.email = session.email;
    if (session.accountName) catalog.accountName = session.accountName;
    writeSecretJson(config.modelsCacheFile, catalog);

    return {
      session,
      catalog,
      cookieCount: session.cookies.length,
    };
  } finally {
    if (browserCdp) {
      try {
        await browserCdp.send('Browser.close', {}, 2000);
      } catch {}
      browserCdp.close();
    }
    if (proc.exitCode === null) {
      try {
        proc.kill();
      } catch {}
    }
  }
}

export async function interactiveSignIn(config, options = {}) {
  const chromeExe = await ensureChromeExecutable(config, options.autoInstallBrowser !== false);

  ensurePrivateDir(config.profileDir);
  cleanStaleDevToolsFile(config.profileDir);

  const chromeArgs = [
    `--user-data-dir=${config.profileDir}`,
    `--disable-features=${DBSC_DISABLED_FEATURES}`,
    ...AUTOMATION_MASK_FLAGS,
    '--no-first-run',
    '--no-default-browser-check',
    ...linuxServerFlags(),
    'https://gemini.google.com/app',
  ];

  const { guiMode, transport } = await chooseLinuxSignInTransport({
    forceVnc: Boolean(options.vnc),
    forceX11: Boolean(options.x11),
  });

  let outcome = 'done';
  if (transport === 'vnc') {
    const exposure = await chooseVncExposure({ force: options.vncExposure || null });
    process.stderr.write(
      `\nHeadless Linux / VNC sign-in selected (${guiMode}). Profile directory: ${config.profileDir}\n`,
    );
    outcome = await runHeadlessVncSignIn({
      chromeExe,
      chromeArgs,
      vncPort: Number(options.vncPort) || 5999,
      noVncPort: Number(options.noVncPort) || 6080,
      exposure,
    });
  } else {
    const modeLabel =
      transport === 'x11'
        ? 'SSH X11 forwarding (MobaXterm / ssh -X)'
        : guiMode === 'local-desktop'
          ? 'Linux desktop window'
          : 'desktop browser window';
    process.stderr.write(
      [
        '',
        `Launching Chrome via ${modeLabel} for interactive Google Gemini sign-in...`,
        `Profile directory: ${config.profileDir}`,
        '1. Sign into your Google account in the browser window.',
        '2. Wait until https://gemini.google.com/app finishes loading.',
        '3. Close the Chrome window (or press Enter here) so cookies and models can be saved.',
        '',
      ].join('\n'),
    );

    // Stage 1: Clean visible Chrome with NO remote-debugging flags so Google Sign-In works smoothly.
    const proc = spawn(chromeExe, chromeArgs, {
      stdio: 'ignore',
      detached: false,
      windowsHide: false,
    });

    outcome = await waitForSignInBrowser(proc);
  }

  if (outcome === 'cancelled') {
    throw createSignInCancelledError();
  }

  // Give Chrome a moment to finish flushing sqlite cookie stores
  await new Promise((r) => setTimeout(r, 800));

  // Stage 2: Extract cookies + refresh live catalog headlessly
  return refreshSessionFromProfile(config, { settleMs: 1200, autoInstallBrowser: false });
}

export function exportSessionBundle(config, outPath) {
  if (!existsSync(config.sessionFile)) {
    throw new Error(`No session file at ${config.sessionFile}. Run gemini-web-login first.`);
  }
  const session = JSON.parse(readFileSync(config.sessionFile, 'utf8'));
  const catalog = existsSync(config.modelsCacheFile)
    ? JSON.parse(readFileSync(config.modelsCacheFile, 'utf8'))
    : null;
  const resolvedOut = path.resolve(outPath);
  writeSecretJson(resolvedOut, {
    version: 1,
    exportedAt: new Date().toISOString(),
    session,
    catalog,
  });
  return resolvedOut;
}

export async function hydrateProfileFromSession(config, session, options = {}) {
  if (!session?.cookies?.length) {
    throw new Error('Cannot hydrate browser profile: session has no cookies.');
  }
  const chromeExe = await ensureChromeExecutable(config, options.autoInstallBrowser !== false);
  ensurePrivateDir(config.profileDir);
  cleanStaleDevToolsFile(config.profileDir);

  const proc = spawn(
    chromeExe,
    [
      '--headless=new',
      `--user-data-dir=${config.profileDir}`,
      '--remote-debugging-port=0',
      `--disable-features=${DBSC_DISABLED_FEATURES}`,
      ...AUTOMATION_MASK_FLAGS,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      ...linuxServerFlags(),
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    },
  );

  let browserCdp = null;
  try {
    const devTools = await waitForDevToolsActivePort(config.profileDir, proc, 20000);
    browserCdp = await CdpClient.connect(devTools.wsUrl, 10000);
    await hydrateCookiesToCdp(browserCdp, session.cookies);

    const targets = await fetchJsonTargets(devTools.port);
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) {
      const pageCdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl, 10000);
      try {
        await pageCdp.send('Page.enable');
        await pageCdp.send('Page.navigate', { url: 'https://gemini.google.com/app?hl=en' });
        await new Promise((r) => setTimeout(r, options.settleMs ?? 2000));
      } finally {
        pageCdp.close();
      }
    }

    try {
      await browserCdp.send('Browser.close', {}, 5000);
    } catch {}
    browserCdp.close();
    browserCdp = null;

    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } finally {
    if (browserCdp) {
      try {
        await browserCdp.send('Browser.close', {}, 2000);
      } catch {}
      browserCdp.close();
    }
    if (proc.exitCode === null) {
      try {
        proc.kill();
      } catch {}
    }
  }
}

export async function importSessionBundle(config, inPath, options = {}) {
  const bundle = JSON.parse(readFileSync(path.resolve(inPath), 'utf8'));
  const session = bundle?.session?.cookies ? bundle.session : bundle?.cookies ? bundle : null;
  if (!session?.cookies?.length) {
    throw new Error('Invalid session bundle: missing cookies.');
  }
  delete session.expired;
  writeSecretJson(config.sessionFile, session);

  // Hydrate browser profile if Chrome is available so BrowserEngine works seamlessly
  if (findChromeExecutable(config.chromePath, config.configDir) || options.autoInstallBrowser) {
    await hydrateProfileFromSession(config, session, {
      settleMs: 2000,
      autoInstallBrowser: Boolean(options.autoInstallBrowser),
    });
  }

  const account = await fetchAccountStatus(session, 'en');
  const catalog = parseAccountModels(account.otAQ7b, account.jSf9Qc);
  delete session.expired;
  if (account.email) session.email = account.email;
  if (account.accountName) session.accountName = account.accountName;
  writeSecretJson(config.sessionFile, session);
  if (session.email) catalog.email = session.email;
  if (session.accountName) catalog.accountName = session.accountName;
  writeSecretJson(config.modelsCacheFile, catalog);
  return { session, catalog, cookieCount: session.cookies.length };
}
