const SETTINGS_SHOWN = [
  'GEMINI_WEB_PORT',
  'GEMINI_WEB_MODELS',
  'GEMINI_WEB_IMAGE_MODELS',
  'GEMINI_WEB_VIDEO_MODELS',
  'GEMINI_WEB_ACCOUNT',
  'GEMINI_WEB_ACCOUNTS',
  'GEMINI_WEB_ACCOUNT_STRATEGY',
  'GEMINI_WEB_MAX_ACTIVE_BROWSERS',
  'GEMINI_WEB_BROWSER_IDLE_MS',
  'GEMINI_WEB_TEMP_CHAT',
  'GEMINI_WEB_HEADLESS',
  'GEMINI_WEB_LOG_LEVEL',
  'GEMINI_WEB_LOG',
  'GEMINI_WEB_LOG_CONTENT',
  'GEMINI_WEB_IMAGE_KEEP_REFUSED',
  'GEMINI_WEB_MCP',
  'GEMINI_WEB_PROVIDER_ID',
  'GEMINI_WEB_DEBUG',
];

const SETTINGS_SET = [
  'GEMINI_WEB_API_KEY',
  'GEMINI_WEB_API_KEY_FILE',
  'GEMINI_WEB_SYSTEM_PROMPT',
  'GEMINI_WEB_CONFIG_DIR',
  'GEMINI_WEB_CHROME_PATH',
  'GEMINI_WEB_SESSION_FILE',
];

export function hideConversationText(line) {
  return String(line ?? '')
    .replace(/(<- tools: )(?!(?:[\w.-]+\(\d+ characters\)(?: \| |$))+$).*$/, '$1[conversation text hidden]')
    .replace(/(• text: )".*$/, '$1[conversation text hidden]')
    .replace(/(• prompt )".*$/, '$1[conversation text hidden]')
    .replace(/(Reason:\s+).*$/, '$1[conversation text hidden]');
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hostKind(host) {
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1' || /^127\./.test(host)) {
    return 'this computer only (loopback)';
  }
  if (host === '0.0.0.0' || host === '::') {
    return 'all network interfaces';
  }
  return 'one network address';
}

export function redact(text, { home = '', user = '' } = {}) {
  let out = String(text ?? '');
  out = out.replace(/(__Secure-[A-Za-z0-9_-]+|SAPISID|APISID|HSID|SSID|SID|NID|SNlM0e)=([^;\s"']+)/gi, '$1=<secret>');
  out = out.replace(/(SAPISIDHASH\s+)[^\s;"']+/gi, '$1<secret>');
  out = out.replace(/\b(Bearer\s+)[^\s"']+/gi, '$1<key>');
  out = out.replace(/\bgw-[A-Za-z0-9_-]{8,}/g, '<key>');
  out = out.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '<token>');
  out = out.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>');
  out = out.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (ip, a) =>
    ip === '127.0.0.1' || ip === '0.0.0.0' || a === '127' ? ip : '<ip>',
  );
  out = out.replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, '<ip>');
  if (home && home.length > 1) {
    out = out.replace(new RegExp(escapeRegex(home), 'gi'), '~');
  }
  out = out.replace(/\b([A-Za-z]:[\\/]+Users[\\/]+)(?!<user>)[^\\/\s'"`)]+/gi, '$1<user>');
  out = out.replace(/(^|[\s'"`(=])(\/home\/|\/Users\/)(?!<user>)[^/\s'"`)]+/g, '$1$2<user>');
  if (user && user.length > 1) {
    out = out.replace(new RegExp(`(?<![\\w-])${escapeRegex(user)}(?![\\w-])`, 'gi'), '<user>');
  }
  return out;
}

export function buildReport(facts, privateInfo = {}) {
  const env = facts.env ?? {};
  const settings = [
    `address: ${hostKind(facts.host)}`,
    ...SETTINGS_SHOWN.filter((k) => env[k] !== undefined && env[k] !== '').map((k) => `${k}=${env[k]}`),
    ...SETTINGS_SET.filter((k) => Boolean(env[k])).map((k) => `${k}: set`),
    ...Object.keys(env)
      .filter((k) => k.startsWith('GEMINI_WEB_SYSTEM_PROMPT_') && env[k])
      .map((k) => `${k}: set`),
  ];

  const lines = [
    '### Gemini Web Proxy Diagnosis Report',
    '',
    `- Version: ${facts.version || '?'}${facts.commit ? ` (${facts.commit.slice(0, 7)}${facts.branch ? `, branch ${facts.branch}` : ''})` : ''}`,
    `- Platform: ${facts.os}, Node ${facts.node}`,
    `- Browser: ${facts.chrome || 'not found'}`,
    '',
    '**Settings**',
    '',
    ...settings.map((line) => `- ${line}`),
    '',
    '**Checks**',
    '',
    ...(facts.checks ?? []).map((c) => `- ${c.ok ? '[ok]' : '[x]'} ${c.label}${c.detail ? ` - ${c.detail}` : ''}`),
    ...(facts.notes ?? []).map((n) => `- [i] ${n}`),
    '',
    `**End of the log** (${(facts.log ?? []).length} lines)`,
    '',
    '```',
    ...(facts.log?.length ? facts.log.map(hideConversationText) : ['(no log)']),
    '```',
    '',
    'Private data (email, IP addresses, API keys, cookies, home path, username) has been redacted.',
  ];

  return redact(lines.join('\n'), privateInfo);
}
