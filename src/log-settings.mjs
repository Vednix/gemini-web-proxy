#!/usr/bin/env node
/**
 * gemini-web log-settings - Logs menu: view the last 40 lines, change log
 * level (standard / full / errors / off), or delete log files.
 *
 * Exits with 0 when log level changed (installer menus restart the proxy),
 * with 3 ("Back" or no restart required).
 */
import { loadEnvFiles } from './lib/load-env.mjs';
loadEnvFiles();
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOG_LEVELS, loadConfig, logLevelFrom } from './lib/config.mjs';
import { envFilePath, writeEnvValues } from './lib/env.mjs';
import { hasConversationText } from './lib/log.mjs';
import { BACK, createTui, lineReader } from './lib/tui.mjs';

const args = process.argv.slice(2);
const ui = createTui();

function flag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const config = loadConfig();
const logFile = path.resolve(
  flag('log-file') || process.env.GEMINI_WEB_LOG_FILE || path.join(config.configDir, 'proxy.log'),
);
const debugFile = path.join(config.configDir, 'debug.log');

const LEVELS = {
  standard: ['Standard', 'requests, models, tool names and sizes; no message text', 'recommended'],
  full: ['Full', 'also prompts, replies and refusal details in plain text', 'troubleshooting only'],
  errors: ['Errors only', 'problems and warnings only'],
  off: ['Off', 'nothing at all'],
};

function readSafe(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function humanSize(filePath) {
  const bytes = statSync(filePath).size;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function listLogFiles() {
  const candidates = [
    logFile,
    `${logFile}.1`,
    path.join(config.configDir, 'proxy.log'),
    path.join(config.configDir, 'proxy.log.1'),
    debugFile,
    path.join(config.configDir, 'issue-report.md'),
  ];
  return [...new Set(candidates.map((f) => path.resolve(f)))].filter((f) => existsSync(f));
}

function clearLogs() {
  const files = listLogFiles();
  for (const file of files) {
    if (file === path.resolve(logFile)) {
      writeFileSync(file, '', 'utf8');
    } else {
      rmSync(file, { force: true });
    }
  }
  const msg = files.length
    ? `deleted: ${files.map((f) => path.basename(f)).join(', ')}`
    : 'no log files to delete';
  console.log(`  ${ui.green('[ok]')} ${msg}`);
}

function setLevel(level) {
  const savedFile = writeEnvValues(
    {
      GEMINI_WEB_LOG_LEVEL: level === 'standard' ? null : level,
      GEMINI_WEB_LOG: null,
      GEMINI_WEB_LOG_CONTENT: null,
    },
    envFilePath(),
  );
  if (level === 'standard') delete process.env.GEMINI_WEB_LOG_LEVEL;
  else process.env.GEMINI_WEB_LOG_LEVEL = level;
  delete process.env.GEMINI_WEB_LOG;
  delete process.env.GEMINI_WEB_LOG_CONTENT;
  console.log(`  ${ui.green('[ok]')} log level: ${LEVELS[level][0]}`);
  console.log(ui.dim(`  saved in ${savedFile}; applies on proxy restart`));
}

function viewLog(text, currentLevel) {
  ui.section('Proxy log (last 40 lines)');
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-40);
  if (!lines.length) {
    console.log(ui.dim(`   ${currentLevel === 'off' ? 'empty: the log level is Off' : 'empty'}`));
    return;
  }
  for (const line of lines) {
    const m = /^\[(\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})[\d.]*Z)\]\s*(.*)$/.exec(line);
    const body = m ? m[3] : line;
    const isErr = /\[ERROR\]|\b(error|failed|refused)\b/i.test(body);
    const isWarn = /\[WARN\]|\b(warn|warning|retry|retrying)\b|~/i.test(body);
    const rendered = isErr ? ui.red(body) : isWarn ? ui.yellow(body) : body;
    console.log(`   ${m ? `${ui.dim(m[2])} ` : ''}${rendered}`);
  }
}

async function askInteractive() {
  const rl = lineReader();
  try {
    for (;;) {
      const currentLevel = logLevelFrom(process.env);
      const [name, about] = LEVELS[currentLevel];
      const old = readSafe(logFile);

      ui.section('Logs');
      console.log(`   Log level: ${currentLevel === 'full' ? ui.yellow(name) : ui.green(name)} ${ui.dim(`(${about})`)}`);
      console.log(`   Log file:  ${logFile} ${ui.dim(existsSync(logFile) ? `(${humanSize(logFile)})` : '(none yet)')}`);
      if (currentLevel !== 'full' && hasConversationText(old)) {
        console.log(`  ${ui.yellow('[!]')}  older log lines still hold conversation text; pick "Delete log files" to clear them`);
      }
      if (existsSync(debugFile)) {
        console.log(`  ${ui.yellow('[!]')}  ${debugFile} holds debug logs (GEMINI_WEB_DEBUG=1); "Delete log files" removes it too`);
      }
      console.log('');
      ui.option(1, 'View the last 40 lines');
      ui.option(2, 'Change the log level');
      ui.option(3, 'Delete log files', '(proxy.log, rotated .1, debug.log, issue-report.md)');
      ui.option(0, 'Back');

      const choice = (await rl.question(ui.prompt('Choose', '0'))).trim();
      if (choice === '1') {
        viewLog(old, currentLevel);
      } else if (choice === '3') {
        clearLogs();
      } else if (choice === '2') {
        ui.section('Choose a log level');
        LOG_LEVELS.forEach((lvl, i) => {
          const [label, desc, tag] = LEVELS[lvl];
          const tags = [tag, lvl === currentLevel && 'current'].filter(Boolean);
          ui.option(i + 1, `${label.padEnd(13)}${ui.dim(desc)}`, tags.length ? `(${tags.join(', ')})` : '');
        });
        ui.option(0, 'Back');
        const picked = LOG_LEVELS[Number((await rl.question(ui.prompt('Choose', '0'))).trim()) - 1];
        if (!picked || picked === currentLevel) continue;
        setLevel(picked);

        const files = listLogFiles().filter((f) => f !== path.resolve(logFile) || old.trim());
        const leftover =
          picked === 'off' ? files.length > 0 : picked !== 'full' && (hasConversationText(old) || existsSync(debugFile));
        if (leftover) {
          if (picked === 'off') {
            console.log(ui.dim(`  existing log files: ${files.map((f) => path.basename(f)).join(', ')}`));
          }
          const q = picked === 'off' ? 'Delete all log files now?' : 'Also delete current log files?';
          const ans = (await rl.question(ui.prompt(q, 'Y/n'))).trim();
          if (!/^n/i.test(ans)) clearLogs();
        }
        return true;
      } else {
        return false;
      }
    }
  } finally {
    rl.close();
  }
}

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: gemini-web-logs [--status | --level <standard|full|errors|off> | --clear] [--log-file <path>]',
    );
    return;
  }
  const currentLevel = logLevelFrom(process.env);
  if (args.includes('--status')) {
    console.log(currentLevel);
    return;
  }
  const nextLevel = flag('level');
  if (nextLevel !== undefined) {
    if (!LOG_LEVELS.includes(nextLevel)) {
      throw new Error(`unknown log level: ${nextLevel} (${LOG_LEVELS.join(', ')})`);
    }
    setLevel(nextLevel);
    return;
  }
  if (args.includes('--clear')) {
    clearLogs();
    process.exitCode = BACK;
    return;
  }
  if (!(await askInteractive())) {
    process.exitCode = BACK;
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
