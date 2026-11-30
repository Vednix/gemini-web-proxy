import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDestination,
  buildCookieHeader,
  extractWizTokens,
  parseBatchExecuteResponse,
  parseGoogleListAccounts,
} from '../src/lib/http.mjs';

test('buildCookieHeader scopes domain and host-only cookies properly', () => {
  const cookies = [
    { name: '__Secure-1PSID', value: 'psid-val', domain: '.google.com', path: '/', secure: true },
    { name: 'OSID', value: 'osid-val', domain: 'gemini.google.com', path: '/', secure: true },
    { name: 'OTHER', value: 'skip-me', domain: 'example.com', path: '/', secure: true },
  ];

  const geminiCookies = buildCookieHeader(cookies, 'https://gemini.google.com/app');
  assert.match(geminiCookies, /__Secure-1PSID=psid-val/);
  assert.match(geminiCookies, /OSID=osid-val/);
  assert.doesNotMatch(geminiCookies, /OTHER=/);

  const client6Cookies = buildCookieHeader(cookies, 'https://geminiweb-pa.clients6.google.com/v1/processSession');
  assert.match(client6Cookies, /__Secure-1PSID=psid-val/);
  assert.doesNotMatch(client6Cookies, /OSID=/);
});

test('assertDestination enforces HTTPS and Google host allowlist', () => {
  assert.doesNotThrow(() => assertDestination('https://gemini.google.com/app'));
  assert.doesNotThrow(() => assertDestination('https://lh3.googleusercontent.com/img123'));
  assert.throws(() => assertDestination('http://gemini.google.com/app'), /non-HTTPS/);
  assert.throws(() => assertDestination('https://169.254.169.254/latest/meta-data'), /unapproved/);
});

test('extractWizTokens and parseBatchExecuteResponse decode Google framing', () => {
  const html = `<script>window.WIZ_global_data = {"SNlM0e":"xsrf_123","cfb2h":"boq_build_1","FdrFJe":"999","TuX5cc":"en","qKIAYe":"push_1"};</script>`;
  const tokens = extractWizTokens(html);
  assert.equal(tokens.at, 'xsrf_123');
  assert.equal(tokens.bl, 'boq_build_1');
  assert.equal(tokens.sid, '999');
  assert.equal(tokens.pushId, 'push_1');

  const batchBody = `)]}'\n\n42\n[["wrb.fr","otAQ7b","[1,2,3]",null,null,null,"generic"]]\n`;
  const parsed = parseBatchExecuteResponse(batchBody);
  assert.deepEqual(parsed.results.otAQ7b, [1, 2, 3]);
});

test('extractWizTokens oPEP7c and parseGoogleListAccounts extract Google account email cleanly', () => {
  const tokens = extractWizTokens(
    `<script>window.WIZ_global_data = {"SNlM0e":"x","cfb2h":"b","oPEP7c":"alice\\u0040example.com"};</script>`,
  );
  assert.equal(tokens.email, 'alice@example.com');

  const listBody = JSON.stringify([
    'gaia.l.a.r',
    [
      ['gaia.l.a', 0, 'Secondary', 'secondary@example.org', '', 0, null, null, null, 0],
      ['gaia.l.a', 1, 'Alice User', 'alice@example.com', 'https://example.com/p.jpg', 0, null, null, null, 1],
    ],
  ]);
  assert.deepEqual(parseGoogleListAccounts(listBody), {
    email: 'alice@example.com',
    name: 'Alice User',
  });
  assert.deepEqual(parseGoogleListAccounts('not json'), { email: null, name: null });
});
