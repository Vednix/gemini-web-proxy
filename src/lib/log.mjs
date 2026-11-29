const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const COOKIE_TOKEN_RE = /(__Secure-[A-Za-z0-9_-]+=|SAPISIDHASH\s+)[^\s;"'&]+/gi;

export function redactText(text) {
  return String(text)
    .replace(COOKIE_TOKEN_RE, '$1[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
}

export function createLogger(prefix = 'gemini-web', debugEnabled = process.env.GEMINI_WEB_DEBUG === '1') {
  function emit(level, ...args) {
    const line = args
      .map((item) => {
        if (item instanceof Error) return redactText(item.stack || item.message);
        if (typeof item === 'string') return redactText(item);
        try {
          return redactText(JSON.stringify(item));
        } catch {
          return redactText(String(item));
        }
      })
      .join(' ');
    process.stderr.write(`[${new Date().toISOString()}] [${prefix}] [${level}] ${line}\n`);
  }

  return {
    info: (...args) => emit('INFO', ...args),
    warn: (...args) => emit('WARN', ...args),
    error: (...args) => emit('ERROR', ...args),
    debug: (...args) => {
      if (debugEnabled) emit('DEBUG', ...args);
    },
  };
}

export const log = createLogger();
