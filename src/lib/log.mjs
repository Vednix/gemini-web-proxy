import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const COOKIE_TOKEN_RE = /(__Secure-[A-Za-z0-9_-]+=|SAPISIDHASH\s+|gw-[A-Za-z0-9_-]{8,})[^\s;"'&]*/gi;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function redactText(text) {
  return String(text)
    .replace(COOKIE_TOKEN_RE, (m) => (m.startsWith('gw-') ? 'gw-[REDACTED]' : `${m.split(/[=\s]/)[0]}=[REDACTED]`))
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
}

function appendLogLine(formattedLine) {
  const logFile = process.env.GEMINI_WEB_LOG_FILE;
  if (!logFile) return;
  try {
    mkdirSync(path.dirname(logFile), { recursive: true });
    try {
      const st = statSync(logFile);
      if (st.size >= MAX_LOG_BYTES) {
        renameSync(logFile, `${logFile}.1`);
      }
    } catch {
      // File may not exist yet
    }
    appendFileSync(logFile, formattedLine, 'utf8');
  } catch {
    // Logging must never crash the proxy
  }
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
    const formatted = `[${new Date().toISOString()}] [${prefix}] [${level}] ${line}\n`;
    process.stderr.write(formatted);
    appendLogLine(formatted);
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
