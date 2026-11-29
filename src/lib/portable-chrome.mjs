import { spawnSync } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { URL } from 'node:url';
import { ensurePrivateDir, writeSecretJson } from './env.mjs';

export const CFT_MANIFEST_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

const ALLOWED_CFT_HOSTS = new Set([
  'googlechromelabs.github.io',
  'storage.googleapis.com',
  'edgedl.me.gvt1.com',
]);

export function resolveCftPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    return arch === 'ia32' ? 'win32' : 'win64';
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux64';
    throw new Error(
      `Chrome for Testing does not publish official prebuilt binaries for Linux ${arch}. On Debian/Ubuntu ARM64, run: sudo apt-get update && sudo apt-get install -y chromium`,
    );
  }
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  }
  throw new Error(`Unsupported OS/arch for Chrome for Testing: ${platform}/${arch}`);
}

export function portableChromeDir(configDir) {
  return path.join(configDir, 'chromium');
}

export function portableChromeExecutablePath(
  configDir,
  platform = process.platform,
  arch = process.arch,
) {
  if (!configDir) return '';
  const cftPlatform = resolveCftPlatform(platform, arch);
  const root = portableChromeDir(configDir);
  if (cftPlatform === 'win64' || cftPlatform === 'win32') {
    return path.join(root, `chrome-${cftPlatform}`, 'chrome.exe');
  }
  if (cftPlatform === 'linux64') {
    return path.join(root, 'chrome-linux64', 'chrome');
  }
  if (cftPlatform === 'mac-arm64' || cftPlatform === 'mac-x64') {
    return path.join(
      root,
      `chrome-${cftPlatform}`,
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    );
  }
  return '';
}

export function findInstalledPortableChrome(
  configDir,
  platform = process.platform,
  arch = process.arch,
) {
  if (!configDir) return '';
  try {
    const candidate = portableChromeExecutablePath(configDir, platform, arch);
    return candidate && existsSync(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

export function readPortableChromeMetadata(configDir) {
  if (!configDir) return null;
  const metaPath = path.join(portableChromeDir(configDir), 'metadata.json');
  try {
    if (!existsSync(metaPath)) return null;
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolveCftDownloadUrl(manifestJson, cftPlatform) {
  const stable = manifestJson?.channels?.Stable;
  const list = stable?.downloads?.chrome;
  if (!stable?.version || !Array.isArray(list)) {
    throw new Error('Unexpected Chrome for Testing manifest format.');
  }
  const match = list.find((item) => item?.platform === cftPlatform && item?.url);
  if (!match) {
    throw new Error(`Chrome for Testing download not found for platform "${cftPlatform}".`);
  }
  return { version: stable.version, url: match.url };
}

function httpsGetJson(urlStr, timeoutMs = 30000) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'https:' || !ALLOWED_CFT_HOSTS.has(parsed.hostname)) {
    throw new Error(`Blocked unexpected Chrome for Testing host: ${parsed.origin}`);
  }
  return new Promise((resolve, reject) => {
    const req = https.get(parsed, { timeout: timeoutMs }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode || 0) && res.headers.location) {
        res.resume();
        resolve(httpsGetJson(new URL(res.headers.location, parsed).toString(), timeoutMs));
        return;
      }
      if ((res.statusCode || 500) >= 400) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} fetching Chrome for Testing manifest`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Manifest request timed out')));
  });
}

function downloadFileWithProgress(urlStr, destPath, timeoutMs = 300000, maxRedirects = 5) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'https:' || !ALLOWED_CFT_HOSTS.has(parsed.hostname)) {
    throw new Error(`Blocked unapproved download host: ${parsed.origin}`);
  }
  return new Promise((resolve, reject) => {
    const req = https.get(parsed, { timeout: timeoutMs }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode || 0) && res.headers.location && maxRedirects > 0) {
        res.resume();
        resolve(
          downloadFileWithProgress(
            new URL(res.headers.location, parsed).toString(),
            destPath,
            timeoutMs,
            maxRedirects - 1,
          ),
        );
        return;
      }
      if ((res.statusCode || 500) >= 400) {
        res.resume();
        reject(new Error(`Chrome download failed with HTTP ${res.statusCode}`));
        return;
      }

      const totalBytes = Number(res.headers['content-length'] || 0);
      let downloaded = 0;
      let lastPct = -10;
      const out = createWriteStream(destPath);

      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (totalBytes > 0) {
          const pct = Math.floor((downloaded / totalBytes) * 100);
          if (pct >= lastPct + 20 || pct === 100) {
            lastPct = pct;
            process.stderr.write(
              `[portable-chrome] Downloading Chrome for Testing... ${pct}% (${Math.round(downloaded / 1048576)}/${Math.round(totalBytes / 1048576)} MB)\n`,
            );
          }
        }
      });

      res.pipe(out);
      out.on('finish', () => {
        out.close(() => resolve({ bytes: downloaded }));
      });
      out.on('error', (err) => {
        res.destroy();
        reject(err);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Chrome download timed out')));
  });
}

function extractZipArchive(zipPath, targetDir, platform = process.platform) {
  mkdirSync(targetDir, { recursive: true });
  if (platform === 'win32') {
    const tar = spawnSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'pipe' });
    if (tar.status === 0) return;
    const ps = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'pipe' },
    );
    if (ps.status === 0) return;
    throw new Error(`Failed to extract Chrome zip on Windows: ${ps.stderr?.toString() || tar.stderr?.toString()}`);
  }

  if (platform === 'darwin') {
    const ditto = spawnSync('ditto', ['-x', '-k', zipPath, targetDir], { stdio: 'pipe' });
    if (ditto.status === 0) return;
  }

  const unzip = spawnSync('unzip', ['-q', '-o', zipPath, '-d', targetDir], { stdio: 'pipe' });
  if (unzip.status === 0) return;

  const py = spawnSync(
    'python3',
    ['-m', 'zipfile', '-e', zipPath, targetDir],
    { stdio: 'pipe' },
  );
  if (py.status === 0) return;

  throw new Error(
    'Could not extract Chrome zip (install `unzip` or `python3`, e.g. `sudo apt-get install -y unzip`).',
  );
}

export async function installPortableChrome(configDir, options = {}) {
  const { force = false, platform = process.platform, arch = process.arch } = options;
  const existing = findInstalledPortableChrome(configDir, platform, arch);
  if (existing && !force) {
    const meta = readPortableChromeMetadata(configDir);
    return {
      executablePath: existing,
      version: meta?.version || 'installed',
      alreadyInstalled: true,
    };
  }

  const cftPlatform = resolveCftPlatform(platform, arch);
  const rootDir = portableChromeDir(configDir);
  ensurePrivateDir(rootDir);

  process.stderr.write(`[portable-chrome] Fetching Chrome for Testing Stable manifest (${cftPlatform})...\n`);
  const manifest = await httpsGetJson(CFT_MANIFEST_URL);
  const { version, url } = resolveCftDownloadUrl(manifest, cftPlatform);

  const zipPath = path.join(rootDir, `chrome-${cftPlatform}.zip`);
  try {
    await downloadFileWithProgress(url, zipPath);
    process.stderr.write(`[portable-chrome] Extracting Chrome ${version}...\n`);
    extractZipArchive(zipPath, rootDir, platform);
  } finally {
    try {
      if (existsSync(zipPath)) rmSync(zipPath, { force: true });
    } catch {}
  }

  const executablePath = portableChromeExecutablePath(configDir, platform, arch);
  if (!existsSync(executablePath)) {
    throw new Error(`Portable Chrome extraction completed, but binary was not found at ${executablePath}`);
  }

  if (platform !== 'win32') {
    try {
      chmodSync(executablePath, 0o755);
    } catch {}
  }

  writeSecretJson(path.join(rootDir, 'metadata.json'), {
    version,
    platform: cftPlatform,
    executablePath,
    installedAt: new Date().toISOString(),
  });

  return {
    executablePath,
    version,
    alreadyInstalled: false,
  };
}
