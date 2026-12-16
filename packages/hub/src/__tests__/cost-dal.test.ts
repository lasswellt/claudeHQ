import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { HistorySummary } from '@chq/shared';
import { initDatabase } from '../db.js';
import { liveSpendSince, recordOtelDelta, recordTranscriptCost } from '../costs/cost-dal.js';
import type { OtelDelta } from '../costs/cost-dal.js';

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const ROW_ID = 'row-1';
const NOW = 1_800_000_000;
const DAY = 86_400;
let db: Database.Database;

function summary(over: Partial<HistorySummary> = {}): HistorySummary {
  return {
    sessionId: CLAUDE_ID,
    path: '/x/a.jsonl',
    sizeBytes: 1,
    mtime: 1,
    launchCwd: '/w',
    lastCwd: '/w',
    messageCount: 2,
    turnCount: 1,
    compactionCount: 0,
    lastMessageAt: NOW - 30 * DAY,
    costUsd: 5,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    cacheCreationTokens: 5,
    ...over,
  };
}

function delta(over: Partial<OtelDelta> = {}): OtelDelta {
  return {
    claudeSessionId: CLAUDE_ID,
    machineId: 'm1',
    model: 'sonnet',
    startNs: '1000',
    endNs: '2000',
    incurredAt: NOW,
    costUsd: 0.5,
    ...over,
  };
}

function rollup(): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM session_costs WHERE session_id = ?').get(ROW_ID) as
    | Record<string, unknown>
    | undefined;
}

beforeEach(() => {
  db = initDatabase(':memory:');
  db.prepare(
    "INSERT INTO machines (id, last_seen, status, max_sessions) VALUES ('m1', 1, 'online', 1)",
  ).run();
  db.prepare(
    "INSERT INTO sessions (id, machine_id, prompt, cwd, status, claude_session_id) VALUES (?, 'm1', '', '/w', 'running', ?)",
  ).run(ROW_ID, CLAUDE_ID);
});
afterEach(() => {
  db.close();
});

describe('recordTranscriptCost', () => {
  it('stamps ledger and rollup with the session time and leaves live spend at zero', () => {
    const ok = recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', summary());
    expect(ok).toBe(true);
    const r = rollup()!;
    expect(r.source).toBe('transcript');
    expect(r.incurred_at).toBe(NOW - 30 * DAY);
    expect(r.cost_usd).toBe(5);
    expect(liveSpendSince(db, NOW - 60 * DAY)).toBe(0);
  });

  it('replaces earlier transcript rows instead of accumulating', () => {
    recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', summary({ costUsd: 5 }));
    recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', summary({ costUsd: 7 }));
    const n = db.prepare("SELECT COUNT(*) AS n FROM cost_ledger WHERE source = 'transcript'").get() as {
      n: number;
    };
    expect(n.n).toBe(1);
    expect(rollup()!.cost_usd).toBe(7);
  });

  it('writes one ledger row per model and a models JSON', () => {
    const mc = (model: string, costUsd: number) => ({
      model,
      costUsd,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    recordTranscriptCost(
      db,
      ROW_ID,
      CLAUDE_ID,
      'm1',
      summary({ modelCosts: [mc('opus', 4), mc('haiku', 1)] }),
    );
    const n = db.prepare('SELECT COUNT(*) AS n FROM cost_ledger').get() as { n: number };
    expect(n.n).toBe(2);
    expect(rollup()!.model).toBe('opus');
    expect(JSON.parse(rollup()!.models as string)).toHaveLength(2);
  });

  it('does nothing when the summary has no cost or tokens', () => {
    const bare = summary();
    delete bare.costUsd;
    delete bare.inputTokens;
    delete bare.outputTokens;
    expect(recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', bare)).toBe(false);
    expect(rollup()).toBeUndefined();
  });
});

describe('recordOtelDelta', () => {
  it('ignores a retried delta', () => {
    expect(recordOtelDelta(db, delta())).toBe(true);
    expect(recordOtelDelta(db, delta())).toBe(false);
    expect(rollup()!.cost_usd).toBe(0.5);
    expect(liveSpendSince(db, NOW - 1)).toBe(0.5);
  });

  it('adds successive intervals to the rollup', () => {
    recordOtelDelta(db, delta());
    recordOtelDelta(db, delta({ startNs: '2000', endNs: '3000', costUsd: 0.25 }));
    expect(rollup()!.cost_usd).toBeCloseTo(0.75);
    expect(rollup()!.source).toBe('otel');
  });

  it('keeps a transcript rollup final but still ledgers the live delta', () => {
    recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', summary());
    recordOtelDelta(db, delta());
    expect(rollup()!.cost_usd).toBe(5);
    expect(rollup()!.source).toBe('transcript');
    expect(liveSpendSince(db, NOW - 1)).toBe(0.5);
  });

  it('ledgers a delta for an unknown session without a rollup', () => {
    recordOtelDelta(db, delta({ claudeSessionId: 'unknown-id' }));
    expect(liveSpendSince(db, NOW - 1, { claudeSessionId: 'unknown-id' })).toBe(0.5);
    expect(rollup()).toBeUndefined();
  });
});

describe('liveSpendSince', () => {
  it('counts only otel rows at or after since, filtered by machine and session', () => {
    recordOtelDelta(db, delta({ costUsd: 1 }));
    recordOtelDelta(db, delta({ startNs: '5', endNs: '6', machineId: 'm2', costUsd: 2 }));
    recordOtelDelta(
      db,
      delta({ startNs: '7', endNs: '8', claudeSessionId: 'other', costUsd: 4, incurredAt: NOW - DAY }),
    );
    recordTranscriptCost(db, ROW_ID, CLAUDE_ID, 'm1', summary({ lastMessageAt: NOW }));

    expect(liveSpendSince(db, NOW)).toBe(3);
    expect(liveSpendSince(db, NOW - 2 * DAY)).toBe(7);
    expect(liveSpendSince(db, NOW, { machineId: 'm2' })).toBe(2);
    expect(liveSpendSince(db, NOW - 2 * DAY, { claudeSessionId: 'other' })).toBe(4);
  });
});
