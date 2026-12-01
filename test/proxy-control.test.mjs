import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { PAUSE_INFINITE_ANIMATIONS_SCRIPT } from '../src/lib/browser-engine.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { windowsProxyQuery, withProxyPaused } from '../src/lib/proxy-control.mjs';

function fakeImpl(running) {
  const calls = [];
  return {
    calls,
    impl: {
      isRunning: () => running,
      stop: () => calls.push('stop'),
      start: () => calls.push('start'),
    },
  };
}

test('the proxy is paused only around a sign-in and always started again', async () => {
  const a = fakeImpl(true);
  assert.equal(await withProxyPaused(async () => 'signed-in', { impl: a.impl }), 'signed-in');
  assert.deepEqual(a.calls, ['stop', 'start']);

  const b = fakeImpl(true);
  const cancelled = Object.assign(new Error('cancel'), { code: 'signin_cancelled' });
  await assert.rejects(withProxyPaused(async () => { throw cancelled; }, { impl: b.impl }), /cancel/);
  assert.deepEqual(b.calls, ['stop', 'start'], 'restarted after a cancelled sign-in too');

  const c = fakeImpl(false);
  await withProxyPaused(async () => {}, { impl: c.impl });
  assert.deepEqual(c.calls, [], 'a stopped proxy is left alone');

  assert.equal(await withProxyPaused(async () => 7, { impl: undefined }), 7, 'no-op on other platforms');
});

test('the Windows query targets only the installed proxy loop and node', () => {
  const q = windowsProxyQuery('C:\\Users\\me\\AppData\\Local\\gemini-web-proxy');
  assert.match(q, /gemini-web-proxy\\src\\proxy\.mjs/);
  assert.match(q, /gemini-web-proxy\\start-proxy\.ps1/);
  assert.match(q, /powershell\.exe'\) \{ 0 \}/, 'the restart loop is stopped first');
});

test('infinite animations are paused, finite ones keep running', () => {
  const make = (iterations) => ({
    playState: 'running',
    effect: { getTiming: () => ({ iterations }) },
    pause() {
      this.playState = 'paused';
    },
  });
  const blobs = [make(Infinity), make(Infinity)];
  const menu = make(1);
  let listener = null;
  const document = {
    getAnimations: () => [...blobs, menu],
    addEventListener: (type, fn) => {
      if (type === 'animationstart') listener = fn;
    },
  };
  vm.runInNewContext(PAUSE_INFINITE_ANIMATIONS_SCRIPT, { document, setInterval: () => 0, Infinity });
  listener();
  assert.deepEqual(blobs.map((a) => a.playState), ['paused', 'paused']);
  assert.equal(menu.playState, 'running');
  assert.equal(loadConfig({ GEMINI_WEB_CONFIG_DIR: '/nonexistent-gwp' }).pauseAnimations, true);
  assert.equal(loadConfig({ GEMINI_WEB_CONFIG_DIR: '/nonexistent-gwp', GEMINI_WEB_PAUSE_ANIMATIONS: '0' }).pauseAnimations, false);
});
