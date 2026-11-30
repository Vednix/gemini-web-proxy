import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { isBlankImage } from '../src/lib/blank-image.mjs';
import { loadConfig, logLevelFrom } from '../src/lib/config.mjs';
import { stageMultimodalAttachments } from '../src/lib/emulate.mjs';
import { generateImage } from '../src/lib/imagegen.mjs';
import { excerpt, hasConversationText, setLogLevel } from '../src/lib/log.mjs';
import { parseAccountModels } from '../src/lib/models.mjs';
import { hideConversationText } from '../src/lib/report.mjs';
import { createProxyServer } from '../src/lib/server.mjs';

function makeSolidPng(r, g, b, alpha = null, width = 8, height = 8) {
  const colorType = alpha === null ? 2 : 6;
  const channels = alpha === null ? 3 : 4;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;

  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    raw[start] = 0;
    for (let x = 0; x < width; x++) {
      const px = start + 1 + x * channels;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      if (alpha !== null) raw[px + 3] = alpha;
    }
  }

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('isBlankImage detects all-black and transparent PNGs and rejects them during imagegen', async () => {
  const blackPng = makeSolidPng(0, 0, 0);
  const transparentPng = makeSolidPng(255, 0, 0, 0);
  const bluePng = makeSolidPng(0, 80, 255);

  assert.equal(isBlankImage(blackPng), true);
  assert.equal(isBlankImage(transparentPng), true);
  assert.equal(isBlankImage(bluePng), false);
  assert.equal(isBlankImage(Buffer.from('not a png')), null);

  const catalog = parseAccountModels(null, null);
  catalog.tools.image.enabled = true;
  const fakeEngine = {
    async generateTurn() {
      return { text: '', mediaUrls: ['https://lh3.googleusercontent.com/blank'], servedModelLabel: '4 Neon' };
    },
    async fetchMediaBase64() {
      return { mimeType: 'image/png', base64: blackPng.toString('base64'), size: blackPng.length };
    },
  };

  await assert.rejects(
    () => generateImage({ engine: fakeEngine, catalog, body: { prompt: 'test' } }),
    (err) => err.statusCode === 400 && err.errorCode === 'content_policy_violation',
  );

  const prev = process.env.GEMINI_WEB_IMAGE_KEEP_REFUSED;
  process.env.GEMINI_WEB_IMAGE_KEEP_REFUSED = '1';
  try {
    const kept = await generateImage({ engine: fakeEngine, catalog, body: { prompt: 'test' } });
    assert.equal(kept.data.length, 1);
  } finally {
    if (prev === undefined) delete process.env.GEMINI_WEB_IMAGE_KEEP_REFUSED;
    else process.env.GEMINI_WEB_IMAGE_KEEP_REFUSED = prev;
  }
});

test('logLevelFrom, excerpt, hasConversationText, and hideConversationText protect conversation privacy', () => {
  assert.equal(logLevelFrom({}), 'standard');
  assert.equal(logLevelFrom({ GEMINI_WEB_LOG_LEVEL: 'errors' }), 'errors');
  assert.equal(logLevelFrom({ GEMINI_WEB_LOG: 'off' }), 'off');
  assert.equal(logLevelFrom({ GEMINI_WEB_LOG_CONTENT: '1' }), 'full');

  setLogLevel('standard');
  assert.equal(excerpt('secret user text', 80), '[16 characters]');
  assert.equal(excerpt('secret', 80, true), '"secret"');

  assert.equal(hasConversationText('2026-11-29 <- chat • text: "hi there"'), true);
  assert.equal(hasConversationText('2026-11-29 <- chat • text: [8 characters]'), false);

  assert.equal(hideConversationText('<- tools: bash({"command":"ls"})'), '<- tools: [conversation text hidden]');
  assert.equal(hideConversationText('<- tools: bash(12 characters)'), '<- tools: bash(12 characters)');
  assert.equal(hideConversationText('error: Reason: prompt details'), 'error: Reason: [conversation text hidden]');
});

test('log-settings CLI sets level and clears log files with exit code 3', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-logs-'));
  const scriptPath = fileURLToPath(new URL('../src/log-settings.mjs', import.meta.url));
  const proxyLog = path.join(tmpDir, 'proxy.log');
  const debugLog = path.join(tmpDir, 'debug.log');
  const reportFile = path.join(tmpDir, 'issue-report.md');
  writeFileSync(proxyLog, 'some log line\n');
  writeFileSync(debugLog, 'raw debug\n');
  writeFileSync(reportFile, 'report\n');

  try {
    const env = { ...process.env, GEMINI_WEB_CONFIG_DIR: tmpDir, NO_COLOR: '1' };
    const statusRun = spawnSync(process.execPath, [scriptPath, '--status'], { env, encoding: 'utf8' });
    assert.equal(statusRun.status, 0);
    assert.equal(statusRun.stdout.trim(), 'standard');

    const levelRun = spawnSync(process.execPath, [scriptPath, '--level', 'errors'], { env, encoding: 'utf8' });
    assert.equal(levelRun.status, 0);
    assert.match(readFileSync(path.join(tmpDir, 'env'), 'utf8'), /GEMINI_WEB_LOG_LEVEL=errors/);

    const clearRun = spawnSync(process.execPath, [scriptPath, '--clear', '--log-file', proxyLog], {
      env,
      encoding: 'utf8',
    });
    assert.equal(clearRun.status, 3);
    assert.equal(readFileSync(proxyLog, 'utf8'), '');
    assert.equal(existsSync(debugLog), false);
    assert.equal(existsSync(reportFile), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chat retries without newest attached image when Gemini refuses/fails to read it', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gwp-img-retry-'));
  const config = loadConfig({ GEMINI_WEB_CONFIG_DIR: tmpDir });
  const catalog = parseAccountModels(null, null);
  const redUrl = `data:image/png;base64,${makeSolidPng(255, 0, 0).toString('base64')}`;
  const blueUrl = `data:image/png;base64,${makeSolidPng(0, 0, 255).toString('base64')}`;

  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Compare these two images.' },
        { type: 'image_url', image_url: { url: redUrl } },
        { type: 'image_url', image_url: { url: blueUrl } },
      ],
    },
  ];

  const stagedOne = stageMultimodalAttachments(messages, { omitImageIndices: new Set([1]) });
  try {
    assert.equal(stagedOne.imageCount, 2);
    assert.equal(stagedOne.attachments.length, 1);
    assert.match(JSON.stringify(stagedOne.messages), /could not read or refused/);
  } finally {
    stagedOne.cleanup();
  }

  const seenCounts = [];
  const fakeEngine = {
    started: true,
    async generateTurn({ attachments }) {
      seenCounts.push(attachments.length);
      if (attachments.length === 2) {
        throw new Error('Upstream error (422): failed to attach image');
      }
      return {
        text: 'Recovered with remaining image.',
        thoughts: '',
        servedModelLabel: '4 Hydrogen Medium',
        servedModelNumber: 1,
        servedThinkingLevel: 4,
        mediaUrls: [],
      };
    },
    async close() {},
  };

  const server = createProxyServer({
    config,
    engine: fakeEngine,
    getCatalog: async () => catalog,
    refreshCatalog: async () => catalog,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-medium', messages }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.choices[0].message.content, 'Recovered with remaining image.');
    assert.deepEqual(seenCounts, [2, 1]);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
