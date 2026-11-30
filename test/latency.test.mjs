import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatTimings } from '../src/lib/server.mjs';
import { UsageTracker } from '../src/lib/usage-tracker.mjs';

test('usage tracker keeps a persisted latency history with stalls', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-latency-'));
  try {
    const file = path.join(dir, 'usage.json');
    const t = new UsageTracker(file, 'default');
    for (const geminiMs of [3000, 5000, 4000, 9000]) {
      t.recordRequest({ model: 'gemini-4-hydrogen', timings: { setupMs: 800, sendMs: 300, geminiMs, totalMs: geminiMs + 1100 } });
    }
    t.recordRequest({ model: 'gemini-4-hydrogen' }); // no timings: not a latency sample
    t.recordStall('gemini-4-neon', 90000);

    const s = t.latencySummary();
    assert.equal(s.samples, 5);
    assert.equal(s.stalls, 1);
    assert.equal(s.medianGeminiMs, 5000);
    assert.equal(s.p90GeminiMs, 9000);
    assert.equal(t.state.recentRequests[1].timings.geminiMs, 9000);

    const reloaded = new UsageTracker(file, 'default');
    assert.equal(reloaded.state.latencyLog.length, 5, 'history survives a restart');
    assert.equal(reloaded.state.latencyLog.at(-1).stalled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage.json files written before latencyLog existed still load', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gwp-latency-old-'));
  try {
    const file = path.join(dir, 'usage.json');
    const old = new UsageTracker(file, 'x');
    delete old.state.latencyLog;
    old._persist();
    const t = new UsageTracker(file, 'x');
    assert.deepEqual(t.latencySummary(), { samples: 0, stalls: 0, medianGeminiMs: null, p90GeminiMs: null, lastAt: null });
    t.recordStall('m', 1);
    assert.equal(t.latencySummary().stalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatTimings renders the phases a turn spent its time in', () => {
  assert.equal(formatTimings({ setupMs: 1234, sendMs: 400, geminiMs: 5100 }), ' [setup 1.2s, send 0.4s, gemini 5.1s]');
  assert.equal(formatTimings({ setupMs: 900, sendMs: null, geminiMs: null }), ' [setup 0.9s]');
  assert.equal(formatTimings(null), '');
});
