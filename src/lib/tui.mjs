import { createInterface } from 'node:readline';

export const BACK = 3;

export function createTui(stream = process.stdout) {
  const tty = Boolean(stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
  const paint = (code, text) => (tty ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    tty,
    paint,
    dim: (text) => paint(90, text),
    blue: (text) => paint(94, text),
    violet: (text) => paint(95, text),
    green: (text) => paint(32, text),
    yellow: (text) => paint(33, text),
    red: (text) => paint(31, text),
    mark: (on) => (on ? paint(32, '[x]') : paint(90, '[ ]')),
    section: (title) => console.log(`\n   ${paint(94, title)}`),
    option: (key, text, hint = '') =>
      console.log(`    ${paint(95, `${key})`)} ${text}${hint ? `  ${paint(90, hint)}` : ''}`),
    prompt: (question, hint = '') =>
      `  ${paint(1, `> ${question}`)}${hint ? ` ${paint(90, `[${hint}]`)}` : ''}: `,
  };
}

export function lineReader() {
  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines = [];
  const waiting = [];
  let ended = false;

  rl.on('line', (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
  rl.on('close', () => {
    ended = true;
    while (waiting.length) waiting.shift()('');
  });

  return {
    question(promptText) {
      process.stdout.write(promptText);
      if (lines.length) return Promise.resolve(lines.shift());
      if (ended) return Promise.resolve('');
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => rl.close(),
  };
}
