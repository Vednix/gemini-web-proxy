import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  portableChromeExecutablePath,
  resolveCftDownloadUrl,
  resolveCftPlatform,
} from '../src/lib/portable-chrome.mjs';
import {
  buildSshTunnelHint,
  chooseLinuxSignInTransport,
  detectLinuxGuiMode,
  isHeadlessLinuxEnvironment,
} from '../src/lib/vnc-login.mjs';
import { linuxServerFlags } from '../src/lib/browser-signin.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';

test('portable-chrome maps OS/arch and resolves Chrome for Testing downloads', () => {
  assert.equal(resolveCftPlatform('win32', 'x64'), 'win64');
  assert.equal(resolveCftPlatform('linux', 'x64'), 'linux64');
  assert.equal(resolveCftPlatform('darwin', 'arm64'), 'mac-arm64');
  assert.throws(() => resolveCftPlatform('linux', 'arm64'), /chromium/i);

  const linuxExe = portableChromeExecutablePath('/tmp/cfg', 'linux', 'x64');
  assert.equal(linuxExe, path.join('/tmp/cfg', 'chromium', 'chrome-linux64', 'chrome'));

  const manifest = {
    channels: {
      Stable: {
        version: '158.0.0.1',
        downloads: {
          chrome: [
            { platform: 'linux64', url: 'https://storage.googleapis.com/cft/linux64.zip' },
            { platform: 'win64', url: 'https://storage.googleapis.com/cft/win64.zip' },
          ],
        },
      },
    },
  };
  assert.deepEqual(resolveCftDownloadUrl(manifest, 'linux64'), {
    version: '158.0.0.1',
    url: 'https://storage.googleapis.com/cft/linux64.zip',
  });
});

test('vnc-login detects headless Linux and formats SSH tunnel hint', () => {
  assert.equal(isHeadlessLinuxEnvironment({}, 'linux'), true);
  assert.equal(isHeadlessLinuxEnvironment({ DISPLAY: ':0' }, 'linux'), false);
  assert.equal(isHeadlessLinuxEnvironment({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), false);
  assert.equal(isHeadlessLinuxEnvironment({}, 'win32'), false);

  const hint = buildSshTunnelHint({ vncPort: 5999, noVncPort: 6080 });
  assert.match(hint, /ssh -L 5999:127\.0\.0\.1:5999 -L 6080:127\.0\.0\.1:6080/);
  assert.match(hint, /localhost:5999/);
  assert.match(hint, /http:\/\/localhost:6080\/vnc\.html/);
});

test('detectLinuxGuiMode and chooseLinuxSignInTransport handle desktop, ssh-x11, and headless-ssh', async () => {
  assert.equal(detectLinuxGuiMode({}, 'win32'), 'native');
  assert.equal(detectLinuxGuiMode({ DISPLAY: ':0' }, 'linux'), 'local-desktop');
  assert.equal(detectLinuxGuiMode({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), 'local-desktop');
  assert.equal(detectLinuxGuiMode({ DISPLAY: 'localhost:10.0', SSH_CONNECTION: '1 2 3 4' }, 'linux'), 'ssh-x11');
  assert.equal(detectLinuxGuiMode({ SSH_TTY: '/dev/pts/0' }, 'linux'), 'headless-ssh');

  // Direct local desktop without prompts
  assert.deepEqual(
    await chooseLinuxSignInTransport({ env: { DISPLAY: ':0' }, platform: 'linux', isTTY: true }),
    { guiMode: 'local-desktop', transport: 'direct' },
  );

  // SSH X11 prompt: option 1 -> x11, option 2 -> vnc
  assert.deepEqual(
    await chooseLinuxSignInTransport({
      env: { DISPLAY: 'localhost:10.0', SSH_CLIENT: '10.0.0.2 1234 22' },
      platform: 'linux',
      isTTY: true,
      askLine: async () => '1',
    }),
    { guiMode: 'ssh-x11', transport: 'x11' },
  );
  assert.deepEqual(
    await chooseLinuxSignInTransport({
      env: { DISPLAY: 'localhost:10.0', SSH_CLIENT: '10.0.0.2 1234 22' },
      platform: 'linux',
      isTTY: true,
      askLine: async () => '2',
    }),
    { guiMode: 'ssh-x11', transport: 'vnc' },
  );

  // Headless SSH defaults to vnc, or errors with clear instructions if user picks option 2 / --x11
  assert.deepEqual(
    await chooseLinuxSignInTransport({
      env: { SSH_TTY: '/dev/pts/0' },
      platform: 'linux',
      isTTY: false,
    }),
    { guiMode: 'headless-ssh', transport: 'vnc' },
  );
  await assert.rejects(
    () =>
      chooseLinuxSignInTransport({
        env: { SSH_TTY: '/dev/pts/0' },
        platform: 'linux',
        forceX11: true,
      }),
    /DISPLAY/,
  );
});

test('linuxServerFlags adds --disable-dev-shm-usage and optional --no-sandbox', () => {
  assert.deepEqual(linuxServerFlags('win32', { GEMINI_WEB_NO_SANDBOX: '1' }), []);
  assert.deepEqual(linuxServerFlags('linux', { GEMINI_WEB_NO_SANDBOX: '1' }), [
    '--disable-dev-shm-usage',
    '--password-store=basic',
    '--no-sandbox',
  ]);
});

test('parseAccountModels maps 3.5 Flash-Lite if returned in otAQ7b while keeping Gemini 4 defaults', () => {
  const ot = new Array(25).fill(null);
  ot[15] = [
    ['8c46e95b1a07cecc', 'Auto', 'Adapts to your needs', []],
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', []],
    ['cf41b0e0dd7d53e5', '3.5 Flash-Lite', '3.5 Flash-Lite', []],
  ];
  ot[24] = [
    'free_policy',
    [
      [['', 6, false, null, 'Auto', 'Auto', null], null, 1],
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], [[1, 'Low']], 2],
      [['', 2, false, null, '3.5 Flash-Lite', '3.5 Flash-Lite', null], null, 1],
    ],
  ];
  const catalog = parseAccountModels(ot, []);
  const ids = catalog.models.filter((m) => m.unlocked).map((m) => m.id);
  assert.ok(ids.includes('gemini-4-hydrogen'));
  assert.ok(ids.includes('gemini-3.5-flash-lite'));
  const flashLite = catalog.models.find((m) => m.id === 'gemini-3.5-flash-lite');
  assert.equal(flashLite.window, 105_000);
});
