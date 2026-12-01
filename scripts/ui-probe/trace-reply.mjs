#!/usr/bin/env node
// Trace how Gemini Web delivers a reply, to adapt the proxy after a UI change (docs/UI-ADAPTATION.md).
//
//   node scripts/ui-probe/trace-reply.mjs --account <id> [--prompt "..."] [--out <dir>] [--visible]
//
// Launches its OWN Chromium on the account's profile (stop the proxy or keep that account out of
// the pool first: one profile cannot be open twice), sends one prompt and records:
//   - every request after Send (type, method, status, size, URL without query),
//   - which request bodies contain a unique marker from the prompt,
//   - the raw chunks of the reply stream, hooked at XHR level like the proxy's interceptor does
//     (a streaming XHR body is not fully retrievable through DevTools afterwards),
//   - a screenshot and a summary of the page (UI variant, reply elements).
// Output files hold the account's conversation ids and auth headers: keep them local.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findChromeExecutable, cleanStaleDevToolsFile } from '../../src/lib/browser-signin.mjs';
import { loadConfig } from '../../src/lib/config.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const cfg = loadConfig(process.env, { account: flag('--account', 'default') });
const outDir = path.resolve(flag('--out', 'ui-trace'));
const MARK = `ZQX${Date.now().toString(36).toUpperCase()}`;
const prompt = flag('--prompt', 'Reply only with this code and nothing else: {MARK}').replace('{MARK}', MARK);
const STREAM_RE = /processSession|executeGraphqlStream|StreamGenerate/;
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

cleanStaleDevToolsFile(cfg.profileDir);
const chrome = findChromeExecutable(cfg.chromePath, cfg.configDir);
const proc = spawn(
  chrome,
  [
    ...(argv.includes('--visible') ? [] : ['--headless=new']),
    `--user-data-dir=${cfg.profileDir}`,
    '--remote-debugging-port=0',
    '--disable-features=DeviceBoundSessions,BoundSessionCredentials,EnableBoundSessionCredentials',
    '--disable-blink-features=AutomationControlled',
    '--screen-info={0,0 1920x1080}',
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
    ...(process.platform === 'linux' ? ['--disable-dev-shm-usage', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])] : []),
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let port = null;
for (let i = 0; i < 100 && !port; i++) {
  await sleep(200);
  try {
    port = readFileSync(path.join(cfg.profileDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0];
  } catch {}
}
if (!port) throw new Error('Chromium did not start (is the profile already open by the proxy?)');
const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const pending = new Map();
const reqs = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
    return;
  }
  const p = m.params || {};
  if (m.method === 'Network.requestWillBeSent') {
    reqs.set(p.requestId, { url: p.request.url, method: p.request.method, type: p.type, post: p.request.postData || '', bytes: 0 });
  } else if (m.method === 'Network.responseReceived' && reqs.has(p.requestId)) {
    Object.assign(reqs.get(p.requestId), { status: p.response.status, mime: p.response.mimeType });
  } else if (m.method === 'Network.dataReceived' && reqs.has(p.requestId)) {
    reqs.get(p.requestId).bytes += p.dataLength || 0;
  } else if (m.method === 'Network.loadingFinished' && reqs.has(p.requestId)) {
    reqs.get(p.requestId).done = true;
  }
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const my = ++id;
    pending.set(my, resolve);
    ws.send(JSON.stringify({ id: my, method, params }));
  });
const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;

try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable', { maxTotalBufferSize: 200e6, maxResourceBufferSize: 50e6 });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__trace = [];
      const o = XMLHttpRequest.prototype.open, s = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, u) { this.__u = String(u || ''); this.__off = 0; return o.apply(this, arguments); };
      XMLHttpRequest.prototype.send = function () {
        if (${STREAM_RE}.test(this.__u) && this.__u.includes('RID=rpc')) {
          this.addEventListener('readystatechange', () => {
            if (this.readyState >= 3) {
              const t = this.responseText || '';
              if (t.length > this.__off) { window.__trace.push({ url: this.__u.split('?')[0], t: Date.now(), chunk: t.slice(this.__off) }); this.__off = t.length; }
            }
          });
        }
        return s.apply(this, arguments);
      };
    })();`,
  });
  const ua = (await ev('navigator.userAgent')).replace('HeadlessChrome/', 'Chrome/');
  await send('Emulation.setUserAgentOverride', { userAgent: ua });
  await send('Page.navigate', { url: 'https://gemini.google.com/app?hl=en' });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await ev(`Boolean(document.querySelector('[role="textbox"][contenteditable="true"]'))`)) break;
  }
  await sleep(2000);
  const summary = await ev(`(() => {
    const b = document.querySelector('button[data-test-id="bard-mode-menu-button"]');
    return {
      uiVariant: !b ? 'unknown' : /^base-ui-/.test(b.id || '') ? 'base-ui' : 'classic',
      modeButton: b ? b.innerText.replace(/\\s+/g, ' ').trim() : null,
      signedIn: !/Sign in to save activity/.test(document.body.innerText),
    };
  })()`);
  console.log('page:', JSON.stringify(summary));
  await ev(`document.querySelector('[role="textbox"][contenteditable="true"]').focus()`);
  const before = new Set(reqs.keys());
  const t0 = Date.now();
  await send('Input.insertText', { text: prompt });
  await sleep(600);
  console.log('send:', await ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /send message|enviar mensagem/i.test(x.getAttribute('aria-label') || '') && !x.disabled); if (!b) return 'no enabled Send button'; b.click(); return 'clicked'; })()`));
  let replyAt = null;
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    const seen = await ev(`document.body.innerText.split(${JSON.stringify(MARK)}).length - 1`);
    if (seen >= 2 && !replyAt) replyAt = Date.now() - t0;
    if (replyAt && Date.now() - t0 > replyAt + 4000) break;
  }
  console.log('reply visible in the page after', replyAt, 'ms');
  const chunks = JSON.parse((await ev('JSON.stringify(window.__trace || [])')) || '[]');
  writeFileSync(path.join(outDir, 'stream-chunks.json'), JSON.stringify(chunks, null, 1));
  console.log(`stream chunks: ${chunks.length} (${chunks.map((c) => c.url).filter((v, i, a) => a.indexOf(v) === i).join(', ') || 'no stream URL matched'}), marker inside: ${JSON.stringify(chunks).includes(MARK)}`);
  console.log('requests after Send:');
  for (const [rid, r] of reqs) {
    if (before.has(rid)) continue;
    let body = '';
    if (r.done) {
      const res = (await send('Network.getResponseBody', { requestId: rid })).result;
      if (res) body = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body;
    }
    const hit = body.includes(MARK);
    if (hit || /google\.com|gstatic/.test(r.url)) {
      console.log(`${hit ? 'MARK> ' : '      '}${r.type} ${r.method} ${r.status} ${r.mime} ${r.bytes}B prompt_in_post=${r.post.includes(MARK)} ${r.url.split('?')[0].slice(0, 120)}`);
    }
  }
  const shot = (await send('Page.captureScreenshot', { format: 'png' })).result;
  writeFileSync(path.join(outDir, 'page.png'), Buffer.from(shot.data, 'base64'));
  console.log(`saved: ${outDir}`);
} finally {
  try {
    await send('Browser.close');
  } catch {}
  await sleep(1500);
  try {
    proc.kill('SIGKILL');
  } catch {}
  process.exit(0);
}
