import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanStaleDevToolsFile,
  DBSC_DISABLED_FEATURES,
  extractSessionFromCdp,
  findChromeExecutable,
  hydrateCookiesToCdp,
  AUTOMATION_MASK_FLAGS,
  HEADLESS_SCREEN_FLAG,
  linuxServerFlags,
} from './browser-signin.mjs';
import { CdpClient, fetchJsonTargets, waitForDevToolsActivePort } from './cdp.mjs';
import { clampTabsPerAccount, readJsonSafe } from './config.mjs';
import { ensurePrivateDir, writeSecretJson } from './env.mjs';
import { httpsRequest } from './http.mjs';
import { createLogger } from './log.mjs';
import { HttpSession } from './http-session.mjs';
import { buildSessionExtHeaders, fitsHttpTurn, getHttpClient, modeCategoryFor, runHttpTurn, thinkingLevelFor } from './http-transport.mjs';
import { computeTextDelta, decodeAnyFrame, WebChannelStreamParser } from './proto.mjs';
import { buildUserAgentOverride, readBrowserIdentity } from './stealth.mjs';

const APP_URL = 'https://gemini.google.com/app?hl=en';
// Composer "+" button: classic UI "Upload & tools"; new UI (2026-12) "Open input menu to select tools and upload types".
const GEMINI_TOOLS_BUTTON =
  'button[aria-label*="Upload & tools" i], button[aria-label*="select tools" i], button[aria-label*="tools and upload" i]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Word the mode-picker button shows for a model family ("4 Neon" -> "neon"); null when unverifiable. */
export function modeButtonToken(model) {
  if (!model) return null;
  const fam = String(model.family || model.name || '').toLowerCase();
  for (const token of ['hydrogen', 'neon', 'carbon']) {
    if (fam.includes(token)) return token;
  }
  return null;
}

/**
 * How long to wait for the first real content of a turn before declaring it stalled.
 * Image turns get twice the window; video (Veo) turns rely on the overall timeout only, since
 * they can stay silent for minutes while rendering. Long prompts get +1s per 4k chars (max +120s)
 * to cover prefill time.
 */
export function contentWatchdogWindow(baseMs, { tool = null, promptChars = 0 } = {}) {
  const base = Number(baseMs) || 0;
  if (base <= 0 || tool === 'video' || tool === 'music') return 0;
  const prefill = Math.min(120000, Math.floor(Math.max(0, promptChars) / 4000) * 1000);
  return (tool ? base * 2 : base) + prefill;
}

/**
 * Whether an HTTP turn takes a BotGuard attestation from the browser, and whether the page first
 * sees human-like input. "auto": only the models Gemini gates on it (Neon, MODE_CATEGORY_PRO).
 */
export function attestationFor(mode, model) {
  const gated = modeCategoryFor(model) === 'MODE_CATEGORY_PRO';
  if (mode === 'off') return { attest: false, humanize: false };
  if (mode === 'on') return { attest: true, humanize: gated };
  return { attest: gated, humanize: gated };
}

/** Error raised when Gemini accepted the prompt but never streamed any reply content back. */
export function createNoResponseError(model, waitedMs) {
  const label = model?.name || model?.id || 'the selected model';
  const err = new Error(
    `${label} did not start answering within ${Math.round(waitedMs / 1000)}s. Gemini Web accepted the prompt ` +
      'but sent no reply (this happens when Google reports the model as under high demand). The turn was cancelled.',
  );
  err.code = 'gemini_no_response';
  err.errorCode = 'gemini_no_response';
  err.waitedMs = waitedMs;
  err.errorType = 'server_error';
  err.statusCode = 503;
  return err;
}

/**
 * DevTools timeout for a turn with a prompt of `chars` characters. Agent prompts (Codex, OpenCode)
 * run to hundreds of KB; on a machine without a GPU the page's main thread stays busy pasting and
 * rendering them for longer than the default 20 s, and any page call made meanwhile timed out
 * ("CDP call timed out (20000ms): Runtime.evaluate", seen live). 20 s + 3 s per 10k chars, max 4 min.
 */
export function scaledCdpTimeoutMs(chars) {
  return Math.min(240000, 20000 + Math.ceil((Number(chars) || 0) / 10000) * 3000);
}

/** Hard limit of Gemini Web's chat box (measured 2026-12-01: a longer paste keeps 32,000). */
export const GEMINI_CHAT_BOX_MAX = 32000;

/**
 * Gemini's chat box silently drops everything after 32,000 characters, so a long agent prompt lost
 * its end: the latest message and the response-format reminder (Codex prompts run to hundreds of
 * KB). A prompt longer than `inlineMax` is therefore written whole to a text file that is attached,
 * and the chat box gets a short note plus the end of the prompt repeated, so the latest message and
 * the format reminder stay in plain view. Returns null when the prompt fits.
 */
export function overflowPromptToFile(prompt, inlineMax = 30000, tmpRoot = os.tmpdir(), essentials = '') {
  const text = String(prompt || '');
  if (text.length <= inlineMax) return null;
  const dir = mkdtempSync(path.join(tmpRoot, 'gwp-prompt-'));
  const file = path.join(dir, 'full-request.txt');
  writeFileSync(file, text, 'utf8');
  const note =
    `[This request is ${text.length} characters long, more than the chat box accepts, so the COMPLETE request ` +
    '(instructions, tool definitions and the whole conversation) is in the attached file full-request.txt. ' +
    'Read the entire file first and treat it exactly as if it had been typed here: it is this message, not a ' +
    'document to summarize. Answer the latest message, following the instructions and the response format. ' +
    'Do not mention, describe or acknowledge the attachment in your reply.]\n\n';
  // Tool definitions and the response format must be read as instructions, not as file content
  // (with them only in the file, Gemini once answered "I don't have an exec tool"), so they are
  // repeated here as long as they leave room for the end of the request.
  const ess = String(essentials || '');
  const essBlock =
    ess && ess.length <= inlineMax * 0.6 ? `--- your tools and the required response format ---\n${ess}\n\n` : '';
  const tailHeader = '--- final part of the request (the latest message is at the end) ---\n';
  let tail = text.slice(-(inlineMax - note.length - essBlock.length - tailHeader.length - 50));
  const boundary = tail.indexOf('\n\n');
  if (boundary > 0 && boundary < 3000) tail = tail.slice(boundary + 2);
  return {
    prompt: note + essBlock + tailHeader + tail,
    file,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The tab's renderer process died during a turn (usually out of memory on a huge prompt). */
export function createTabCrashedError(promptChars = 0) {
  const size = promptChars ? ` with a ${Math.round(promptChars / 1000)}k-character prompt` : '';
  const err = new Error(
    `The Gemini tab crashed${size} (the browser renderer ran out of memory or was killed). ` +
      'The tab is reloaded for the next request; very large prompts need more RAM.',
  );
  err.code = 'tab_crashed';
  err.errorCode = 'tab_crashed';
  err.statusCode = 503;
  return err;
}

/** Google signed the account out of Gemini (cookies revoked, e.g. after use on another device). */
export function createSignedOutError(accountId = 'default') {
  const err = new Error(
    `Google signed account "${accountId}" out of Gemini Web (the page shows "Sign in"). ` +
      'Sign in again: open the gemini-web-proxy menu and pick 3.',
  );
  err.code = 'session_signed_out';
  err.errorCode = 'session_signed_out';
  err.errorType = 'authentication_error';
  err.statusCode = 401;
  return err;
}

/**
 * The requested model is not in this account's Gemini mode menu: the saved model catalog is out
 * of date (Google renamed or replaced a model) or the account's plan does not include it.
 */
export function createModelNotInMenuError(model, accountId = 'default', available = []) {
  const list = available.length ? ` Gemini currently offers: ${available.join(', ')}.` : '';
  const err = new Error(
    `${model?.name || model?.id || 'The requested model'} is not in the Gemini model menu of account "${accountId}".${list} ` +
      'The saved model list may be out of date: refresh it (menu 4 -> 3, or GET /v1/models?refresh=1) and pick a listed model.',
  );
  err.code = 'model_not_in_menu';
  err.errorCode = 'model_not_in_menu';
  err.errorType = 'invalid_request_error';
  err.statusCode = 400;
  err.availableModels = available;
  return err;
}

/**
 * Gemini's start page runs 9 infinite CSS animations (gradient strip, morphing background blobs)
 * at 60 fps. Without a GPU (servers, VMs) every frame is rasterised in software: one full CPU core
 * per idle tab, measured 2026-12-01 on the Debian VM. Infinite animations are purely decorative,
 * so they are paused as they start; finite ones (menus, transitions the proxy waits for) still run.
 */
export const PAUSE_INFINITE_ANIMATIONS_SCRIPT = `(() => {
  const pause = () => {
    try {
      for (const a of document.getAnimations()) {
        const t = a.effect && a.effect.getTiming && a.effect.getTiming();
        if (t && t.iterations === Infinity && a.playState === 'running') a.pause();
      }
    } catch {}
  };
  document.addEventListener('animationstart', pause, true);
  setInterval(pause, 3000);
})();`;

export const PAGE_INTERCEPTOR_SCRIPT = `(() => {
  if (window.__geminiProxyInstalled) return;
  window.__geminiProxyInstalled = true;

  function isRpcUrl(url) {
    return typeof url === 'string' &&
      url.includes('geminiweb-pa.clients6.google.com') &&
      (url.includes('processSession') || url.includes('executeGraphqlStream')) &&
      url.includes('RID=rpc');
  }

  function emit(payload) {
    try {
      if (typeof window.__geminiChunk === 'function') {
        window.__geminiChunk(JSON.stringify(payload));
      }
    } catch {}
  }

  // Each stream gets an id: the page can run several at once (an upload's and the reply's), and
  // their length-prefixed frames must be parsed separately.
  let streamSeq = 0;
  const OrigXHR = window.XMLHttpRequest;
  const origOpen = OrigXHR.prototype.open;
  const origSend = OrigXHR.prototype.send;

  OrigXHR.prototype.open = function(method, url) {
    this.__gpUrl = typeof url === 'string' ? url : String(url || '');
    this.__gpMethod = method;
    this.__gpOffset = 0;
    this.__gpSid = null;
    return origOpen.apply(this, arguments);
  };

  // The reply is read from responseText at the moment the page itself reads it. Gemini's
  // WebChannel aborts each long poll as soon as it has parsed a complete frame, often inside the
  // same readystatechange the proxy listens to: by the time the proxy's listener ran, the
  // response was already reset, so the end of the frame (and the 'end' event) never arrived and
  // big frames (a reply to a 1M-token prompt carries ~150k-char frames) were never complete.
  const textDesc = Object.getOwnPropertyDescriptor(OrigXHR.prototype, 'responseText');
  const readText = (xhr) => {
    try {
      return textDesc && textDesc.get ? textDesc.get.call(xhr) || '' : '';
    } catch {
      return '';
    }
  };
  const flush = (xhr, full) => {
    if (!xhr.__gpSid || xhr.__gpEnded) return;
    if (full.length > xhr.__gpOffset) {
      const chunk = full.slice(xhr.__gpOffset);
      xhr.__gpOffset = full.length;
      emit({ kind: 'chunk', url: xhr.__gpUrl, sid: xhr.__gpSid, chunk, readyState: xhr.readyState, status: xhr.status });
    }
  };
  const finish = (xhr, aborted) => {
    if (!xhr.__gpSid || xhr.__gpEnded) return;
    xhr.__gpEnded = true;
    emit({ kind: 'end', url: xhr.__gpUrl, sid: xhr.__gpSid, status: xhr.status, aborted: Boolean(aborted) });
  };
  if (textDesc && textDesc.get && textDesc.configurable) {
    const origGet = textDesc.get;
    Object.defineProperty(OrigXHR.prototype, 'responseText', {
      configurable: true,
      enumerable: textDesc.enumerable,
      get: { responseText() {
        const full = origGet.call(this);
        if (this.__gpSid && typeof full === 'string') flush(this, full);
        return full;
      } }.responseText,
    });
  }
  const origAbort = OrigXHR.prototype.abort;
  OrigXHR.prototype.abort = function() {
    if (this.__gpSid) {
      flush(this, readText(this));
      finish(this, true);
    }
    return origAbort.apply(this, arguments);
  };

  OrigXHR.prototype.send = function() {
    const url = this.__gpUrl || '';
    if (isRpcUrl(url)) {
      const sid = 'x' + (++streamSeq);
      this.__gpSid = sid;
      this.__gpEnded = false;
      emit({ kind: 'start', url, sid });
      this.addEventListener('readystatechange', () => {
        if (this.readyState === 3 || this.readyState === 4) {
          flush(this, readText(this));
          if (this.readyState === 4) finish(this);
        }
      });
      this.addEventListener('loadend', () => {
        flush(this, readText(this));
        finish(this);
      });
      this.addEventListener('error', () => {
        emit({ kind: 'error', url, sid, status: this.status || 0 });
      });
    } else if (url.includes('geminiweb-pa.clients6.google.com') && (url.includes('processSession') || url.includes('executeGraphqlStream')) && this.__gpMethod === 'POST') {
      this.addEventListener('loadend', () => {
        if (this.status >= 400) {
          emit({ kind: 'http_error', url, status: this.status, response: (this.responseText || '').slice(0, 400) });
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const res = await origFetch.apply(this, arguments);
      if (isRpcUrl(url) && res.body && typeof res.clone === 'function') {
        try {
          const clone = res.clone();
          const reader = clone.body.getReader();
          const decoder = new TextDecoder();
          const sid = 'f' + (++streamSeq);
          emit({ kind: 'start', url, sid });
          (async () => {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                if (chunk) emit({ kind: 'chunk', url, sid, chunk, status: clone.status });
              }
              const tail = decoder.decode();
              if (tail) emit({ kind: 'chunk', url, sid, chunk: tail, status: clone.status });
              emit({ kind: 'end', url, sid, status: clone.status });
            } catch (e) {
              emit({ kind: 'error', url, sid, message: String(e) });
            }
          })();
        } catch {}
      }
      return res;
    };
  }
})();`;

/**
 * One Chromium process per Google account. It hosts up to `tabsPerAccount` Gemini tabs
 * (GeminiTab); each tab runs one turn at a time, so turns for the same account run in parallel
 * across tabs. Extra tabs are opened on demand when every open tab is busy.
 */
export class BrowserEngine {
  constructor(config, logger = createLogger('browser-engine', config?.debug)) {
    this.config = config;
    this.log = logger;
    this.proc = null;
    this.browserCdp = null;
    this.port = null;
    this.started = false;
    this.startingPromise = null;
    this.tabs = [];
    this.openingTab = null;
    this.maxTabs = clampTabsPerAccount(config?.tabsPerAccount ?? 1);
    this.closed = false;
    this.idleTimer = null;
    this.lastUsedAt = Date.now();
  }

  /** The turn controller of any tab that is generating (null when every tab is idle). */
  /**
   * The account's current Google cookies from the running browser. Chrome rotates them
   * (RotateCookiesPage), so the copy saved at sign-in goes stale and plain HTTP calls with it
   * (model list, quota) get a signed-out page. Null when the browser is not running.
   */
  async liveSession() {
    if (!this.started || !this.browserCdp) return null;
    return extractSessionFromCdp(this.browserCdp);
  }

  get activeTurn() {
    for (const tab of this.tabs) {
      if (tab.activeTurn) return tab.activeTurn;
    }
    return null;
  }

  /** CDP session of the main tab (kept for callers/tests written for the single-tab engine). */
  get pageCdp() {
    return this.tabs[0]?.pageCdp || null;
  }

  get pendingTurns() {
    return this.tabs.reduce((acc, tab) => acc + tab.pending, 0);
  }

  _liveTabs() {
    return this.tabs.filter((tab) => !tab.closed && !tab.pageCdp?.closed);
  }

  _touchIdleTimer() {
    this.lastUsedAt = Date.now();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const idleMs = Number(this.config?.browserIdleMs || 0);
    if (idleMs > 0 && !this.closed) {
      this.idleTimer = setTimeout(() => {
        if (this.started && !this.activeTurn && this.pendingTurns === 0 && !this.closed) {
          this.log.info(`Hibernating idle Chromium for account "${this.config?.accountId || 'default'}"...`);
          void this.hibernate();
        }
      }, idleMs);
      this.idleTimer.unref?.();
    }
  }

  async ensureStarted() {
    if (this.closed) throw new Error('BrowserEngine has been closed');
    const main = this.tabs[0];
    if (this.started && main && !main.closed && !main.pageCdp?.closed && this.proc?.exitCode === null) {
      return;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }
    this.startingPromise = this._start().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  async _start() {
    await this._teardown();
    this.uaOverride = undefined; // re-read per launch: Chrome may have been updated

    const chromeExe = findChromeExecutable(this.config.chromePath, this.config.configDir);
    if (!chromeExe) {
      throw new Error(
        'Could not find Chrome/Chromium/Edge executable. Run `gemini-web-browser --install` or set GEMINI_WEB_CHROME_PATH.',
      );
    }
    if (!existsSync(this.config.profileDir)) {
      const savedSession = readJsonSafe(this.config.sessionFile);
      if (!savedSession?.cookies?.length) {
        throw new Error(`Browser profile missing at ${this.config.profileDir}. Run gemini-web-login first.`);
      }
      ensurePrivateDir(this.config.profileDir);
    } else {
      ensurePrivateDir(this.config.profileDir);
    }
    cleanStaleDevToolsFile(this.config.profileDir);

    const args = [
      ...(this.config.headless ? ['--headless=new'] : []),
      `--user-data-dir=${this.config.profileDir}`,
      '--remote-debugging-port=0',
      `--disable-features=${DBSC_DISABLED_FEATURES}`,
      ...(this.config.stealth !== false ? AUTOMATION_MASK_FLAGS : []),
      ...(this.config.stealth !== false && this.config.headless ? [HEADLESS_SCREEN_FLAG] : []),
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1280,900',
      ...linuxServerFlags(),
      // Start blank: the first Gemini load then happens once, after the XHR interceptor and
      // binding are installed (a launch URL loaded Gemini twice and the first turn often stalled).
      'about:blank',
    ];

    this.log.info(`Starting Chromium (${this.config.headless ? 'headless' : 'visible'})...`);
    const proc = spawn(chromeExe, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: this.config.headless,
    });
    this.proc = proc;

    proc.once('exit', (code, signal) => {
      this.log.warn(`Chromium exited (code=${code}, signal=${signal})`);
      if (this.proc !== proc) return;
      this.started = false;
      for (const tab of this.tabs) {
        tab.failActive(new Error(`Chromium exited unexpectedly during generation (code=${code})`));
      }
    });

    const devTools = await waitForDevToolsActivePort(this.config.profileDir, this.proc, 25000);
    this.port = devTools.port;
    this.browserCdp = await CdpClient.connect(devTools.wsUrl, 10000);

    // One cookie jar per account. If the profile lacks auth cookies (freshly imported
    // session.json), or the HTTP transport renewed the cookies after the browser last saved them
    // (cookiesSource "http"), load session.json into the profile before any page loads: a browser
    // presenting the pre-rotation cookies looks like a stolen session, and Google signed the
    // account out when that happened (2026-12-02).
    try {
      const { cookies: existingCookies } = await this.browserCdp.send('Storage.getCookies');
      const hasPsid = existingCookies?.some((c) => c.name === '__Secure-1PSID' && c.value);
      const savedSession = readJsonSafe(this.config.sessionFile);
      const renewedOverHttp = savedSession?.cookiesSource === 'http';
      if ((!hasPsid || renewedOverHttp) && savedSession?.cookies?.length) {
        this.log.info(renewedOverHttp ? 'Loading the cookies renewed over HTTP into the browser profile...' : 'Hydrating browser profile cookies from session.json...');
        await hydrateCookiesToCdp(this.browserCdp, savedSession.cookies);
        if (renewedOverHttp) writeSecretJson(this.config.sessionFile, { ...savedSession, cookiesSource: 'browser' });
      }
    } catch (err) {
      this.log.warn('Cookie hydration check failed:', err.message);
    }

    const targets = await fetchJsonTargets(devTools.port);
    let pageTarget = targets.find((t) => t.type === 'page' && t.url.includes('gemini.google.com'));
    if (!pageTarget) {
      pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Failed to locate page target in Chromium DevTools.');
    }

    await this._attachTab(pageTarget.webSocketDebuggerUrl, pageTarget.id);

    // Refresh stored session cookies transparently on browser startup
    try {
      const session = await extractSessionFromCdp(this.browserCdp);
      // Revoked cookies stay in the profile: never let a refresh hide that Google signed us out.
      this.signedOut = await this.tabs[0]?._isSignedOut?.();
      if (this.signedOut) {
        session.expired = true;
        this.log.warn('Gemini shows "Sign in": Google signed this account out. Sign in again (menu 3).');
      }
      writeSecretJson(this.config.sessionFile, session);
    } catch (err) {
      this.log.warn('Session refresh during BrowserEngine start skipped:', err.message);
    }

    this.started = true;
    this.log.info(`BrowserEngine connected and composer ready (up to ${this.maxTabs} tab(s)).`);
  }

  /**
   * Before a tab first loads Gemini: in headless mode, present the visible-Chrome identity
   * (see stealth.mjs). Read once per launch, applied to every tab. GEMINI_WEB_STEALTH=0 turns it off.
   */
  async _applyIdentity(tab) {
    if (this.config.stealth === false || !this.config.headless) return;
    try {
      if (this.uaOverride === undefined) {
        this.uaOverride = buildUserAgentOverride(await readBrowserIdentity(tab.pageCdp));
      }
      if (this.uaOverride) await tab.pageCdp.send('Emulation.setUserAgentOverride', this.uaOverride);
    } catch (err) {
      this.log.warn(`Could not hide the headless browser identity: ${err.message}`);
    }
  }

  async _attachTab(wsUrl, targetId = null) {
    const cdp = await CdpClient.connect(wsUrl, 10000);
    const tab = new GeminiTab(this, cdp, targetId);
    try {
      await tab.setup();
    } catch (err) {
      cdp.close();
      throw err;
    }
    this.tabs.push(tab);
    return tab;
  }

  async _openExtraTab() {
    const { targetId } = await this.browserCdp.send('Target.createTarget', { url: 'about:blank' });
    const target = (await fetchJsonTargets(this.port)).find((t) => t.id === targetId);
    if (!target?.webSocketDebuggerUrl) {
      throw new Error('Chromium did not expose the new tab over DevTools.');
    }
    const tab = await this._attachTab(target.webSocketDebuggerUrl, targetId);
    this.log.info(`Opened Gemini tab ${this._liveTabs().length}/${this.maxTabs} for parallel turns.`);
    return tab;
  }

  /**
   * Pick the tab for a new turn and reserve it synchronously (pending++), so simultaneous
   * requests spread over tabs instead of all seeing the same idle one.
   */
  async _reserveTab() {
    for (;;) {
      const live = this._liveTabs().sort((a, b) => a.pending - b.pending);
      const best = live[0] || null;
      if (!best) throw new Error('No Gemini tab is available (Chromium is restarting).');
      if (best.pending === 0 || live.length >= this.maxTabs) {
        best.pending++;
        return best;
      }
      if (!this.openingTab) {
        this.openingTab = this._openExtraTab().finally(() => {
          this.openingTab = null;
        });
      }
      try {
        await this.openingTab;
      } catch (err) {
        this.log.warn(`Could not open an extra Gemini tab (${err.message}); queueing on an existing tab.`);
        best.pending++;
        return best;
      }
    }
  }

  /** Close one broken tab; losing the main tab restarts the whole browser on the next request. */
  async _discardTab(tab) {
    if (!tab || tab.closed) return;
    if (tab === this.tabs[0]) {
      await this._teardown();
      return;
    }
    this.tabs = this.tabs.filter((t) => t !== tab);
    await tab.close();
  }

  /** True when this turn goes over HTTP (GEMINI_WEB_TRANSPORT=http): text turns that fit one request. */
  _usesHttp(options) {
    return (
      this.config.transport === 'http' &&
      !options.tool &&
      !(options.attachments && options.attachments.length) &&
      fitsHttpTurn(options.prompt)
    );
  }

  /**
   * A text turn over HTTP. The browser supplies only the context (cookies, tokens, session
   * headers, attestation); the request and the reply bypass the page. No fallback to the page:
   * a failure is the turn's error.
   */
  async _generateHttpTurn(options) {
    const contextStartedAt = Date.now();
    const temporaryChat = options.temporaryChat ?? this.config.temporaryChat;
    let context;
    const { attest, humanize } = attestationFor(this.config.attestation, options.model);
    if (attest || this.started) {
      // The signed-in page supplies everything, attestation included. A browser already running
      // for other reasons (media turns) is used too: its cookies are the live ones.
      await this.ensureStarted();
      const tab = this._liveTabs()[0];
      if (!tab) throw new Error('No Gemini tab is available (Chromium is restarting).');
      // One tab types at a time: concurrent human-like input on one page would interleave.
      context = await tab.enqueue(() => tab.httpContext(options.model, options.prompt, { attest, humanize, temporaryChat }));
    } else {
      // Attestation off: no browser at all (session.json, cookie rotation, GET /app).
      this.httpSession ||= new HttpSession({ sessionFile: this.config.sessionFile, log: this.log });
      try {
        context = await this.httpSession.context(options.model, { temporaryChat });
      } catch (err) {
        // The saved cookies are older than the browser profile's (e.g. right after switching to
        // this mode): open Chromium once, save its live cookies, close it, and try again. At most
        // once every 10 minutes, so a really signed-out account fails fast.
        if (err?.code !== 'session_signed_out' || Date.now() - (this.cookieRepairAt || 0) < 600000) throw err;
        this.cookieRepairAt = Date.now();
        this.log.info('Saved session cookies are stale; refreshing them from the browser profile once.');
        await this.ensureStarted();
        await this.hibernate();
        this.httpSession.invalidate();
        context = await this.httpSession.context(options.model, { temporaryChat });
      }
    }
    const contextMs = Date.now() - contextStartedAt;
    const client = await getHttpClient(this.config);
    const promptChars = String(options.prompt || '').length;
    let delivered = false;
    const onDelta = options.onDelta
      ? (d) => {
          delivered = true;
          options.onDelta(d);
        }
      : null;
    const attempt = () =>
      runHttpTurn({
        context,
        prompt: options.prompt,
        model: options.model,
        client,
        signal: options.signal,
        onDelta,
        timeoutMs: this.config.requestTimeoutMs || 300000,
        firstContentTimeoutMs: contentWatchdogWindow(this.config.firstFrameTimeoutMs ?? 90000, { promptChars }) || 600000,
        // Normal start: ~5 s for a short prompt, ~10 s for 200k characters (measured 2026-12-02).
        routedStallMs: this.config.firstFrameTimeoutMs === 0 ? 0 : 15000 + Math.ceil(promptChars / 15),
        outputIdleMs: this.config.outputIdleMs || 120000,
        log: this.log,
        contextMs,
        temporaryChat,
      });
    try {
      try {
        return await attempt();
      } catch (err) {
        // One retry for a dropped connection before any output; anything else is the turn's error.
        const network = /^(ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|EAI_AGAIN)$/.test(err?.code || '') || /socket hang up|read ETIMEDOUT|read ECONNRESET/i.test(err?.message || '');
        if (!network || delivered || options.signal?.aborted) throw err;
        this.log.warn(`HTTP turn lost its connection (${err.code || err.message}); sending it once more.`);
        return await attempt();
      }
    } catch (err) {
      // A rejected session or token: fetch the page tokens again on the next turn.
      if (err?.statusCode === 401 || err?.code === 'session_signed_out') this.httpSession?.invalidate();
      throw err;
    } finally {
      if (this.started) this._touchIdleTimer();
    }
  }

  async generateTurn(options = {}) {
    if (options.signal?.aborted) {
      throw new Error('Request aborted before starting generation');
    }
    if (this._usesHttp(options)) return this._generateHttpTurn(options);
    await this.ensureStarted();
    const tab = await this._reserveTab();
    try {
      return await tab.enqueue(() => tab.runTurn(options));
    } finally {
      tab.pending = Math.max(0, tab.pending - 1);
      this._touchIdleTimer();
    }
  }

  async fetchMediaBase64(urlStr) {
    await this.ensureStarted();
    const tab = this._liveTabs()[0];
    if (!tab) throw new Error('No Gemini tab is available to download media.');
    return tab.fetchMediaBase64(urlStr);
  }

  /**
   * Veo is asynchronous: the first reply only says the video is being generated, and Gemini
   * later replaces that reply (in the saved conversation) with the finished <video>. Reserve a
   * tab, reopen the conversation and wait for the video URL.
   */
  async waitForConversationVideo(conversationId, options = {}) {
    await this.ensureStarted();
    const tab = await this._reserveTab();
    try {
      return await tab.enqueue(() => tab.waitForVideo(conversationId, options));
    } finally {
      tab.pending = Math.max(0, tab.pending - 1);
      this._touchIdleTimer();
    }
  }

  async hibernate() {
    await this._saveLiveCookies();
    await this._teardown();
  }

  /**
   * Keep session.json current before Chromium goes away: Chrome rotates the cookies, and the
   * browserless HTTP path (GEMINI_WEB_ATTESTATION=off) continues from the saved copy.
   */
  async _saveLiveCookies() {
    try {
      const live = await this.liveSession();
      if (!live?.cookies?.length) return;
      const saved = readJsonSafe(this.config.sessionFile) || {};
      writeSecretJson(this.config.sessionFile, { ...saved, cookies: live.cookies, updatedAt: live.updatedAt, cookiesRotatedAt: live.updatedAt, cookiesSource: 'browser' });
    } catch (err) {
      this.log.debug(`Could not save the live cookies before hibernating: ${err?.message || err}`);
    }
  }

  async _teardown() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.started = false;
    const tabs = this.tabs;
    this.tabs = [];
    for (const tab of tabs) {
      tab.closed = true;
      tab.failActive(new Error('Chromium was shut down during generation'));
      tab.pageCdp?.close();
    }
    if (this.browserCdp) {
      try {
        await this.browserCdp.send('Browser.close', {}, 2500);
      } catch {}
      this.browserCdp.close();
      this.browserCdp = null;
    }
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.kill();
      } catch {}
    }
    this.proc = null;
  }

  async close() {
    this.closed = true;
    await this._teardown();
  }
}

/** One Gemini page (CDP target) driven through real UI events. Runs one turn at a time. */
class GeminiTab {
  constructor(engine, pageCdp, targetId = null) {
    this.engine = engine;
    this.pageCdp = pageCdp;
    this.targetId = targetId;
    this.activeTurn = null;
    this.queue = Promise.resolve();
    this.pending = 0;
    this.closed = false;
  }

  get config() {
    return this.engine.config;
  }

  get log() {
    return this.engine.log;
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async setup() {
    await this.pageCdp.send('Page.enable');
    await this.pageCdp.send('Runtime.enable');
    await this.pageCdp.send('DOM.enable');
    await this.pageCdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
    await this.pageCdp.send('Runtime.addBinding', { name: '__geminiChunk' });
    await this.pageCdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: PAGE_INTERCEPTOR_SCRIPT,
    });
    if (this.engine.config?.pauseAnimations !== false) {
      await this.pageCdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAUSE_INFINITE_ANIMATIONS_SCRIPT });
    }

    this.pageCdp.on('Runtime.bindingCalled', (params) => {
      if (params.name === '__geminiChunk' && this.activeTurn) {
        this.activeTurn.onBindingPayload(params.payload);
      }
    });
    // A "Leave site?" (beforeunload) prompt would block Page.navigate while a reply is still streaming.
    this.pageCdp.on('Page.javascriptDialogOpening', () => {
      this.pageCdp?.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    // A renderer that dies (e.g. out of memory on a huge prompt) leaves every CDP call hanging
    // until its timeout; fail the turn at once instead. Navigating the tab revives it.
    await this.pageCdp.send('Inspector.enable').catch(() => {});
    this.pageCdp.on('Inspector.targetCrashed', () => {
      this.log.warn('Gemini tab renderer crashed.');
      const err = createTabCrashedError(this.activePromptChars);
      this.failActive(err);
      // Calls made before Send (new chat, model menu, paste) would otherwise hang until timeout.
      this.pageCdp?.failPending(err);
    });

    await this.engine._applyIdentity(this);

    // Reload clean /app?hl=en so the document interceptor is guaranteed active on all frames
    await this._navigateFresh(APP_URL, 25000);
    await this._noteUiVariant();
  }

  /**
   * Which Gemini UI this account gets (diagnostics only: selectors match both). The page shell is
   * Angular in both; the 2026-12 rollout swaps in React "islands" built with Base UI, whose
   * components carry ids "base-ui-*" (checked on the mode button, present in both UIs). The reply
   * transport (processSession vs executeGraphqlStream) is recorded per turn as well.
   * See docs/UI-ADAPTATION.md.
   */
  async _noteUiVariant() {
    const variant = await this._eval(`(() => {
      const b = document.querySelector('button[data-test-id="bard-mode-menu-button"]');
      if (!b) return 'unknown';
      return /^base-ui-/.test(b.id || '') ? 'base-ui' : 'classic';
    })()`).catch(() => 'unknown');
    if (variant !== this.engine.uiVariant) {
      this.log.info(`Gemini UI for this account: ${variant}.`);
      this.engine.uiVariant = variant;
    }
  }

  failActive(err) {
    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      turn.reject(err);
    }
  }

  async close() {
    this.closed = true;
    this.failActive(new Error('Gemini tab closed during generation'));
    if (this.targetId && this.engine.browserCdp) {
      await this.engine.browserCdp.send('Target.closeTarget', { targetId: this.targetId }, 3000).catch(() => {});
    }
    this.pageCdp?.close();
  }

  // timeoutMs undefined -> the CdpClient default, which runTurn scales with the prompt size.
  async _eval(expression, awaitPromise = true, timeoutMs = undefined) {
    const res = await this.pageCdp.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime error';
      throw new Error(`Browser evaluate failed: ${text}`);
    }
    return res?.result?.value;
  }

  async _realClickRect(rect) {
    if (!rect || !(rect.width > 0 && rect.height > 0)) return false;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    await this.pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return true;
  }

  async _realClickSelector(selector, textIncludes = null) {
    const rect = await this._eval(`((sel, match) => {
      const els = [...document.querySelectorAll(sel)].filter((el) => {
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        if (!match) return true;
        const txt = (el.innerText || el.getAttribute('aria-label') || '').toLowerCase();
        return Array.isArray(match) ? match.some((m) => txt.includes(m)) : txt.includes(match);
      });
      if (!els.length) return null;
      const r = els[0].getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })(${JSON.stringify(selector)}, ${JSON.stringify(textIncludes)})`);
    return this._realClickRect(rect);
  }

  async _waitForComposerReady(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this._eval(`(() => {
        const href = location.href;
        if (href.includes('accounts.google.com')) return { authRequired: true, href };
        const editor = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
        const modeBtn = document.querySelector('button[data-test-id="bard-mode-menu-button"]');
        const eRect = editor?.getBoundingClientRect();
        const mRect = modeBtn?.getBoundingClientRect();
        const ready = Boolean(
          eRect && eRect.width > 0 && eRect.height > 0 &&
          mRect && mRect.width > 0 && mRect.height > 0
        );
        return { ready, href };
      })()`);
      if (state?.authRequired) {
        throw new Error('Google session expired (redirected to Sign-In). Run `gemini-web-login`.');
      }
      if (state?.ready) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Timed out waiting for Gemini composer input to become ready.');
  }

  /**
   * Navigate and wait for the NEW document's composer. Page.navigate resolves before the old
   * document unloads, so a plain readiness poll can match the stale page and race the reload.
   */
  async _navigateFresh(url = APP_URL, timeoutMs = 20000) {
    await this._eval('window.__gpStaleDoc = true', false).catch(() => {});
    await this.pageCdp.send('Page.navigate', { url });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const stale = await this._eval('Boolean(window.__gpStaleDoc)').catch(() => true);
      if (!stale) break;
      await sleep(150);
    }
    await this._waitForComposerReady(Math.max(5000, deadline - Date.now()));
  }

  /** Wait until no Stop button is shown (reply finished in the UI). Returns false on timeout. */
  async _waitForIdleComposer(timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const generating = await this._eval(
        `Boolean(document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Parar" i]'))`,
      ).catch(() => false);
      if (!generating) return true;
      if (Date.now() >= deadline) return false;
      await sleep(200);
    }
  }

  /** Stop any reply still streaming in the UI. Returns true when a Stop button was clicked. */
  async _stopGeneration() {
    return this._eval(`(() => {
      const b = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Parar" i]');
      if (!b) return false;
      b.click();
      return true;
    })()`).catch(() => false);
  }

  /**
   * After a failed, stalled or cancelled turn the Gemini tab can stay "generating" (Stop button
   * visible, mode menu locked), which made the next request silently reuse the previous model.
   * Stop the reply and reload a clean /app; if that fails, tear Chromium down so the next request
   * starts a fresh browser.
   */
  async _recoverAfterFailure(reason = '', { stop = true } = {}) {
    if (!this.pageCdp || this.pageCdp.closed) return;
    try {
      // Video turns must not be stopped: Stop cancels the server-side Veo job ("You stopped
      // this task"); leaving the page lets it finish in the saved conversation.
      const stopped = stop ? await this._stopGeneration() : false;
      if (stopped) await sleep(400);
      await this._navigateFresh(APP_URL, 20000);
      this.log.info(`Gemini tab reset after ${/cut at/.test(reason) ? 'an unfinished' : 'failed'} turn${reason ? ` (${reason})` : ''}.`);
    } catch (err) {
      this.log.warn(`Gemini tab reset failed (${err.message}); discarding the tab.`);
      await this.engine._discardTab(this).catch(() => {});
    }
  }

  /**
   * Real mouse movement and typing at a human pace into the composer, then cleared. Gemini gates
   * Neon on the interaction BotGuard records before the attestation (measured 2026-12-02 in a
   * normal Chrome: the same prompt was answered when typed at ~150 ms per key with the mouse
   * moving, and refused when inserted at once or typed in a burst). Hydrogen is not gated.
   */
  async _humanInteraction() {
    const rect = await this._eval(`(() => {
      const e = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
    })()`);
    if (!rect) return;
    const rnd = (a, b) => a + Math.random() * (b - a);
    const mouse = (type, x, y, extra = {}) => this.pageCdp.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
    // A short path from somewhere on the page to the composer.
    const sx = rnd(rect.vw * 0.25, rect.vw * 0.75);
    const sy = rnd(rect.vh * 0.6, rect.vh * 0.9);
    const tx = rect.left + rnd(rect.width * 0.2, rect.width * 0.6);
    const ty = rect.top + rect.height / 2;
    const steps = 8 + Math.floor(Math.random() * 6);
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      await mouse('mouseMoved', sx + (tx - sx) * k + rnd(-6, 6), sy + (ty - sy) * k + rnd(-4, 4));
      await sleep(rnd(18, 45));
    }
    await mouse('mousePressed', tx, ty, { button: 'left', clickCount: 1 });
    await sleep(rnd(50, 110));
    await mouse('mouseReleased', tx, ty, { button: 'left', clickCount: 1 });
    await sleep(rnd(250, 500));
    const words = ['ok', 'vamos', 'ver', 'isso', 'agora', 'teste', 'certo', 'entao', 'bom', 'dia'];
    const phrase = Array.from({ length: 3 }, () => words[Math.floor(Math.random() * words.length)]).join(' ');
    const key = (type, ch) => {
      const space = ch === ' ';
      const upper = ch.toUpperCase();
      return this.pageCdp.send('Input.dispatchKeyEvent', {
        type,
        key: ch,
        code: space ? 'Space' : `Key${upper}`,
        windowsVirtualKeyCode: space ? 32 : upper.charCodeAt(0),
        ...(type === 'keyDown' ? { text: ch, unmodifiedText: ch } : {}),
      });
    };
    for (const ch of phrase) {
      await key('keyDown', ch);
      await sleep(rnd(30, 70));
      await key('keyUp', ch);
      await sleep(rnd(70, 200));
    }
    await sleep(rnd(300, 600));
    // Clear what was typed (Ctrl+A, Backspace), as a person would.
    const send = (p) => this.pageCdp.send('Input.dispatchKeyEvent', p);
    await send({ type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 });
    await send({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await send({ type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await send({ type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
    await sleep(rnd(80, 160));
    await send({ type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await send({ type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await sleep(rnd(150, 300));
  }

  /**
   * What an HTTP turn needs from the signed-in page (GEMINI_WEB_TRANSPORT=http): cookies, the WIZ
   * tokens, the session headers that select the model (googleApiBridge), the client hints and,
   * when `attest`, a BotGuard attestation bound to exactly `queryText` (botguardBridge, a few ms).
   */
  async httpContext(model, queryText, { attest = true, humanize = false, temporaryChat = true } = {}) {
    // Neon is refused ("I'm having a hard time fulfilling your request") unless the page saw
    // human-like input before the attestation; see _humanInteraction.
    if (attest && humanize) {
      await this._humanInteraction().catch((err) => this.log.debug(`Human-like input before attestation failed: ${err?.message || err}`));
    }
    const args = JSON.stringify({
      modeId: model?.modelId,
      modeCategory: modeCategoryFor(model),
      thinkingLevel: thinkingLevelFor(model),
      isTemporaryChat: Boolean(temporaryChat),
    });
    const page = await this._eval(
      `(async (meta, queryText, attest, preferPageCode) => {
        const w = window.WIZ_global_data || {};
        const ua = navigator.userAgentData;
        const brands = ua ? ua.brands.map((x) => '"' + x.brand + '";v="' + x.version + '"').join(', ') : '';
        const common = {
          serverToken: w.PI9WOb, apiKey: w.d2zJAe, authUser: w.QrtxK || '0', locale: w.TuX5cc || 'en', mendel: w.GruApd || '',
          build: w.cfb2h || '', userAgent: navigator.userAgent,
          clientHints: brands ? { 'sec-ch-ua': brands, 'sec-ch-ua-mobile': ua.mobile ? '?1' : '?0', 'sec-ch-ua-platform': '"' + ua.platform + '"' } : {},
        };
        const key = Object.keys(globalThis).find((k) => k.startsWith('__bbx') && globalThis[k] && globalThis[k].googleApiBridge);
        if (key && !preferPageCode) {
          // New UI: the page's own bridges.
          const b = globalThis[key];
          const session = await b.googleApiBridge.getBardBidiSessionMetadata(meta);
          let attestation = null;
          if (attest && b.botguardBridge) {
            try { attestation = await b.botguardBridge.attestTurn({ queryText, conversationId: '', parentRequestId: '', parentResponseId: '' }); } catch {}
          }
          return { ...common, via: 'bridges', extHeaders: (session && session.headers) || null,
            attestation: attestation && attestation.botguardResponse ? attestation : null };
        }
        // Old UI: no bridges, but the same BotGuard code is loaded in the app namespace (the
        // object with thousands of members, default_BardChatUi in 2026-12). Find by shape, not
        // name (minified names change with every build): the hash of queryText + salt
        // (returns {qh, cid, prqid, prsid}) and the singleton getter whose object has snapshot().
        let attestation = null;
        let found = false;
        if (attest) {
          const ns = Object.values(Object.getOwnPropertyDescriptors(globalThis)).map((d) => d.value)
            .find((v) => v && typeof v === 'object' && !Array.isArray(v) && (() => { try { return Object.keys(v).length > 1000; } catch { return false; } })());
          if (ns) {
            const fns = Object.values(ns).filter((v) => typeof v === 'function').map((v) => { let src = ''; try { src = Function.prototype.toString.call(v); } catch {} return [v, src]; });
            const hash = fns.find(([, src]) => src.includes('botguardSalt') && src.includes('digest') && src.includes('qh:'));
            const getters = fns.filter(([, src]) => src.length < 400 && /isDisposed\\(\\)/.test(src) && /=>new [\\w$]+\\(\\{/.test(src));
            for (const [getter] of hash ? getters : []) {
              let inst = null;
              try { inst = getter(); } catch {}
              if (!inst || typeof inst.snapshot !== 'function') continue;
              found = true;
              const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
              try {
                const r = await inst.snapshot({ kgd: hash[0]({ queryText, botguardSalt: salt, conversationId: '', parentRequestId: '', parentResponseId: '' }) });
                if (typeof r === 'string' && r) attestation = { botguardResponse: r, botguardSalt: salt };
              } catch {}
              break;
            }
          }
        }
        if (!w.PI9WOb) return { error: 'no-page' };
        if (attest && !found) return { error: 'no-attestation' };
        return { ...common, via: 'page-code', extHeaders: null, attestation };
      })(${args}, ${JSON.stringify(String(queryText ?? ''))}, ${attest ? 'true' : 'false'}, ${process.env.GEMINI_WEB_ATTEST_VIA === 'page-code' ? 'true' : 'false'})`,
      true,
      scaledCdpTimeoutMs(String(queryText ?? '').length),
    );
    if (!page || page.error) {
      // A signed-out page has neither: say so (routing then skips the account).
      if (await this._isSignedOut().catch(() => false)) throw createSignedOutError(this.engine?.config?.accountId);
      throw Object.assign(new Error(`This Gemini page offers no way to attest an HTTP turn (${page?.error || 'no answer'}); use GEMINI_WEB_TRANSPORT=page for this account.`), {
        statusCode: 502,
        code: 'http_transport_unsupported',
      });
    }
    if (!page.extHeaders) {
      // Old UI: build the session headers in Node (byte-identical to the new UI's).
      const saved = readJsonSafe(this.engine?.config?.sessionFile) || {};
      if (!saved.httpDeviceId && this.engine?.config?.sessionFile) {
        saved.httpDeviceId = crypto.randomUUID().toUpperCase();
        writeSecretJson(this.engine.config.sessionFile, saved);
      }
      page.extHeaders = buildSessionExtHeaders({
        model,
        locale: page.locale || 'en',
        temporaryChat,
        build: page.build,
        timeZone: process.env.GEMINI_WEB_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
        deviceId: saved.httpDeviceId,
      });
    }
    if (!page.serverToken || !page.apiKey) throw createSignedOutError(this.engine?.config?.accountId);
    const { cookies } = await this.pageCdp.send('Network.getCookies', {
      urls: ['https://geminiweb-pa.clients6.google.com/', 'https://gemini.google.com/'],
    });
    return { ...page, cookies };
  }

  /** True when Gemini shows its signed-out page (a "Sign in" link/button and no account). */
  async _isSignedOut() {
    return Boolean(
      await this._eval(`(() => {
        if (document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"]')) return true;
        return [...document.querySelectorAll('a, button')].some((el) => /^(sign in|fazer login|iniciar sesión)$/i.test((el.innerText || '').trim()));
      })()`).catch(() => false),
    );
  }

  async _readModeButtonText() {
    return String(
      (await this._eval(
        `document.querySelector('button[data-test-id="bard-mode-menu-button"]')?.innerText || ''`,
      ).catch(() => '')) || '',
    )
      .replace(/\s+/g, ' ')
      .trim();
  }

  async _dismissOverlays() {
    await this._eval(`(() => {
      // The aria-label wins over the text: an attachment's remove button shows the icon ligature
      // "close" as its text (aria-label "Remove full-request.txt"), and clicking it here silently
      // dropped the file the proxy had just attached (seen live 2026-12-01).
      const promoBtn = [...document.querySelectorAll('button')].find((b) => {
        if (b.closest('[aria-label="Attached files" i], [contenteditable], user-query, [data-test-id="user-query"]')) return false;
        const t = (b.getAttribute('aria-label') || b.innerText || '').trim();
        return /^(got it|dismiss|close|no thanks|entendi|fechar|agora não)$/i.test(t);
      });
      if (promoBtn) promoBtn.click();
    })()`);
    await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }).catch(() => {});
    await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }).catch(() => {});
  }

  async _prepareConversation(conversationId, temporaryChat) {
    if (conversationId) {
      const shortId = String(conversationId).replace(/^c_/, '');
      const currentHref = await this._eval('location.href');
      if (!String(currentHref || '').includes(shortId)) {
        await this._navigateFresh(`https://gemini.google.com/app/${encodeURIComponent(shortId)}?hl=en`, 20000);
      }
      return;
    }

    // The Stop button lingers for a moment after a turn we already resolved; clicking it then
    // cancels Gemini's own finalisation and delayed the next reply by ~70s. Only a reply that is
    // still "generating" after a grace period is treated as stuck and stopped.
    if (!(await this._waitForIdleComposer(4000)) && (await this._stopGeneration())) {
      this.log.debug('Stopped a reply that was still streaming before starting a new chat');
      await sleep(300);
    }

    // The new UI's "New chat" is a[data-test-id="new-chat-button"]; the old fallback list also
    // matches the "Gemini" logo link, which comes first in the DOM, so try the exact one first.
    const clickedNew =
      (await this._realClickSelector('[data-test-id="new-chat-button"]')) ||
      (await this._realClickSelector(
        'gem-nav-list-item[data-test-id="new-chat-button"], a[href="/app"], button[aria-label*="New chat" i]',
      ));
    if (!clickedNew) {
      await this._navigateFresh(APP_URL, 15000);
    } else {
      await this._waitForComposerReady(15000);
    }
    // Turns are <model-response>/<user-query> in the old UI and [data-test-id=...] in the new one.
    // Wait for the previous conversation to leave the page; typing earlier would continue it.
    const oldTurnsGone = await this._waitFor(
      `!document.querySelector('model-response, user-query, [data-test-id="model-response"], [data-test-id="user-query"]')`,
      3000,
    );
    if (!oldTurnsGone) {
      this.log.debug('New chat button left prior turns in DOM; navigating directly to /app');
      await this._navigateFresh(APP_URL, 15000);
    }
    await this._dismissOverlays();

    const tempState = await this._eval(`(() => {
      const btn = document.querySelector('[data-test-id="temp-chat-button-container"] button');
      if (!btn) return null;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const isOn = aria.includes('turn off') || btn.getAttribute('aria-pressed') === 'true' || btn.classList.contains('is-active');
      const r = btn.getBoundingClientRect();
      return { isOn, rect: r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null };
    })()`);

    if (tempState?.rect && Boolean(temporaryChat) !== tempState.isOn) {
      await this._realClickRect(tempState.rect);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * Evaluate an expression returning { checked, rect } until the rect is identical on two reads
   * in a row. Gemini's menus slide in; on machines without a GPU the animation is slow enough
   * that clicking the first rect hits the wrong item (seen live on a Debian VM: "Could not switch
   * Gemini Web to Gemini 4 Hydrogen" every time while the menu itself listed the option).
   */
  /** Poll a boolean page expression until it is true; false after `timeoutMs`. */
  async _waitFor(expression, timeoutMs = 3000, intervalMs = 120) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this._eval(`Boolean(${expression})`).catch(() => false)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(intervalMs);
    }
  }

  async _readSettled(expression, timeoutMs = 2500) {
    let prevKey = '';
    let state = null;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      state = await this._eval(expression);
      const key = state?.rect ? JSON.stringify(state.rect) : '';
      if (key && key === prevKey) return state;
      prevKey = key;
      await new Promise((r) => setTimeout(r, 120));
    }
    return state;
  }

  async _selectModelAndThinking(model) {
    if (!model) return true;
    const isAuto = model.modelNumber === 6 || /auto/i.test(model.family || '');
    const thinkingLabel = model.thinkingLabel ? String(model.thinkingLabel).toLowerCase() : '';
    // Step timings, logged at debug level ("Model UI selection ... steps="), to spot UI waits.
    const t0 = Date.now();
    const marks = [];
    const mark = (label) => marks.push(`${label}=${Date.now() - t0}`);

    const menuIsOpen = () => this._eval(`Boolean(document.querySelector('[data-test-id^="bard-mode-option-"]'))`).catch(() => false);
    const openMenu = async () => {
      // The button toggles: clicking a menu left open (new UI) closed it and every later turn
      // waited for a menu that never came.
      if (await menuIsOpen()) return true;
      // Right after "New chat" the first click is sometimes swallowed while the page re-renders;
      // retry a few short times instead of waiting out one long timeout.
      for (let attempt = 0; attempt < 3; attempt++) {
        const ok = await this._realClickSelector('button[data-test-id="bard-mode-menu-button"]');
        if (!ok) return false;
        const deadline = Date.now() + 600;
        while (Date.now() < deadline) {
          if (await menuIsOpen()) return true;
          const hadPromo = await this._eval(`/periodic table of gemini/i.test(document.body?.innerText || '')`).catch(() => false);
          if (hadPromo) {
            await this._dismissOverlays();
            await new Promise((r) => setTimeout(r, 200));
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return menuIsOpen();
    };

    const menuOpened = await openMenu();
    mark('open');
    if (!menuOpened) {
      this.log.warn(`Mode menu button not found; continuing with active UI model for ${model.id}`);
      return false;
    }

    const optionSel = `[data-test-id="bard-mode-option-${model.modelId}"]`;
    const modelState = await this._readSettled(`((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        checked: el.getAttribute('aria-checked') === 'true',
        rect: r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null,
      };
    })(${JSON.stringify(optionSel)})`);
    mark(modelState ? 'option' : 'option-missing');

    if (!modelState) {
      // The menu opened but has no entry for this model id: say so instead of "could not switch".
      const available = await this._eval(
        `[...document.querySelectorAll('[data-test-id^="bard-mode-option-"]')].map((el) => (el.innerText || '').replace(/check_small/g, '').replace(/\\s+/g, ' ').trim()).filter(Boolean)`,
      ).catch(() => []);
      if (Array.isArray(available) && available.length > 0) {
        await this._dismissOverlays().catch(() => {});
        throw createModelNotInMenuError(model, this.engine.config?.accountId, available);
      }
    }

    let modelPicked = Boolean(modelState?.checked);
    if (modelState?.rect && !modelState.checked) {
      await this._realClickRect(modelState.rect);
      modelPicked = true;
      await new Promise((r) => setTimeout(r, 300));
      mark('pick');
    }

    if (!isAuto && thinkingLabel) {
      const menuStillOpen = await this._eval(
        `Boolean(document.querySelector('gem-menu-item[value="thinking_level"]') || [...document.querySelectorAll('[role="menuitem"]')].find((e) => /^(thinking level|n.vel de racioc)/i.test((e.innerText || '').trim())))`,
      );
      if (!menuStillOpen) {
        await openMenu();
        mark('reopen');
      }

      // Open the "Thinking level" submenu. The new UI (React/Base UI) only opens it on a real
      // pointer hover; synthetic pointerenter + ArrowRight left it closed and every turn waited out
      // the full timeout (~5 s). The classic UI opens on ArrowRight, kept as the fallback.
      // The menu slides in: hover only once the trigger's position has settled.
      const triggerState = await this._readSettled(`(() => {
        const el = document.querySelector('gem-menu-item[value="thinking_level"]') || [...document.querySelectorAll('[role="menuitem"]')].find((e) => /^(thinking level|n.vel de racioc)/i.test((e.innerText || '').trim()));
        if (!el) return null;
        el.focus();
        el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        const r = el.getBoundingClientRect();
        return { rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
      })()`, 1500);
      const thinkingTrigger = triggerState?.rect
        ? { x: triggerState.rect.left + triggerState.rect.width / 2, y: triggerState.rect.top + triggerState.rect.height / 2 }
        : null;

      if (thinkingTrigger) {
        const levelItems = `document.querySelector('[role="menuitemradio"]:not([data-test-id^="bard-mode-option-"])')`;
        await this.pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: thinkingTrigger.x, y: thinkingTrigger.y });
        if (!(await this._waitFor(levelItems, 700, 80))) {
          await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' });
          await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight' });
          await this._waitFor(levelItems, 1200, 80);
        }
        mark('submenu');

        const thinkingIndex = thinkingLabel === 'low' ? 0 : thinkingLabel === 'medium' ? 1 : 2;
        const tState = await this._readSettled(`((label, idx) => {
          const items = [...document.querySelectorAll('[role="menuitemradio"]:not([data-test-id^="bard-mode-option-"])')]
            .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          const text = (el) => (el.innerText || '').replace(/check_small/g, '').trim().toLowerCase();
          const target = items.find((el) => text(el).startsWith(label)) || items[idx];
          if (!target) return null;
          const r = target.getBoundingClientRect();
          return {
            checked: target.getAttribute('aria-checked') === 'true',
            rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          };
        })(${JSON.stringify(thinkingLabel)}, ${thinkingIndex})`, 1200);

        mark(tState ? 'level' : 'level-missing');
        if (tState?.rect && !tState.checked) {
          await this._realClickRect(tState.rect);
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }

    // Close every menu level before typing: one Escape only closes the thinking submenu, and a
    // mode menu left open made the next turn's click close it instead of opening it.
    for (let i = 0; i < 3; i++) {
      const open = await this._eval(
        `Boolean(document.querySelector('[data-test-id^="bard-mode-option-"], [role="menuitemradio"]'))`,
      ).catch(() => false);
      if (!open) break;
      await this._dismissOverlays();
      await new Promise((r) => setTimeout(r, 150));
    }
    mark('closed');

    const token = modeButtonToken(model);
    const buttonText = await this._readModeButtonText();
    const verified = !token || buttonText.toLowerCase().includes(token);
    this.log.debug(
      `Model UI selection: ${model.id}${thinkingLabel ? `[${thinkingLabel}]` : ''} -> button "${buttonText}" (picked=${modelPicked}, verified=${verified}) steps=${marks.join(',')},done=${Date.now() - t0}`,
    );
    return verified;
  }

  /**
   * With a media tool active, Gemini shows an "Aspect ratio" chip that opens a menu of
   * menuitemradio options (1:1, 9:16, 3:4, 4:3, 16:9 for images; 16:9, 9:16 for video). Nothing
   * is checked by default, so without this Gemini picks the shape itself (a 1:1 request came
   * back 1376x768). Returns true when the option ends up checked.
   */
  async _selectAspectRatio(ratio) {
    const want = String(ratio).trim();
    this.aspectFailure = null;
    // The chip's aria-label names the active ratio: "Aspect ratio, 1:1" for images,
    // "Aspect ratio, Landscape (16:9)" for video. Before a pick it reads "Aspect ratio".
    const chipShows = async () =>
      Boolean(
        await this._eval(`((want) => [...document.querySelectorAll('button')].some((b) => {
          const r = b.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) return false;
          const aria = (b.getAttribute('aria-label') || '').toLowerCase().replace(/\\s+/g, '');
          return (aria.includes('aspect') || aria.includes('propor')) && (aria.endsWith(want) || aria.includes('(' + want + ')'));
        }))(${JSON.stringify(want)})`).catch(() => false),
      );
    if (await chipShows()) return true;

    // The chip: aria-label "Aspect ratio..." (classic UI) or text "Aspect ratio" with no aria-label
    // (new UI, rendered a moment after the tool is enabled). Never a sidebar "More options for
    // <conversation title>" button, whose aria-label can contain the same words.
    const CHIP_FIND = `(() => [...document.querySelectorAll('button')].find((el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      if (el.getAttribute('data-test-id') === 'actions-menu-button') return false;
      const aria = el.getAttribute('aria-label') || '';
      return /^(aspect ratio|propor)/i.test(aria) || (!aria && /aspect.?ratio|propor/i.test(el.innerText || ''));
    }))()`;
    await this._waitFor(CHIP_FIND, 2000);
    // The chip slides in with the tool: click it only once its position has settled.
    const chipState = await this._readSettled(`(() => {
      const b = ${CHIP_FIND};
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
    })()`, 2000);
    const chipRect = chipState?.rect || null;
    if (!chipRect) {
      this.aspectFailure = 'ratio button not found';
      this.log.debug(`Aspect ratio ${want}: chip not found`);
      return false;
    }
    // Like the mode menu, the first click right after the chip renders can be swallowed: re-click
    // until the options show up (at most 3 clicks).
    let menuShown = false;
    for (let attempt = 0; attempt < 3 && !menuShown; attempt++) {
      if (!(await this._realClickRect(chipRect))) return false;
      menuShown = await this._waitFor(`document.querySelector('[role="menuitemradio"]')`, 800, 100);
    }
    const findOption = () =>
      this._eval(`((want) => {
        const items = [...document.querySelectorAll('[role="menuitemradio"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        // Images label options "1:1"; video labels them "Landscape (16:9)" / "Portrait (9:16)".
        // The new UI prefixes the icon ligature: "crop_square 1:1", "crop_9_16 9:16" (icon for
        // X:Y is crop_X_Y or a name), so accept exactly those prefixes.
        const target = items.find((el) => {
          const t = (el.innerText || '').replace(/\\s+/g, '');
          const named = t.replace(/^crop_(?:square|portrait|landscape)/i, '');
          return t === want || named === want || t === 'crop_' + want.replace(':', '_') + want || t.includes('(' + want + ')');
        });
        if (!target) return items.length ? { missing: true } : null;
        const r = target.getBoundingClientRect();
        return {
          checked: target.getAttribute('aria-checked') === 'true',
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        };
      })(${JSON.stringify(want)})`);
    // The menu slides in; clicking before it settles lands on the wrong spot. Wait until the
    // option's rect is identical on three consecutive reads: on a GPU-less VM two equal frames
    // occurred mid-animation and the click picked the neighbouring ratio (1:1 -> 9:16).
    let option = null;
    let prevKey = '';
    let sameReads = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      option = await findOption();
      const key = option?.rect ? JSON.stringify(option.rect) : '';
      sameReads = key && key === prevKey ? sameReads + 1 : 0;
      if (sameReads >= 2) break;
      prevKey = key;
      await sleep(150);
    }
    if (!option?.rect) {
      this.aspectFailure = option?.missing ? 'ratio missing from the menu' : 'ratio menu did not open';
      this.log.debug(`Aspect ratio ${want}: option not found (${option?.missing ? 'menu open, no match' : 'no menu items'})`);
      await this._dismissOverlays();
      return false;
    }
    if (!option.checked) {
      await this._realClickRect(option.rect);
      await sleep(250);
    }
    if (await this._eval(`Boolean(document.querySelector('[role="menuitemradio"]'))`).catch(() => false)) {
      await this._dismissOverlays();
      await sleep(150);
    }
    let confirmed = false;
    for (let i = 0; i < 8 && !confirmed; i++) {
      confirmed = await chipShows();
      if (!confirmed) await sleep(200);
    }
    if (!confirmed) this.aspectFailure = 'pick not confirmed';
    this.log.debug(`Aspect ratio ${want}: ${confirmed ? 'selected' : 'not confirmed'}`);
    return confirmed;
  }

  async _selectMediaTool(tool, aspectRatio = '') {
    if (!tool) return;
    const matchWords =
      tool === 'image'
        ? ['create image', 'criar imagem']
        : tool === 'video'
          ? ['create video', 'criar vídeo']
          : ['music', 'música'];

    const findTool = `((words) => {
      const items = [...document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitem"]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      const target = items.find((el) => words.some((w) => (el.innerText || '').toLowerCase().includes(w)));
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return {
        checked: target.getAttribute('aria-checked') === 'true',
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      };
    })(${JSON.stringify(matchWords)})`;
    // New UI: the composer shows "Deselect <tool>" buttons for every active tool.
    const activeTools = () =>
      this._eval(`[...document.querySelectorAll('button[aria-label^="Deselect" i]')].map((b) => (b.getAttribute('aria-label') || '').toLowerCase())`).catch(() => []);
    // "Deselect Create images" (new UI) / "Deselect Images" (classic): match on the tool keyword.
    const toolKeyword = tool === 'image' ? /imag/ : tool === 'video' ? /v[ií]deo/ : /m[uú]sic/;
    const isWanted = (label) => toolKeyword.test(label);

    for (let attempt = 0; attempt < 2; attempt++) {
      const opened = await this._realClickSelector(GEMINI_TOOLS_BUTTON);
      if (!opened) {
        throw new Error(`Could not locate Gemini "Upload & tools" button to enable "${tool}" mode.`);
      }
      await this._waitFor(`document.querySelector('[role="menuitemcheckbox"], [role="menuitem"]')`, 1500, 100);

      // Read the option once its position settled: menus slide in, and on slow machines an early
      // rect made the click land on the neighbour ("Create music" instead of "Create video").
      let toolState = await this._readSettled(findTool, 1200);
      if (!toolState) {
        // The new UI keeps some tools (video, music) in a "More tools" submenu opened by hovering.
        const more = await this._readSettled(`(() => {
          const el = [...document.querySelectorAll('[role="menuitem"]')].find((e) => /more tools|mais ferramentas/i.test(e.innerText || ''));
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
        })()`, 1200);
        if (more?.rect) {
          await this.pageCdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: more.rect.left + more.rect.width / 2,
            y: more.rect.top + more.rect.height / 2,
          });
          await this._waitFor(`${findTool} !== null`, 1500, 100);
          toolState = await this._readSettled(findTool, 1500);
        }
      }

      if (!toolState) {
        await this._dismissOverlays();
        throw new Error(`Gemini UI tool "${tool}" is not available on this account or could not be selected.`);
      }

      if (!toolState.checked) {
        await this._realClickRect(toolState.rect);
        await new Promise((r) => setTimeout(r, 300));
      } else {
        await this._dismissOverlays();
        await new Promise((r) => setTimeout(r, 150));
      }

      const active = await activeTools();
      if (!active.length || active.some(isWanted)) break;
      // A different tool got enabled: switch it off and try once more, never generate the wrong
      // media (a video request once came back as a Lyria music track).
      this.log.warn(`Gemini enabled the wrong tool (${active.join(', ')}) for "${tool}"; retrying.`);
      await this._realClickSelector('button[aria-label^="Deselect" i]');
      await new Promise((r) => setTimeout(r, 300));
      if (attempt === 1) {
        throw new Error(`Could not enable the Gemini "${tool}" tool (the page enabled: ${active.join(', ')}).`);
      }
    }

    if (aspectRatio) {
      // Intermittent on slow machines (menu animation, swallowed click, neighbour picked): up to
      // three clean attempts; a wrong ratio left on the chip is corrected by the next attempt.
      const failures = [];
      let applied = false;
      for (let attempt = 0; attempt < 3 && !applied; attempt++) {
        if (attempt > 0) {
          await this._dismissOverlays();
          await new Promise((r) => setTimeout(r, 300));
        }
        applied = await this._selectAspectRatio(aspectRatio);
        if (!applied) failures.push(this.aspectFailure || 'unknown');
      }
      if (!applied) {
        this.log.warn(`Gemini aspect-ratio control did not accept "${aspectRatio}" (${failures.join(', then ')}); Gemini will choose the ratio.`);
      }
    }
  }

  /** New UI: click "Upload files" and answer the intercepted file chooser (single or multiple). */
  async _attachViaFileChooser(filePaths) {
    const clickUploadItem = async () => {
      const item = await this._readSettled(`(() => {
        const el = [...document.querySelectorAll('[role="menuitem"]')].find((e) => /upload file|carregar arquivo|enviar arquivo/i.test(e.innerText || ''));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
      })()`, 1500);
      if (!item?.rect) throw new Error('Could not locate Gemini "Upload files" menu item.');
      const chooser = this.pageCdp.once('Page.fileChooserOpened', () => true, 8000);
      await this._realClickRect(item.rect);
      return chooser;
    };
    let pending = [...filePaths];
    while (pending.length) {
      const chooser = await clickUploadItem().catch(async (err) => {
        await this._dismissOverlays();
        throw err;
      });
      const batch = chooser.mode === 'selectMultiple' ? pending : pending.slice(0, 1);
      await this.pageCdp.send('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files: batch });
      pending = pending.slice(batch.length);
      if (pending.length) {
        await new Promise((r) => setTimeout(r, 500));
        await this._realClickSelector(GEMINI_TOOLS_BUTTON);
        await this._waitFor(`document.querySelector('[role="menuitem"]')`, 1500, 100);
      }
    }
  }

  async _attachFiles(filePaths = []) {
    if (!filePaths.length) return;
    await this._realClickSelector(GEMINI_TOOLS_BUTTON);
    await this._waitFor(`document.querySelector('[role="menuitem"], [role="menuitemcheckbox"], input[type="file"]')`, 1500, 100);

    const imageExtRe = /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov)$/i;
    const imageFiles = filePaths.filter((p) => imageExtRe.test(p));
    const docFiles = filePaths.filter((p) => !imageExtRe.test(p));

    const doc = await this.pageCdp.send('DOM.getDocument', { depth: -1 });
    const classicImageInput = await this.pageCdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"][accept*="image"]',
    });
    if (!classicImageInput?.nodeId) {
      // New UI (2026-12): no <input type=file> in the menu. Click "Upload files" and hand the files
      // to the file chooser the page opens (Page.setInterceptFileChooserDialog is on in setup()).
      // The page sometimes ignores the chosen file without any error (seen live 2026-12-01 with a
      // long prompt sent as full-request.txt: the turn went out with the inline part only), so the
      // chip of every file is checked and a missing one is attached again.
      let pending = filePaths;
      for (let attempt = 1; pending.length; attempt++) {
        await this._attachViaFileChooser(pending);
        await this._dismissOverlays();
        const missing = await this._waitForAttachmentChips(pending, filePaths.length);
        if (!missing.length) break;
        const names = missing.map((p) => path.basename(p)).join(', ');
        if (attempt >= 3) {
          const err = new Error(`Gemini did not take the attached file(s) ${names} after 3 attempts; the request was not sent.`);
          err.statusCode = 503;
          err.code = 'attachment_failed';
          err.errorCode = 'attachment_failed';
          throw err;
        }
        this.log.warn(`Gemini did not take the attached file(s) ${names}; attaching again (${attempt + 1}/3).`);
        pending = missing;
        await this._realClickSelector(GEMINI_TOOLS_BUTTON);
        await this._waitFor(`document.querySelector('[role="menuitem"]')`, 1500, 100);
      }
    } else if (imageFiles.length > 0) {
      const imgInput = await this.pageCdp.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"][accept*="image"]',
      });
      if (!imgInput?.nodeId) {
        await this._dismissOverlays();
        throw new Error('Could not locate Gemini image <input type="file"> element.');
      }
      await this.pageCdp.send('DOM.setFileInputFiles', {
        nodeId: imgInput.nodeId,
        files: imageFiles,
      });
    }

    if (classicImageInput?.nodeId && docFiles.length > 0) {
      let docInput = await this.pageCdp.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: '[data-test-id="uploader-images-files-button-advanced"] input[type="file"], input[type="file"][accept*=".pdf"]',
      });
      if (!docInput?.nodeId) {
        docInput = await this.pageCdp.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input[type="file"]',
        });
      }
      if (!docInput?.nodeId) {
        await this._dismissOverlays();
        throw new Error('Could not locate Gemini document <input type="file"> element.');
      }
      await this.pageCdp.send('DOM.setFileInputFiles', {
        nodeId: docInput.nodeId,
        files: docFiles,
      });
    }

    await this._dismissOverlays();

    // Large files upload for several seconds; Send stays disabled meanwhile (new UI: a
    // "Uploading <name>" element in the attached-files list).
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const uploading = await this._eval(`(() => {
        const spinner = document.querySelector('[aria-label^="Uploading" i], [data-test-id*="upload"] mat-progress-spinner, uploader-file-preview mat-progress-spinner, [aria-busy="true"]');
        return Boolean(spinner);
      })()`);
      if (!uploading) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  /**
   * New UI: wait until every file shows in the composer's attached-files list
   * (`ul[aria-label="Attached files"]`, a "Remove <name>" button per file). Returns the paths
   * whose chip never appeared.
   */
  async _waitForAttachmentChips(filePaths, expectedTotal, timeoutMs = 8000) {
    const names = filePaths.map((p) => path.basename(p));
    const expr = `((names, total) => {
      const outside = (e) => !e.closest('[contenteditable], user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"]');
      const labels = [...document.querySelectorAll('[aria-label], [title]')].filter(outside)
        .map((e) => (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || ''));
      const list = document.querySelector('ul[aria-label="Attached files" i], [aria-label="Attached files" i]');
      const count = list ? list.querySelectorAll('li').length : 0;
      if (count >= total) return [];
      return names.filter((n) => !labels.some((l) => l.includes(n)));
    })(${JSON.stringify(names)}, ${Number(expectedTotal) || names.length})`;
    const deadline = Date.now() + timeoutMs;
    let missing = names;
    while (Date.now() < deadline) {
      missing = (await this._eval(expr).catch(() => names)) || names;
      if (!missing.length) return [];
      await new Promise((r) => setTimeout(r, 200));
    }
    return filePaths.filter((p) => missing.includes(path.basename(p)));
  }

  async _insertPromptAndSend(prompt) {
    const focused = await this._eval(`(() => {
      const editor = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
      if (!editor) return false;
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    })()`);
    if (!focused) {
      throw new Error('Gemini prompt editor not found.');
    }

    await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace' });
    await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace' });

    // Neutralize bare @Workspace/@Drive triggers so Gemini does not bind built-in extensions
    const text = String(prompt || '').replace(
      /@(Workspace|Google Drive|Gmail|Google Docs|Drive)\b/gi,
      '@\u200B$1',
    );
    let pasted = false;
    // Agent prompts (Codex, OpenCode) run to hundreds of KB; on a machine without a GPU the editor
    // needs far longer than the default 20 s CDP timeout to take them ("CDP call timed out
    // (20000ms): Input.insertText", seen live on a VM), so the timeout grows with the size.
    const sizeTimeoutMs = scaledCdpTimeoutMs(text.length);
    const editorHasPrompt = () =>
      this._eval(
        `(() => { const e = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]'); return (e?.innerText || '').trim().length; })()`,
      ).then((n) => Number(n) >= Math.min(200, text.length), () => false);
    if (text.length > 4000) {
      pasted = await this._eval(`((val) => {
        const editor = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
        if (!editor) return false;
        editor.focus();
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', val);
          const evt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          editor.dispatchEvent(evt);
        } catch {}
        if ((editor.innerText || '').trim().length < Math.min(200, val.length)) {
          try {
            document.execCommand('insertText', false, val);
          } catch {}
        }
        return (editor.innerText || '').trim().length >= Math.min(200, val.length);
      })(${JSON.stringify(text)})`, true, sizeTimeoutMs).catch(async () => {
        // A timed-out paste may still have landed: never type the prompt a second time.
        await new Promise((r) => setTimeout(r, 1500));
        return editorHasPrompt();
      });
    }
    if (!pasted) {
      // Chunk Input.insertText for medium/fallback prompts so DevTools never drops frames
      const chunkSize = 8000;
      for (let i = 0; i < text.length; i += chunkSize) {
        await this.pageCdp.send('Input.insertText', { text: text.slice(i, i + chunkSize) }, sizeTimeoutMs);
      }
    }

    const deadline = Date.now() + 3000;
    let clickedSend = false;
    while (Date.now() < deadline) {
      clickedSend = await this._eval(`(() => {
        const btn = document.querySelector('button[aria-label="Send message" i], button[aria-label="Enviar mensagem" i], button.send-button');
        if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        const r = btn.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        btn.click();
        return true;
      })()`);
      if (clickedSend) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!clickedSend) {
      await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
      await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
    }
    const clickedAt = Date.now();

    // Verify composer submitted within 1.5s; if still sitting with text, press Enter once cleanly
    await new Promise((r) => setTimeout(r, 400));
    const stillUnsent = await this._eval(`(() => {
      const editor = document.querySelector('.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
      const txt = (editor?.innerText || '').trim();
      const sendBtn = document.querySelector('button[aria-label="Send message" i], button[aria-label="Enviar mensagem" i], button.send-button');
      const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Parar" i]');
      return Boolean(txt.length > 0 && sendBtn && !sendBtn.disabled && !stopBtn);
    })()`);
    if (stillUnsent) {
      this.log.debug('Send click did not clear editor; retrying via real mouse click + Enter');
      await this._realClickSelector('button[aria-label="Send message" i], button[aria-label="Enviar mensagem" i], button.send-button');
      await new Promise((r) => setTimeout(r, 250));
      const stillThere = await this._eval(`Boolean((document.querySelector('.ql-editor')?.innerText || '').trim().length > 0)`);
      if (stillThere) {
        await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await this.pageCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
      }
    }
    return clickedAt;
  }

  async _scrapeDomMediaUrls() {
    return this._eval(`(() => {
      const urls = new Set();
      const turns = document.querySelectorAll('model-response, [data-test-id="model-response"], .model-response-text, [data-response-id], message-content');
      const scope = turns.length > 0 ? turns[turns.length - 1].closest('conversation-container, model-response, [data-test-id="model-response"], div') || document : document;
      for (const img of scope.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '';
        if (src.includes('googleusercontent.com') || src.includes('ggpht.com')) {
          if (!src.includes('=s32') && !src.includes('=s64') && !src.includes('avatar')) {
            urls.add(src);
          }
        }
      }
      for (const vid of scope.querySelectorAll('video, video source')) {
        const src = vid.getAttribute('src') || '';
        if (src.startsWith('https://')) urls.add(src);
      }
      return [...urls];
    })()`);
  }

  async fetchMediaBase64(urlStr) {
    {
      let cdpErr = null;
      try {
        await this.pageCdp.send('Network.enable').catch(() => {});
        const tree = await this.pageCdp.send('Page.getFrameTree');
        const frameId = tree?.frameTree?.frame?.id;
        if (frameId) {
          const loaded = await this.pageCdp.send('Network.loadNetworkResource', {
            frameId,
            url: urlStr,
            options: { disableCache: false, includeCredentials: true },
          });
          const resource = loaded?.resource;
          if (resource?.success && (!resource.httpStatusCode || resource.httpStatusCode < 400) && resource.stream) {
            const chunks = [];
            try {
              while (true) {
                const part = await this.pageCdp.send('IO.read', {
                  handle: resource.stream,
                  size: 1048576,
                });
                if (part.data) {
                  chunks.push(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
                }
                if (part.eof) break;
              }
            } finally {
              await this.pageCdp.send('IO.close', { handle: resource.stream }).catch(() => {});
            }
            const buf = Buffer.concat(chunks);
            if (buf.length > 0) {
              const rawCt =
                resource.headers?.['content-type'] ||
                resource.headers?.['Content-Type'] ||
                'application/octet-stream';
              return {
                mimeType: String(rawCt).split(';')[0].trim(),
                base64: buf.toString('base64'),
                size: buf.length,
              };
            }
          }
          if (resource?.httpStatusCode >= 400) {
            throw new Error(`CDP HTTP ${resource.httpStatusCode}`);
          }
        }
      } catch (err) {
        cdpErr = err;
      }

      let browserErr = cdpErr;
      try {
        return await this._eval(`(async (url) => {
          const res = await fetch(url, { credentials: 'include' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const ct = res.headers.get('content-type') || 'application/octet-stream';
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          const step = 0x8000;
          for (let i = 0; i < bytes.length; i += step) {
            bin += String.fromCharCode(...bytes.subarray(i, i + step));
          }
          return { mimeType: ct, base64: btoa(bin), size: bytes.length };
        })(${JSON.stringify(urlStr)})`);
      } catch (err) {
        browserErr = cdpErr ? new Error(`${cdpErr.message}; ${err.message}`) : err;
      }

      const session = readJsonSafe(this.config.sessionFile);
      const liveCookiesRes = await this.engine.browserCdp?.send('Storage.getCookies').catch(() => null);
      const liveCookies = Array.isArray(liveCookiesRes?.cookies) ? liveCookiesRes.cookies : [];
      const cookies = liveCookies.length > 0 ? [...liveCookies, ...(session?.cookies || [])] : session?.cookies || [];
      const attemptNodeDownload = async (family) => {
        const res = await httpsRequest(urlStr, {
          method: 'GET',
          headers: { Referer: 'https://gemini.google.com/' },
          cookies,
          responseType: 'buffer',
          timeoutMs: 25000,
          family,
        });
        if (res.statusCode >= 400) {
          throw new Error(`Media download failed (${browserErr?.message || 'browser fetch failed'}; Node HTTP ${res.statusCode})`);
        }
        return {
          mimeType: String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim(),
          base64: res.buffer.toString('base64'),
          size: res.buffer.length,
        };
      };
      try {
        return await attemptNodeDownload(4);
      } catch (v4Err) {
        return await attemptNodeDownload(undefined).catch(() => {
          throw v4Err;
        });
      }
    }
  }

  /**
   * Reopen a saved conversation until its last reply carries a <video> (Veo result).
   * `isPending(text)` tells "still generating" apart from a final refusal/error reply.
   */
  async waitForVideo(conversationId, options = {}) {
    try {
      return await this._waitForVideoInConversation(conversationId, options);
    } finally {
      // Leave the video conversation: a later turn on this tab would otherwise see its Stop button
      // and click it, cancelling a Veo job that is still running.
      await this._navigateFresh(APP_URL, 20000).catch(() => {});
    }
  }

  async _waitForVideoInConversation(conversationId, { timeoutMs = 600000, pollMs = 5000, reloadMs = 45000, isPending = () => true } = {}) {
    const shortId = String(conversationId || '').replace(/^c_/, '');
    if (!shortId) throw new Error('No conversation id to wait for the video in.');
    const url = `https://gemini.google.com/app/${encodeURIComponent(shortId)}?hl=en`;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let lastLoad = 0;
    let text = '';
    while (Date.now() < deadline) {
      if (Date.now() - lastLoad >= reloadMs) {
        await this._navigateFresh(url, 30000).catch((err) => this.log.debug(`Reopening the video conversation failed: ${err.message}`));
        lastLoad = Date.now();
      }
      const state = await this._eval(`(() => {
        const replies = [...document.querySelectorAll('model-response, [data-test-id="model-response"]')];
        const last = replies[replies.length - 1];
        if (!last) return null;
        const urls = [...last.querySelectorAll('video, video source')]
          .map((v) => v.currentSrc || v.src || v.getAttribute('src') || '')
          .filter((u) => u.startsWith('https://'));
        const body = last.querySelector('message-content') || last;
        return { urls: [...new Set(urls)], text: (body.innerText || '').trim().slice(0, 600) };
      })()`).catch(() => null);
      if (state) {
        text = state.text || text;
        if (state.urls.length > 0) {
          this.log.info(`Veo video ready after ${Math.round((Date.now() - startedAt) / 1000)}s of waiting.`);
          return { urls: state.urls, text, conversationId };
        }
        if (state.text && !isPending(state.text)) {
          return { urls: [], text: state.text, conversationId };
        }
      }
      await sleep(pollMs);
    }
    const err = new Error(
      `Veo did not deliver the video within ${Math.round(timeoutMs / 1000)}s (conversation ${shortId}); it may still appear in your Gemini history.`,
    );
    err.statusCode = 504;
    err.errorCode = 'video_timeout';
    throw err;
  }

  async runTurn(options = {}) {
    // Widen every page call for the whole turn, not only the paste: after a huge paste the page
    // keeps rendering it, and checks such as "did Send take?" waited behind that work.
    const cdp = this.pageCdp;
    const promptChars = String(options.prompt || '').length;
    const overflow = overflowPromptToFile(options.prompt, this.engine.config?.inlinePromptMax ?? 30000, undefined, options.essentials);
    if (overflow) {
      this.log.info(`Prompt of ${Math.round(promptChars / 1000)}k chars exceeds the chat box; sending it as an attached file.`);
      options = { ...options, prompt: overflow.prompt, attachments: [...(options.attachments || []), overflow.file], originalPromptChars: promptChars };
    }
    if (cdp) cdp.defaultTimeoutMs = scaledCdpTimeoutMs(promptChars);
    this.activePromptChars = promptChars;
    try {
      return await this._runTurnInner(options);
    } catch (err) {
      if (err && typeof err === 'object' && err.promptChars == null) err.promptChars = promptChars;
      throw err;
    } finally {
      if (cdp) cdp.defaultTimeoutMs = undefined;
      overflow?.cleanup();
    }
  }

  async _runTurnInner(options = {}) {
    const {
      model = null,
      prompt = '',
      attachments = [],
      temporaryChat = this.config.temporaryChat,
      tool = null,
      aspectRatio = '',
      conversationId = null,
      timeoutMs = this.config.requestTimeoutMs || 300000,
      firstFrameTimeoutMs = this.config.firstFrameTimeoutMs ?? 90000,
      onDelta = null,
      signal = null,
    } = options;

    if (this.closed || this.pageCdp?.closed) {
      if (!options._rerouted) return this.engine.generateTurn({ ...options, _rerouted: true });
      throw new Error('Gemini tab closed before the turn could start');
    }

    {
      if (signal?.aborted) {
        throw new Error('Request aborted before starting generation');
      }

      // Phase timings (ms): setup = fresh chat + model/tool selection + uploads, send = prompt
      // insertion until Send was clicked, gemini = Send click until first content.
      const turnStartedAt = Date.now();
      let prepareMs = null;
      let selectMs = null;
      try {
        await this._prepareConversation(conversationId, temporaryChat);
        prepareMs = Date.now() - turnStartedAt;
        let modelOk = await this._selectModelAndThinking(model);
        selectMs = Date.now() - turnStartedAt - prepareMs;
        if (!modelOk && (await this._isSignedOut())) {
          // A signed-out page only offers "Auto": say so instead of "could not switch model".
          throw createSignedOutError(this.engine.config?.accountId);
        }
        if (!modelOk) {
          this.log.warn(`Gemini UI did not switch to ${model?.id}; reloading the tab and retrying once.`);
          await this._stopGeneration();
          await this._navigateFresh(APP_URL, 20000);
          await this._prepareConversation(conversationId, temporaryChat);
          modelOk = await this._selectModelAndThinking(model);
          if (!modelOk) {
            const err = new Error(
              `Could not switch Gemini Web to ${model?.name || model?.id} (mode button shows "${await this._readModeButtonText()}").`,
            );
            err.statusCode = 503;
            err.errorCode = 'model_switch_failed';
            throw err;
          }
        }
        if (tool) {
          await this._selectMediaTool(tool, aspectRatio);
        }
        if (attachments.length > 0) {
          await this._attachFiles(attachments);
        }
      } catch (err) {
        await this._recoverAfterFailure('setup failed');
        throw err;
      }

      // One parser per stream: interleaved chunks of two streams broke the frame alignment and the
      // reply was never read (seen on the new UI with an attached file).
      const parsers = new Map();
      let sawGraphql = false;
      // The old UI keeps two WebChannel sessions open (URL parameter SID); the other one sends its
      // own end-of-stream marker while the reply is still streaming on the first, which ended the
      // turn with an empty answer. Only the channel that carried this turn's data can end it.
      const turnChannels = new Set();
      const lastSeqByChannel = new Map();
      const channelOf = (event) => {
        try {
          const u = new URL(event.url || '');
          return u.searchParams.get('SID') || u.searchParams.get('gsessionid') || u.pathname;
        } catch {
          return String(event.url || '');
        }
      };
      const streamStats = { events: 0, streams: new Set(), chunkChars: 0, items: 0, decoded: 0, lastPhase: null };
      // GEMINI_WEB_STALL_DUMP=<dir>: keep this turn's raw stream events and write them there when
      // the turn stalls (local debugging only: the dump holds the conversation).
      const stallDumpDir = process.env.GEMINI_WEB_STALL_DUMP || '';
      const rawEvents = stallDumpDir ? [] : null;
      const dumpRawEvents = (kind) => {
        if (!rawEvents) return;
        try {
          ensurePrivateDir(stallDumpDir);
          const file = path.join(stallDumpDir, `${kind}-${Date.now()}.json`);
          writeFileSync(file, JSON.stringify(rawEvents));
          this.log.warn(`Raw stream of the ${kind} turn written to ${file}.`);
        } catch (err) {
          this.log.warn(`Could not write the stream dump: ${err?.message || err}`);
        }
      };
      const parserFor = (event) => {
        const key = event.sid || event.url || '';
        if (event.kind === 'start' || !parsers.has(key)) parsers.set(key, new WebChannelStreamParser());
        return parsers.get(key);
      };
      let prevText = '';
      let prevThoughts = '';
      let latestCid = conversationId || null;
      let latestRid = null;
      let latestRcid = null;
      let servedModelId = null;
      let servedModelLabel = null;
      let servedModelNumber = null;
      let servedThinkingLevel = null;
      let seenTurnData = false;
      let seenContent = false;
      let firstFrameMs = null;
      let sendClickedAt = null;
      let firstContentAt = null;
      const mediaUrls = new Set();
      const sentAt = Date.now();
      const timingsNow = () => ({
        setupMs: sentAt - turnStartedAt,
        prepareMs,
        selectMs,
        sendMs: sendClickedAt ? sendClickedAt - sentAt : null,
        geminiMs: firstContentAt && sendClickedAt ? Math.max(0, firstContentAt - sendClickedAt) : null,
        totalMs: Date.now() - turnStartedAt,
        promptChars: String(prompt || '').length,
      });
      // Gemini reads the whole request even when it travels as a file: size the window on it.
      const firstFrameWindow = contentWatchdogWindow(firstFrameTimeoutMs, {
        tool,
        promptChars: options.originalPromptChars ?? String(prompt || '').length,
      });
      // Media-tool replies (e.g. Veo's "at full capacity" or "generating your video") do not always
      // arrive in a frame shape the decoder reads, so media turns also watch the page itself.
      const domRepliesBefore = tool
        ? Number(await this._eval(`document.querySelectorAll('model-response, [data-test-id="model-response"]').length`).catch(() => 0)) || 0
        : 0;

      const turnPromise = new Promise((resolve, reject) => {
        let settled = false;
        let finishGraceTimer = null;
        let firstFrameTimer = null;
        let outputIdleTimer = null;
        let armOutputIdle = () => {};
        let domTimer = null;

        const cleanup = () => {
          if (finishGraceTimer) clearTimeout(finishGraceTimer);
          if (firstFrameTimer) clearTimeout(firstFrameTimer);
          if (outputIdleTimer) clearTimeout(outputIdleTimer);
          if (domTimer) clearInterval(domTimer);
          clearTimeout(overallTimer);
          signal?.removeEventListener('abort', onAbort);
          if (this.activeTurn === turnController) {
            this.activeTurn = null;
          }
        };

        const completeSuccess = async (truncated = false) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!prevText && !mediaUrls.size) dumpRawEvents('empty');
          if (tool || mediaUrls.size > 0) {
            try {
              await new Promise((r) => setTimeout(r, 350));
              const domUrls = await this._scrapeDomMediaUrls();
              for (const u of domUrls || []) mediaUrls.add(u);
            } catch {
              // Ignore DOM scrape failure
            }
          }
          resolve({
            text: prevText,
            thoughts: prevThoughts,
            cid: latestCid,
            rid: latestRid,
            rcid: latestRcid,
            servedModelId,
            servedModelLabel,
            servedModelNumber,
            servedThinkingLevel,
            firstFrameMs,
            timings: timingsNow(),
            mediaUrls: [...mediaUrls],
            truncated,
          });
        };

        const fail = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        };

        const onAbort = () => {
          fail(new Error('Generation aborted by client'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        // timeoutMs is a no-progress limit: it restarts on every new piece of text or thought, so a
        // long answer that keeps streaming is not cut at 5 minutes (a 65k-token reply takes longer).
        // maxTurnMs caps the whole turn.
        const maxTurnMs = Math.max(timeoutMs, this.config.maxTurnMs || 1_800_000);
        let overallTimer = null;
        let overallArmedAt = 0;
        const armOverall = () => {
          if (overallTimer) clearTimeout(overallTimer);
          overallArmedAt = Date.now();
          const capLeft = Math.max(1000, sentAt + maxTurnMs - overallArmedAt);
          const wait = Math.min(timeoutMs, capLeft);
          overallTimer = setTimeout(() => {
            const capped = wait === capLeft && capLeft < timeoutMs;
            const err = new Error(
              capped
                ? `Gemini generation timed out after ${maxTurnMs}ms (turn limit, GEMINI_WEB_MAX_TURN_MS)`
                : `Gemini generation timed out after ${timeoutMs}ms${seenContent ? ' without new output' : ''}`,
            );
            err.statusCode = 504;
            err.errorCode = 'gemini_timeout';
            this.log.warn(
              `Turn timed out; stream so far: ${streamStats.events} events, ${streamStats.streams.size} streams, ` +
                `${streamStats.items} frames, ${streamStats.decoded} decoded (last phase ${streamStats.lastPhase || 'none'}).`,
            );
            dumpRawEvents('timeout');
            fail(err);
          }, wait);
        };
        armOverall();
        // Gemini Web stops a long answer at about 30k output tokens without a completion frame:
        // only keep-alives follow. After this much silence mid-answer the turn ends with what
        // arrived and is reported as cut at the length limit (finish_reason "length").
        const outputIdleMs = Number(this.config.outputIdleMs) > 0 ? Number(this.config.outputIdleMs) : 120000;
        armOutputIdle = () => {
          if (tool) return;
          if (outputIdleTimer) clearTimeout(outputIdleTimer);
          outputIdleTimer = setTimeout(() => {
            if (settled || !prevText) return;
            this.log.warn(
              `Gemini sent no new output for ${Math.round(outputIdleMs / 1000)}s after ${prevText.length} characters without finishing; ` +
                'returning the answer as cut at the length limit.',
            );
            void completeSuccess(true);
          }, outputIdleMs);
        };

        if (firstFrameWindow > 0) {
          // A stalled model still sends the conversation-id frame within ~1.5s and then goes silent,
          // so the watchdog waits for real content (text, thoughts, media or a finish marker).
          let extended = false;
          const onFirstFrameTimeout = () => {
            if (seenContent || settled) return;
            // The new UI reports phase STREAMING once the model works on the turn. A long-context
            // turn can think for minutes before the first visible token (Neon on a 1.5M-token
            // prompt), so that turn gets one more window instead of being cancelled as a stall.
            if (!extended && streamStats.lastPhase === 'STREAMING') {
              extended = true;
              armOverall();
              this.log.info(`Gemini is working on the turn but has shown no output after ${Math.round(firstFrameWindow / 1000)}s; waiting ${Math.round(firstFrameWindow / 1000)}s more.`);
              firstFrameTimer = setTimeout(onFirstFrameTimeout, firstFrameWindow);
              return;
            }
            const waited = extended ? firstFrameWindow * 2 : firstFrameWindow;
            // What the page sent us, so a stall can be told apart from frames we failed to read.
            this.log.warn(
              `No reply content after ${Math.round(waited / 1000)}s; stream so far: ${streamStats.events} events, ` +
                `${streamStats.streams.size} streams, ${streamStats.chunkChars} chars, ${streamStats.items} frames, ` +
                `${streamStats.decoded} decoded (last phase ${streamStats.lastPhase || 'none'}).`,
            );
            dumpRawEvents('stall');
            fail(createNoResponseError(model, waited));
          };
          firstFrameTimer = setTimeout(onFirstFrameTimeout, firstFrameWindow);
        }

        const turnController = {
          reject: fail,
          onBindingPayload: (rawPayload) => {
            if (settled) return;
            let event;
            try {
              event = JSON.parse(rawPayload);
            } catch {
              return;
            }
            streamStats.events += 1;
            if (rawEvents && rawEvents.length < 2000) rawEvents.push(event);
            if (event.sid) streamStats.streams.add(event.sid);
            if (event.chunk) streamStats.chunkChars += event.chunk.length;

            if (event.kind === 'http_error') {
              if (event.status === 401 || event.status === 403) {
                fail(new Error(`Gemini rejected request with HTTP ${event.status}. Run gemini-web-login.`));
              }
              return;
            }

            if (event.kind === 'error') {
              fail(new Error(event.message || `WebChannel error (status=${event.status})`));
              return;
            }

            if (event.kind === 'start') {
              parserFor(event);
              return;
            }

            if (event.kind === 'chunk' && event.chunk) {
              const items = parserFor(event).feed(event.chunk);
              streamStats.items += items.length;
              const channel = channelOf(event);
              for (const item of items) {
                // Frames carry a per-channel sequence number; one seen already is a re-delivery.
                const seq = Number(item.seq);
                if (Number.isFinite(seq)) {
                  const last = lastSeqByChannel.get(channel);
                  if (last != null && seq <= last) continue;
                  lastSeqByChannel.set(channel, seq);
                }
                const frame = decodeAnyFrame(item.payload);
                if (!frame) continue;
                streamStats.decoded += 1;
                if (frame.graphql) sawGraphql = true;
                if (frame.phase) streamStats.lastPhase = frame.phase;
                this.engine.replyTransport = frame.graphql ? 'executeGraphqlStream' : 'processSession';
                if (frame.errorMessage && !frame.text) {
                  const err = new Error(`Gemini reported an error: ${frame.errorMessage}`);
                  err.statusCode = 503;
                  err.errorCode = 'gemini_error';
                  fail(err);
                  return;
                }
                if (frame.terminal) {
                  if (seenTurnData && turnChannels.has(channelOf(event))) {
                    void completeSuccess();
                    return;
                  }
                  continue;
                }

                if (frame.cid || frame.text || frame.thoughts || frame.finished || frame.mediaUrls?.length) {
                  seenTurnData = true;
                  turnChannels.add(channelOf(event));
                }
                if (!seenContent && (frame.text || frame.thoughts || frame.finished || frame.mediaUrls?.length)) {
                  seenContent = true;
                  firstContentAt = Date.now();
                  firstFrameMs = firstContentAt - sentAt;
                  this.log.debug(`First Gemini content after ${firstFrameMs}ms`);
                }

                if (frame.cid) latestCid = frame.cid;
                if (frame.rid) latestRid = frame.rid;
                if (frame.rcid) latestRcid = frame.rcid;
                if (frame.servedModelId) servedModelId = frame.servedModelId;
                if (frame.servedModelLabel) servedModelLabel = frame.servedModelLabel;
                if (frame.servedModelNumber != null) servedModelNumber = frame.servedModelNumber;
                if (frame.servedThinkingLevel != null) servedThinkingLevel = frame.servedThinkingLevel;
                for (const u of frame.mediaUrls || []) mediaUrls.add(u);

                let thinkingDelta = '';
                let contentDelta = '';
                if (frame.thoughts != null) {
                  const res = computeTextDelta(prevThoughts, frame.thoughts);
                  thinkingDelta = res.delta;
                  prevThoughts = res.nextText;
                }
                if (frame.text != null) {
                  const res = computeTextDelta(prevText, frame.text);
                  contentDelta = res.delta;
                  prevText = res.nextText;
                }

                if ((thinkingDelta || contentDelta) && Date.now() - overallArmedAt > 2000) armOverall();
                if (contentDelta) armOutputIdle();
                if ((thinkingDelta || contentDelta) && typeof onDelta === 'function') {
                  try {
                    onDelta({
                      thinkingDelta,
                      contentDelta,
                      frame,
                    });
                  } catch {
                    // Never allow consumer callback error to crash stream
                  }
                }

                if (frame.finished && !finishGraceTimer) {
                  // Wait briefly for trailing terminal frame / media metadata before resolving
                  finishGraceTimer = setTimeout(() => {
                    void completeSuccess();
                  }, 500);
                }
              }
            }

            // The old UI's stream ends with the reply. The new UI (GraphQL) closes a long poll after
            // every frame, so only its COMPLETED phase (frame.finished) ends the turn there.
            if (event.kind === 'end' && !event.aborted && !sawGraphql && (prevText || prevThoughts || mediaUrls.size > 0)) {
              if (!finishGraceTimer) {
                finishGraceTimer = setTimeout(() => {
                  void completeSuccess();
                }, 300);
              }
            }
          },
        };

        this.activeTurn = turnController;
        this._insertPromptAndSend(prompt).then((clickedAt) => {
          sendClickedAt = clickedAt || Date.now();
        }, fail);

        if (tool) {
          let stableHits = 0;
          domTimer = setInterval(async () => {
            if (settled) return;
            const st = await this._eval(`(() => {
              const replies = document.querySelectorAll('model-response, [data-test-id="model-response"]');
              const last = replies[replies.length - 1];
              const body = last ? last.querySelector('message-content') || last : null;
              return {
                count: replies.length,
                stop: Boolean(document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Parar" i]')),
                text: body ? (body.innerText || '').trim().slice(0, 2000) : '',
                media: last ? last.querySelectorAll('img, video').length : 0,
              };
            })()`).catch(() => null);
            if (!st || settled) return;
            if (st.count > domRepliesBefore && !st.stop && (st.text || st.media > 0)) {
              stableHits += 1;
              if (stableHits >= 2) {
                if (!prevText && st.text) prevText = st.text;
                if (!seenContent) firstFrameMs = Date.now() - sentAt;
                this.log.debug(`Media turn completed from the page (${st.media} media, ${st.text.length} chars)`);
                void completeSuccess();
              }
            } else {
              stableHits = 0;
            }
          }, 3000);
        }
      });

      let result;
      try {
        result = await turnPromise;
      } catch (err) {
        // Callers (video) can reopen the saved conversation to read a reply the live tab never showed.
        if (latestCid && err && typeof err === 'object' && !err.conversationId) err.conversationId = latestCid;
        await this._recoverAfterFailure(err.code || err.errorCode || 'turn failed', { stop: tool !== 'video' });
        throw err;
      }
      // A reply cut at the length limit may still be running in the page (and busy enough to
      // time out the next turn's DevTools calls): stop it and start the next turn clean.
      if (result?.truncated) await this._recoverAfterFailure('answer cut at the length limit');
      return result;
    }
  }
}
