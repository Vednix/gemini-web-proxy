import { spawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { CdpClient, fetchJsonTargets, waitForDevToolsActivePort } from './cdp.mjs';
import { ensurePrivateDir, writeSecretJson } from './env.mjs';
import { fetchAccountStatus } from './http.mjs';
import { parseAccountModels } from './models.mjs';

export const DBSC_DISABLED_FEATURES = 'DeviceBoundSessions,BoundSessionCredentials,EnableBoundSessionCredentials';

export function findChromeExecutable(preferredPath = '') {
  if (preferredPath && existsSync(preferredPath)) return preferredPath;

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

export async function refreshSessionFromProfile(config, options = {}) {
  const chromeExe = findChromeExecutable(config.chromePath);
  if (!chromeExe) {
    throw new Error('Could not find Chrome/Chromium/Edge executable. Set GEMINI_WEB_CHROME_PATH.');
  }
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
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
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

export async function interactiveSignIn(config) {
  const chromeExe = findChromeExecutable(config.chromePath);
  if (!chromeExe) {
    throw new Error('Could not find Chrome/Chromium/Edge executable. Set GEMINI_WEB_CHROME_PATH.');
  }

  ensurePrivateDir(config.profileDir);
  cleanStaleDevToolsFile(config.profileDir);

  process.stderr.write(
    [
      '',
      'Launching Chrome for interactive Google Gemini sign-in...',
      `Profile directory: ${config.profileDir}`,
      '1. Sign into your Google account in the browser window.',
      '2. Wait until https://gemini.google.com/app finishes loading.',
      '3. Close the Chrome window when done so cookies and models can be saved.',
      '',
    ].join('\n'),
  );

  // Stage 1: Clean visible Chrome with NO remote-debugging flags so Google Sign-In works smoothly.
  const proc = spawn(
    chromeExe,
    [
      `--user-data-dir=${config.profileDir}`,
      `--disable-features=${DBSC_DISABLED_FEATURES}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://gemini.google.com/app',
    ],
    {
      stdio: 'ignore',
      detached: false,
      windowsHide: false,
    },
  );

  await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('exit', () => resolve());
  });

  // Give Chrome a moment to finish flushing sqlite cookie stores
  await new Promise((r) => setTimeout(r, 800));

  // Stage 2: Extract cookies + refresh live catalog headlessly
  return refreshSessionFromProfile(config, { settleMs: 1200 });
}
