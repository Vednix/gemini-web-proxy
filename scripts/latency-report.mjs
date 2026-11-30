#!/usr/bin/env node
// Per-account latency history: when did an account start answering slowly or stalling?
//
//   node scripts/latency-report.mjs [--account <id>] [--bucket-min 60] [--json]
//
// Reads the `latencyLog` the proxy keeps in each account's usage.json (one entry per chat turn:
// Send-to-first-content `geminiMs`, or `stalled` when the content watchdog fired) and prints it
// in time buckets next to the profile's age, so a profile that degrades over time shows the
// point where it turned. Values are only collected by proxy versions that write `latencyLog`.
import { statSync } from 'node:fs';
import { listConfiguredAccountIds, loadConfig, readJsonSafe, resolveAccountPaths } from '../src/lib/config.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const onlyAccount = flag('--account');
const bucketMin = Math.max(1, Number(flag('--bucket-min', '60')) || 60);
const asJson = argv.includes('--json');

const config = loadConfig(process.env, {});
const ids = onlyAccount ? [onlyAccount] : listConfiguredAccountIds(config.configDir);

function mtime(p) {
  try {
    const st = statSync(p);
    return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  } catch {
    return null;
  }
}

function pct(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
}

const fmtS = (ms) => (ms == null ? '   -  ' : `${(ms / 1000).toFixed(1).padStart(5)}s`);
const fmtAge = (ms) => {
  if (ms == null) return '?';
  const h = ms / 3_600_000;
  return h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;
};

const report = [];
for (const id of ids) {
  const paths = resolveAccountPaths(config.configDir, id);
  const usage = readJsonSafe(paths.usageFile, null);
  const log = Array.isArray(usage?.latencyLog) ? usage.latencyLog : [];
  const profileBorn = mtime(paths.profileDir);
  const buckets = new Map();
  for (const e of log) {
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) continue;
    const key = Math.floor(t / (bucketMin * 60_000)) * bucketMin * 60_000;
    if (!buckets.has(key)) buckets.set(key, { start: key, answered: [], stalls: 0 });
    const b = buckets.get(key);
    if (e.stalled) b.stalls += 1;
    else if (e.geminiMs != null) b.answered.push(e.geminiMs);
  }
  const rows = [...buckets.values()]
    .sort((a, b) => a.start - b.start)
    .map((b) => {
      const s = b.answered.sort((x, y) => x - y);
      return {
        start: new Date(b.start).toISOString(),
        profileAgeMs: profileBorn ? b.start - profileBorn : null,
        turns: s.length + b.stalls,
        stalls: b.stalls,
        medianGeminiMs: pct(s, 0.5),
        p90GeminiMs: pct(s, 0.9),
      };
    });
  report.push({ accountId: id, profileCreatedAt: profileBorn ? new Date(profileBorn).toISOString() : null, entries: log.length, rows });
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const acct of report) {
    console.log(`\n${acct.accountId}  (profile created ${acct.profileCreatedAt || 'unknown'}, ${acct.entries} turns logged)`);
    if (!acct.rows.length) {
      console.log('  no latency history yet (needs a proxy version that writes latencyLog)');
      continue;
    }
    console.log('  bucket start (UTC)        profile age  turns  stalls  median  p90');
    for (const r of acct.rows) {
      console.log(
        `  ${r.start.slice(0, 16).replace('T', ' ')}          ${fmtAge(r.profileAgeMs).padStart(7)}  ${String(r.turns).padStart(5)}  ${String(r.stalls).padStart(6)}  ${fmtS(r.medianGeminiMs)} ${fmtS(r.p90GeminiMs)}`,
      );
    }
  }
}
