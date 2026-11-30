import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTOMATION_MASK_FLAGS, HEADLESS_SCREEN_FLAG } from '../src/lib/browser-signin.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { buildUserAgentOverride } from '../src/lib/stealth.mjs';

const headlessInfo = {
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
  platform: 'Win32',
  uaPlatform: 'Windows',
  mobile: false,
  brands: [
    { brand: 'Chromium', version: '158' },
    { brand: 'Not.A/Brand', version: '24' },
    { brand: 'Google Chrome', version: '158' },
  ],
  fullVersionList: [
    { brand: 'Chromium', version: '158.0.8127.37' },
    { brand: 'Not.A/Brand', version: '24.0.0.0' },
    { brand: 'Google Chrome', version: '158.0.8127.37' },
  ],
  architecture: 'x86',
  bitness: '64',
  model: '',
  platformVersion: '19.0.0',
  wow64: false,
  formFactors: ['Desktop'],
};

test('headless identity becomes the visible-Chrome identity, keeping every real value', () => {
  const o = buildUserAgentOverride(headlessInfo);
  assert.equal(o.userAgent, headlessInfo.ua.replace('HeadlessChrome/', 'Chrome/'));
  assert.ok(!/Headless/i.test(JSON.stringify(o)));
  assert.equal(o.platform, 'Win32');
  assert.deepEqual(o.userAgentMetadata.fullVersionList, headlessInfo.fullVersionList, 'full versions kept (a custom --user-agent would empty them)');
  assert.equal(o.userAgentMetadata.platformVersion, '19.0.0');
  assert.equal(o.userAgentMetadata.bitness, '64');
  assert.deepEqual(o.userAgentMetadata.formFactors, ['Desktop']);
});

test('nothing to hide in a visible Chrome', () => {
  assert.equal(buildUserAgentOverride({ ...headlessInfo, ua: headlessInfo.ua.replace('HeadlessChrome/', 'Chrome/') }), null);
  assert.equal(buildUserAgentOverride(null), null);
});

test('a HeadlessChrome brand, if Chrome ever reports one, is renamed too', () => {
  const o = buildUserAgentOverride({ ...headlessInfo, brands: [{ brand: 'HeadlessChrome', version: '158' }] });
  assert.deepEqual(o.userAgentMetadata.brands, [{ brand: 'Google Chrome', version: '158' }]);
});

test('stealth is on by default and GEMINI_WEB_STEALTH=0 turns it off', () => {
  assert.equal(loadConfig({ GEMINI_WEB_CONFIG_DIR: '/nonexistent-gwp' }).stealth, true);
  assert.equal(loadConfig({ GEMINI_WEB_CONFIG_DIR: '/nonexistent-gwp', GEMINI_WEB_STEALTH: '0' }).stealth, false);
  assert.deepEqual(AUTOMATION_MASK_FLAGS, ['--disable-blink-features=AutomationControlled']);
  assert.match(HEADLESS_SCREEN_FLAG, /^--screen-info=\{0,0 \d+x\d+\}$/);
});
