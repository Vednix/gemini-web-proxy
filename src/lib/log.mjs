import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const COOKIE_TOKEN_RE = /(__Secure-[A-Za-z0-9_-]+=|SAPISIDHASH\s+|gw-[A-Za-z0-9_-]{8,})[^\s;"'&]*/gi;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

let activeLogLevel = 'standard';

export function setLogLevel(level) {
  activeLogLevel = ['standard', 'full', 'errors', 'off'].includes(level) ? level : 'standard';
}

export function getLogLevel() {
  return activeLogLevel;
}

export function redactText(text) {
  return String(text)
    .replace(COOKIE_TOKEN_RE, (m) => (m.startsWith('gw-') ? 'gw-[REDACTED]' : `${m.split(/[=\s]/)[0]}=[REDACTED]`))
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
}

export function excerpt(value, maxLen = 120, showContent = activeLogLevel === 'full') {
  const text = String(value ?? '');
  if (!showContent) return `[${text.length} characters]`;
  return JSON.stringify(redactText(text.slice(0, maxLen)));
}

export function hasConversationText(logText) {
  return /Reason:\s+(?!\[conversation text hidden\])\S|• prompt "|• text: "|<- tools: [^\n]*\((?!\d+ characters\))/.test(
    String(logText ?? ''),
  );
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

export function debugRaw(configDir, label, text) {
  if (process.env.GEMINI_WEB_DEBUG !== '1' || activeLogLevel === 'off') return;
  try {
    mkdirSync(configDir, { recursive: true });
    appendFileSync(
      path.join(configDir, 'debug.log'),
      `\n===== ${new Date().toISOString()} ${label}\n${redactText(text)}\n`,
      'utf8',
    );
  } catch {
    // Logging must never break a request
  }
}

export function createLogger(prefix = 'gemini-web', debugEnabled = process.env.GEMINI_WEB_DEBUG === '1') {
  function emit(level, ...args) {
    if (activeLogLevel === 'off') return;
    if (level === 'INFO' && activeLogLevel === 'errors') return;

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
      if (debugEnabled && activeLogLevel !== 'off') emit('DEBUG', ...args);
    },
  };
}

export const log = createLogger();
