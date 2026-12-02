/**
 * Everything an HTTP turn needs, without a browser: the account's cookies (session.json), kept
 * fresh with Google's cookie rotation, the page tokens from GET /app, and the session headers
 * built in Node (buildSessionExtHeaders, byte-identical to the page's). Used when
 * GEMINI_WEB_TRANSPORT=http and GEMINI_WEB_ATTESTATION=off: Chromium is then only needed to sign in.
 */
import crypto from 'node:crypto';
import { readJsonSafe } from './config.mjs';
import { writeSecretJson } from './env.mjs';
import { DEFAULT_USER_AGENT, fetchInitTokens, httpsRequest } from './http.mjs';
import { buildSessionExtHeaders } from './http-transport.mjs';

const TOKENS_TTL_MS = 30 * 60 * 1000;
const ROTATE_EVERY_MS = 10 * 60 * 1000;

/** Applies Set-Cookie headers to a CDP-style cookie list (name, value, domain, path, expires...). */
export function mergeSetCookies(cookies, setCookieHeaders, defaultDomain = '.google.com') {
  const out = cookies.map((c) => ({ ...c }));
  for (const line of [].concat(setCookieHeaders || [])) {
    const [pair, ...attrs] = String(line).split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const attr = Object.fromEntries(
      attrs.map((a) => {
        const i = a.indexOf('=');
        return i < 0 ? [a.trim().toLowerCase(), true] : [a.slice(0, i).trim().toLowerCase(), a.slice(i + 1).trim()];
      }),
    );
    const domain = attr.domain ? (String(attr.domain).startsWith('.') ? attr.domain : `.${attr.domain}`) : defaultDomain;
    const path = attr.path || '/';
    const expires = attr['max-age'] != null ? Date.now() / 1000 + Number(attr['max-age']) : attr.expires ? Date.parse(attr.expires) / 1000 : -1;
    const idx = out.findIndex((c) => c.name === name && (c.domain || '') === domain && (c.path || '/') === path);
    const cookie = { name, value, domain, path, secure: Boolean(attr.secure), httpOnly: Boolean(attr.httponly), expires };
    if (idx >= 0) out[idx] = { ...out[idx], ...cookie };
    else out.push(cookie);
  }
  return out;
}

/**
 * Google's cookie rotation (what the signed-in page does every few minutes through
 * accounts.google.com/RotateCookies): renews __Secure-1PSIDTS / __Secure-3PSIDTS so the session
 * stays valid without a browser. Returns the updated cookie list (unchanged when Google sent none).
 */
export async function rotateCookies(session, { timeoutMs = 15000 } = {}) {
  const res = await httpsRequest('https://accounts.google.com/RotateCookies', {
    method: 'POST',
    cookies: session.cookies || [],
    timeoutMs,
    maxRedirects: 0,
    headers: {
      'User-Agent': session.userAgent || DEFAULT_USER_AGENT,
      'Content-Type': 'application/json',
      Origin: 'https://accounts.google.com',
    },
    body: '[000,"-0000000000000000000"]',
  });
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw Object.assign(new Error('Google refused to renew the session cookies; sign in again (menu 3).'), { code: 'session_signed_out', statusCode: 401 });
  }
  const set = res.headers['set-cookie'] || [];
  return { status: res.statusCode, cookies: set.length ? mergeSetCookies(session.cookies || [], set) : session.cookies || [], renewed: set.length };
}

/** Per-account HTTP context without a browser. */
export class HttpSession {
  constructor({ sessionFile, log = null, timeZone = process.env.GEMINI_WEB_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone }) {
    this.sessionFile = sessionFile;
    this.log = log;
    this.timeZone = timeZone;
    this.tokens = null;
    this.tokensAt = 0;
    this.rotating = null;
  }

  _readSession() {
    const session = readJsonSafe(this.sessionFile);
    if (!session?.cookies?.length) {
      throw Object.assign(new Error('No saved Gemini session; sign in first (menu 3).'), { code: 'session_signed_out', statusCode: 401 });
    }
    if (!session.httpDeviceId) {
      // The page sends a stable per-install UUID in the session headers; keep one per account.
      session.httpDeviceId = crypto.randomUUID().toUpperCase();
      writeSecretJson(this.sessionFile, session);
    }
    return session;
  }

  /** Renews the cookies when the last rotation is older than ROTATE_EVERY_MS (single flight). */
  async freshSession() {
    const session = this._readSession();
    const last = Date.parse(session.cookiesRotatedAt || session.updatedAt || 0) || 0;
    if (Date.now() - last < ROTATE_EVERY_MS) return session;
    if (!this.rotating) {
      this.rotating = (async () => {
        const r = await rotateCookies(session);
        // cookiesSource "http": the browser profile is now behind; it loads these before its next start.
        const next = { ...session, cookies: r.cookies, cookiesRotatedAt: new Date().toISOString(), cookiesSource: 'http' };
        writeSecretJson(this.sessionFile, next);
        this.log?.debug?.(`Session cookies renewed over HTTP (${r.renewed} set, HTTP ${r.status}).`);
        return next;
      })().finally(() => {
        this.rotating = null;
      });
    }
    return this.rotating;
  }

  async _pageTokens(session) {
    if (this.tokens && Date.now() - this.tokensAt < TOKENS_TTL_MS) return this.tokens;
    const t = await fetchInitTokens(session, 'en');
    this.tokens = t;
    this.tokensAt = Date.now();
    return t;
  }

  /** Context for runHttpTurn, with no browser involved (no attestation). */
  async context(model, { temporaryChat = true } = {}) {
    const session = await this.freshSession();
    let tokens;
    try {
      tokens = await this._pageTokens(session);
    } catch (err) {
      this.tokens = null;
      throw Object.assign(err, { statusCode: err.statusCode || 401, code: err.code || 'session_signed_out' });
    }
    return {
      cookies: session.cookies,
      userAgent: session.userAgent || DEFAULT_USER_AGENT,
      serverToken: tokens.serverToken,
      apiKey: tokens.apiKey,
      authUser: tokens.authUser || '0',
      locale: tokens.hl || 'en',
      mendel: tokens.mendel || '',
      extHeaders: buildSessionExtHeaders({ model, locale: tokens.hl || 'en', temporaryChat, build: tokens.bl, timeZone: this.timeZone, deviceId: session.httpDeviceId }),
      attestation: null,
    };
  }

  /** Forget cached page tokens (after a rejected request). */
  invalidate() {
    this.tokens = null;
  }
}
