import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  buildNetworkVncHint,
  chooseVncExposure,
  createSignInCancelledError,
  lanAddresses,
  makeVncPassword,
  waitForSignInBrowser,
} from '../src/lib/vnc-login.mjs';

function fakeChrome() {
  const p = new EventEmitter();
  p.exitCode = null;
  p.signalCode = null;
  p.killed = [];
  p.kill = (sig) => {
    p.killed.push(sig);
    p.signalCode = sig;
    setImmediate(() => p.emit('exit', null, sig));
  };
  return p;
}

function fakeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  output.resume();
  return { input, output };
}

test('typing c cancels the sign-in and closes Chrome', async () => {
  const chrome = fakeChrome();
  const { input, output } = fakeTty();
  const result = waitForSignInBrowser(chrome, { input, output, platform: 'linux' });
  input.write('c\n');
  assert.equal(await result, 'cancelled');
  assert.deepEqual(chrome.killed, ['SIGTERM']);
});

test('Ctrl+C cancels the sign-in instead of killing the process', async () => {
  const chrome = fakeChrome();
  const { input, output } = fakeTty();
  const result = waitForSignInBrowser(chrome, { input, output, platform: 'linux' });
  process.emit('SIGINT');
  assert.equal(await result, 'cancelled');
  assert.equal(process.listenerCount('SIGINT'), 0, 'handler removed afterwards');
});

test('a dropped SSH session (SIGHUP) also cancels and closes Chrome', { skip: process.platform === 'win32' }, async () => {
  const chrome = fakeChrome();
  const { input, output } = fakeTty();
  const result = waitForSignInBrowser(chrome, { input, output, platform: 'linux' });
  process.emit('SIGHUP');
  assert.equal(await result, 'cancelled');
  assert.deepEqual(chrome.killed, ['SIGTERM']);
  assert.equal(process.listenerCount('SIGHUP'), 0);
});

test('Enter finishes on Linux; closing Chrome finishes everywhere', async () => {
  const a = fakeChrome();
  const t1 = fakeTty();
  const r1 = waitForSignInBrowser(a, { ...t1, platform: 'linux' });
  t1.input.write('\n');
  assert.equal(await r1, 'done');

  const b = fakeChrome();
  const t2 = fakeTty();
  const r2 = waitForSignInBrowser(b, { ...t2, platform: 'win32' });
  t2.input.write('\n'); // on Windows Enter only reminds to close the window
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(b.killed, [], 'Chrome is not killed abruptly on Windows');
  b.emit('exit', 0, null);
  assert.equal(await r2, 'done');
});

test('noVNC exposure: asked on a terminal, local by default, network on request', async () => {
  assert.equal(await chooseVncExposure({ isTTY: false, env: {} }), 'local');
  assert.equal(await chooseVncExposure({ isTTY: false, env: { GEMINI_WEB_VNC_PUBLIC: '1' } }), 'network');
  assert.equal(await chooseVncExposure({ isTTY: true, env: {}, askLine: async () => '' }), 'local');
  assert.equal(await chooseVncExposure({ isTTY: true, env: {}, askLine: async () => '2' }), 'network');
  assert.equal(await chooseVncExposure({ force: 'network', env: {} }), 'network');
});

test('network link embeds the one-time password for every LAN address', () => {
  const pw = makeVncPassword();
  assert.equal(pw.length, 8);
  assert.notEqual(pw, makeVncPassword());
  const hint = buildNetworkVncHint({ noVncPort: 6080, password: pw, addresses: ['192.168.1.120', '10.0.0.5'] });
  assert.match(hint, new RegExp(`http://192\\.168\\.1\\.120:6080/vnc\\.html\\?autoconnect=true&password=${pw}`));
  assert.match(hint, /http:\/\/10\.0\.0\.5:6080\//);
  assert.deepEqual(
    lanAddresses({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }], eth0: [{ family: 'IPv4', address: '192.168.1.9', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }] }),
    ['192.168.1.9'],
  );
  assert.equal(createSignInCancelledError().code, 'signin_cancelled');
});

test('a second sign-in takes the next free display and ports instead of joining the first one', async () => {
  const { findFreeDisplay, findFreePort } = await import('../src/lib/vnc-login.mjs');
  const taken = new Set(['/tmp/.X11-unix/X99', '/tmp/.X100-lock']);
  assert.equal(findFreeDisplay(99, (p) => taken.has(p)), ':101');
  assert.equal(findFreeDisplay(99, () => false), ':99');
  const busy = new Set([6080, 6081]);
  assert.equal(await findFreePort(6080, '0.0.0.0', async (p) => !busy.has(p)), 6082);
});
