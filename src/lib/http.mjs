import https from 'node:https';
import { URL } from 'node:url';

export const MAX_HEADER_SIZE = 131072; // 128 KB (gemini.google.com/app exceeds Node's 16 KB default)

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export const ALLOWED_GOOGLE_HOSTS = [
  'gemini.google.com',
  'accounts.google.com',
  'geminiweb-pa.clients6.google.com',
  'content-push.googleapis.com',
  '.googleusercontent.com',
  '.ggpht.com',
  '.google.com',
];

export function isHostAllowed(hostname, allowlist = ALLOWED_GOOGLE_HOSTS) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return allowlist.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.startsWith('.')) {
      return host === p.slice(1) || host.endsWith(p);
    }
    return host === p;
  });
}

export function assertDestination(urlStr, allowlist = ALLOWED_GOOGLE_HOSTS) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS destination: ${parsed.protocol}//${parsed.host}`);
  }
  if (!isHostAllowed(parsed.hostname, allowlist)) {
    throw new Error(`Blocked unapproved host: ${parsed.hostname}`);
  }
  return parsed;
}

export function cookieMatchesUrl(cookie, urlObj) {
  if (!cookie?.name || !cookie?.domain) return false;
  if (cookie.secure && urlObj.protocol !== 'https:') return false;

  const host = urlObj.hostname.toLowerCase();
  const domain = String(cookie.domain).toLowerCase();
  const cleanDomain = domain.startsWith('.') ? domain.slice(1) : domain;
  const isHostOnly = !domain.startsWith('.');

  const domainMatch = isHostOnly
    ? host === cleanDomain
    : host === cleanDomain || host.endsWith(`.${cleanDomain}`);
  if (!domainMatch) return false;

  const cookiePath = cookie.path || '/';
  return urlObj.pathname.startsWith(cookiePath);
}

export function buildCookieHeader(cookies = [], urlStr) {
  const urlObj = typeof urlStr === 'string' ? new URL(urlStr) : urlStr;
  const byName = new Map();
  // Prefer more specific (longer domain/path) cookies when duplicate names exist
  const matching = cookies
    .filter((c) => cookieMatchesUrl(c, urlObj))
    .sort((a, b) => (a.domain?.length || 0) - (b.domain?.length || 0));

  for (const c of matching) {
    byName.set(c.name, c.value);
  }
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function httpsRequest(urlStr, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    cookies = [],
    timeoutMs = 30000,
    maxRedirects = 5,
    allowlist = ALLOWED_GOOGLE_HOSTS,
    responseType = 'text',
    family = undefined,
  } = options;

  const parsed = assertDestination(urlStr, allowlist);
  const reqHeaders = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: '*/*',
    ...headers,
  };

  if (cookies.length > 0 && !reqHeaders.Cookie && !reqHeaders.cookie) {
    const cookieHeader = buildCookieHeader(cookies, parsed);
    if (cookieHeader) reqHeaders.Cookie = cookieHeader;
  }

  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  if (payload && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    const req = https.request(
      parsed,
      {
        method,
        headers: reqHeaders,
        maxHeaderSize: MAX_HEADER_SIZE,
        ...(family ? { family } : {}),
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (location && [301, 302, 303, 307, 308].includes(status) && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(location, parsed).toString();
          const nextMethod = status === 303 || ((status === 301 || status === 302) && method === 'POST') ? 'GET' : method;
          const nextBody = nextMethod === 'GET' ? null : payload;
          const nextHeaders = { ...headers };
          if (nextMethod === 'GET') {
            delete nextHeaders['Content-Length'];
            delete nextHeaders['Content-Type'];
          }
          resolve(
            httpsRequest(nextUrl, {
              method: nextMethod,
              headers: nextHeaders,
              body: nextBody,
              cookies,
              timeoutMs,
              maxRedirects: maxRedirects - 1,
              allowlist,
              responseType,
              family,
            }),
          );
          return;
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            statusCode: status,
            headers: res.headers,
            finalUrl: parsed.toString(),
            buffer: buf,
            body: responseType === 'buffer' ? buf : buf.toString('utf8'),
          });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTPS request timed out after ${timeoutMs}ms: ${parsed.origin}${parsed.pathname}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function extractWizTokens(html) {
  const src = String(html || '');
  const pick = (key) => {
    const re = new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`);
    return src.match(re)?.[1] || '';
  };

  const at = pick('SNlM0e');
  const bl = pick('cfb2h');
  const sid = pick('FdrFJe');
  const hl = pick('TuX5cc') || 'en';
  const pushId = pick('qKIAYe');
  const apiKey = pick('d2zJAe');
  const serverToken = pick('PI9WOb');
  const mendel = pick('GruApd');
  const authUser = pick('QrtxK') || '0';
  const rawEmail = pick('oPEP7c').replace(/\\u0040/gi, '@');
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';

  return { at, bl, sid, hl, pushId, apiKey, serverToken, mendel, authUser, email };
}

export function parseGoogleListAccounts(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(String(bodyText || ''));
  } catch {
    return { email: null, name: null };
  }
  const rows = Array.isArray(parsed?.[1]) ? parsed[1] : [];
  const valid = rows.filter(
    (entry) => Array.isArray(entry) && typeof entry[3] === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry[3]),
  );
  if (valid.length === 0) return { email: null, name: null };
  const active = valid.find((entry) => entry[9] === 1 || entry[1] === 1) || valid[0];
  return {
    email: active[3],
    name: typeof active[2] === 'string' && active[2] ? active[2] : null,
  };
}

export async function fetchGoogleAccountIdentity(session, timeoutMs = 8000) {
  if (!session?.cookies?.length) return { email: null, name: null };
  try {
    const res = await httpsRequest(
      'https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&origin=https://gemini.google.com',
      {
        method: 'POST',
        cookies: session.cookies,
        timeoutMs,
        headers: {
          'User-Agent': session?.userAgent || DEFAULT_USER_AGENT,
          Origin: 'https://gemini.google.com',
          Referer: 'https://gemini.google.com/',
        },
        body: ' ',
      },
    );
    if (res.statusCode >= 400) return { email: null, name: null };
    return parseGoogleListAccounts(res.body);
  } catch {
    return { email: null, name: null };
  }
}

export async function fetchInitTokens(session, hl = 'en', timeoutMs = 30000) {
  const cookies = session?.cookies || [];
  const res = await httpsRequest(`https://gemini.google.com/app?hl=${encodeURIComponent(hl)}`, {
    method: 'GET',
    cookies,
    timeoutMs,
    headers: {
      'User-Agent': session?.userAgent || DEFAULT_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': `${hl},en-US;q=0.9,en;q=0.8`,
    },
  });

  if (res.finalUrl.includes('accounts.google.com')) {
    throw new Error('Gemini session expired (redirected to Google Sign-In). Run `gemini-web-login` to re-authenticate.');
  }
  if (res.statusCode >= 400) {
    throw new Error(`GET /app failed with HTTP ${res.statusCode}`);
  }

  const tokens = extractWizTokens(res.body);
  if (!tokens.at || !tokens.bl) {
    throw new Error('Missing SNlM0e/cfb2h bootstrap tokens on gemini.google.com/app (session may be logged out).');
  }
  return tokens;
}

export function parseBatchExecuteResponse(text) {
  const lines = String(text || '').split(/\r?\n/);
  const results = {};
  const errors = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (!Array.isArray(item)) continue;
      if (item[0] === 'wrb.fr' && typeof item[1] === 'string') {
        const rpcId = item[1];
        const rawPayload = item[2];
        if (typeof rawPayload === 'string') {
          try {
            results[rpcId] = JSON.parse(rawPayload);
          } catch {
            results[rpcId] = rawPayload;
          }
        } else {
          results[rpcId] = rawPayload;
        }
      } else if (item[0] === 'er' && typeof item[1] === 'string') {
        errors.push({ rpcId: item[1], code: item[5] ?? null });
      }
    }
  }

  return { results, errors };
}

export async function batchExecute(session, tokens, calls, hl = 'en', timeoutMs = 30000) {
  const rpcIds = calls.map((c) => c.rpcId).join(',');
  const envelope = calls.map((c, idx) => [
    c.rpcId,
    typeof c.payload === 'string' ? c.payload : JSON.stringify(c.payload ?? []),
    null,
    calls.length === 1 ? 'generic' : String(idx + 1),
  ]);

  const query = new URLSearchParams({
    rpcids: rpcIds,
    'source-path': '/app',
    bl: tokens.bl,
    hl,
    rt: 'c',
  });
  if (tokens.sid) query.set('f.sid', tokens.sid);

  const form = new URLSearchParams({
    'f.req': JSON.stringify([envelope]),
    at: tokens.at,
  });

  const url = `https://gemini.google.com/_/BardChatUi/data/batchexecute?${query.toString()}`;
  const res = await httpsRequest(url, {
    method: 'POST',
    cookies: session?.cookies || [],
    timeoutMs,
    headers: {
      'User-Agent': session?.userAgent || DEFAULT_USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Origin: 'https://gemini.google.com',
      Referer: 'https://gemini.google.com/app',
      'X-Same-Domain': '1',
    },
    body: form.toString(),
  });

  if (res.statusCode >= 400) {
    throw new Error(`batchexecute(${rpcIds}) failed with HTTP ${res.statusCode}`);
  }

  return parseBatchExecuteResponse(res.body);
}

export async function fetchAccountStatus(session, hl = 'en', timeoutMs = 30000) {
  const tokens = await fetchInitTokens(session, hl, timeoutMs);
  const [{ results, errors }, identity] = await Promise.all([
    batchExecute(
      session,
      tokens,
      [
        { rpcId: 'otAQ7b', payload: '[]' },
        { rpcId: 'jSf9Qc', payload: '[]' },
      ],
      hl,
      timeoutMs,
    ),
    tokens.email
      ? Promise.resolve({ email: tokens.email, name: null })
      : fetchGoogleAccountIdentity(session, Math.min(timeoutMs, 8000)),
  ]);
  return {
    tokens,
    email: identity.email || tokens.email || session?.email || null,
    accountName: identity.name || session?.accountName || null,
    otAQ7b: results.otAQ7b ?? null,
    jSf9Qc: results.jSf9Qc ?? null,
    errors,
  };
}

export async function uploadFileToContentPush(session, buffer, filename, mimeType, pushId = '', timeoutMs = 60000) {
  const safeName = String(filename || 'attachment.bin').replace(/[\r\n"]/g, '_');
  const contentType = mimeType || 'application/octet-stream';
  const commonHeaders = {
    'User-Agent': session?.userAgent || DEFAULT_USER_AGENT,
    Origin: 'https://gemini.google.com',
    Referer: 'https://gemini.google.com/',
    'X-Tenant-Id': 'bard-storage',
  };
  if (pushId) commonHeaders['Push-ID'] = pushId;

  const startRes = await httpsRequest('https://content-push.googleapis.com/upload', {
    method: 'POST',
    cookies: session?.cookies || [],
    timeoutMs,
    headers: {
      ...commonHeaders,
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Header-Content-Length': String(buffer.length),
      'X-Goog-Upload-Header-Content-Type': contentType,
      'X-Goog-Upload-File-Name': safeName,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: `File name: ${safeName}`,
  });

  const uploadUrl = startRes.headers['x-goog-upload-url'];
  if (!uploadUrl) {
    throw new Error(`content-push upload start failed (HTTP ${startRes.statusCode})`);
  }

  const finishRes = await httpsRequest(uploadUrl, {
    method: 'PUT',
    cookies: session?.cookies || [],
    timeoutMs,
    headers: {
      ...commonHeaders,
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
      'Content-Type': contentType,
    },
    body: buffer,
  });

  if (finishRes.statusCode >= 400) {
    throw new Error(`content-push upload finalize failed with HTTP ${finishRes.statusCode}`);
  }

  const uri = String(finishRes.body || '').trim();
  if (!uri) {
    throw new Error('content-push upload finalize returned empty resource handle');
  }
  return { uri, mimeType: contentType, filename: safeName };
}
