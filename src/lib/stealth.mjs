// Make a headless Chromium present the same identity as the visible Chrome it is.
//
// Headless Chrome reports "HeadlessChrome/<v>" in navigator.userAgent and the User-Agent header,
// while navigator.userAgentData already reports "Google Chrome". Gemini's BotGuard reads these, and
// a session that keeps identifying as automated answers slower and stalls more within hours
// (measured 2026-11-30). The override keeps every value the browser itself reports (version,
// platform, architecture, client-hint brands) and only drops the "Headless" token.
//
// userAgentData is only exposed in secure contexts, and loading a Google page first would leak the
// headless User-Agent once per start, so the real values are read from a one-shot page served on
// 127.0.0.1 (a secure context, never leaves the machine).
import http from 'node:http';

const HIGH_ENTROPY_HINTS = ['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64', 'formFactors'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixBrands(list) {
  return (Array.isArray(list) ? list : []).map((b) => ({
    brand: String(b?.brand ?? '').replace(/^HeadlessChrome$/, 'Google Chrome'),
    version: String(b?.version ?? ''),
  }));
}

/**
 * Params for Emulation.setUserAgentOverride from what the browser reports about itself, or null
 * when nothing needs hiding (a visible Chrome, or values we could not read).
 */
export function buildUserAgentOverride(info) {
  const ua = String(info?.ua || '');
  if (!/HeadlessChrome\//.test(ua)) return null;
  const metadata = {
    brands: fixBrands(info.brands),
    fullVersionList: fixBrands(info.fullVersionList),
    platform: String(info.uaPlatform || ''),
    platformVersion: String(info.platformVersion || ''),
    architecture: String(info.architecture || ''),
    model: String(info.model || ''),
    mobile: Boolean(info.mobile),
    bitness: String(info.bitness || ''),
    wow64: Boolean(info.wow64),
  };
  if (Array.isArray(info.formFactors) && info.formFactors.length) metadata.formFactors = info.formFactors.map(String);
  return {
    userAgent: ua.replace(/HeadlessChrome\//g, 'Chrome/'),
    ...(info.platform ? { platform: String(info.platform) } : {}),
    ...(metadata.brands.length ? { userAgentMetadata: metadata } : {}),
  };
}

/** Read the browser's real identity on a throwaway 127.0.0.1 page. `pageCdp` must have Page/Runtime enabled. */
export async function readBrowserIdentity(pageCdp, timeoutMs = 8000) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>.</title>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    await pageCdp.send('Page.navigate', { url });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await pageCdp.send('Runtime.evaluate', {
        returnByValue: true,
        awaitPromise: true,
        expression: `(async () => {
          if (location.href !== ${JSON.stringify(url)} || document.readyState !== 'complete') return null;
          const d = navigator.userAgentData;
          const hev = d ? await d.getHighEntropyValues(${JSON.stringify(HIGH_ENTROPY_HINTS)}) : {};
          return { ua: navigator.userAgent, platform: navigator.platform, brands: d ? d.brands : [],
                   mobile: Boolean(d && d.mobile), uaPlatform: d ? d.platform : '', ...hev };
        })()`,
      });
      const value = res?.result?.value;
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out reading the browser identity');
      await sleep(100);
    }
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}
