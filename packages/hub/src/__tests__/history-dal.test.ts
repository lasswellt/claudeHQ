import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { ingestHistory } from '../history-dal.js';
import { liveSpendSince } from '../costs/cost-dal.js';
import { checkHardStop } from '../costs/hard-stop.js';
import type { HistorySummary } from '@chq/shared';

const SID = '11111111-1111-4111-8111-111111111111';
let db: Database.Database;

function summary(over: Partial<HistorySummary> = {}): HistorySummary {
  return {
    sessionId: SID,
    path: '/home/u/.claude/projects/x/a.jsonl',
    sizeBytes: 100,
    mtime: 1000,
    launchCwd: '/work/a',
    lastCwd: '/work/a',
    title: 'T',
    firstPrompt: 'hello',
    messageCount: 4,
    turnCount: 2,
    compactionCount: 0,
    firstMessageAt: 1000,
    lastMessageAt: 2000,
    costUsd: 3,
    ...over,
  };
}

function row(id: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown>;
}

beforeEach(() => {
  db = initDatabase(':memory:');
});
afterEach(() => {
  db.close();
});

describe('ingestHistory', () => {
  it('inserts a completed, reviewed, scan-discovered row', () => {
    ingestHistory(db, 'm1', [summary()]);
    const r = row(SID);
    expect(r.status).toBe('completed');
    expect(r.source).toBe('agent_view');
    expect(r.discovered_via).toBe('scan');
    expect(r.reviewed_at).toBeGreaterThan(0);
    expect(r.ended_at).toBe(2000);
    expect(r.sort_at).toBe(2000);
    expect(r.launch_cwd).toBe('/work/a');
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_transcripts').get()).toEqual({ n: 1 });
  });

  it('maps the new columns through the DAL and omits nulls', () => {
    ingestHistory(db, 'm1', [summary({ model: undefined })]);
    const rec = createDAL(db).getSession(SID);
    expect(rec?.title).toBe('T');
    expect(rec?.message_count).toBe(4);
    expect(rec?.discovered_via).toBe('scan');
    expect(rec && 'model' in rec).toBe(false);
  });

  it('is idempotent', () => {
    ingestHistory(db, 'm1', [summary()]);
    ingestHistory(db, 'm1', [summary()]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
  });

  it('resolves a hub row by claude_session_id and never downgrades running', () => {
    db.prepare(
      "INSERT INTO machines (id, last_seen, status, max_sessions) VALUES ('m1', 1, 'online', 1)",
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, machine_id, prompt, cwd, status, claude_session_id, source, created_at) VALUES ('hub-1', 'm1', 'p', '/live', 'running', ?, 'hub', 5)",
    ).run(SID);
    ingestHistory(db, 'm2', [summary()]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
    const r = row('hub-1');
    expect(r.status).toBe('running');
    expect(r.machine_id).toBe('m1');
    expect(r.cwd).toBe('/live');
    expect(r.ended_at).toBeNull();
    ingestHistory(db, 'm1', [summary({ title: 'New' })]);
    expect(row('hub-1').title).toBe('New');
    expect(row('hub-1').status).toBe('running');
  });

  it('latest lastMessageAt wins machine_id', () => {
    ingestHistory(db, 'm1', [summary()]);
    ingestHistory(db, 'm2', [summary({ lastMessageAt: 1500, messageCount: 1 })]);
    expect(row(SID).machine_id).toBe('m1');
    expect(row(SID).message_count).toBe(4);
    ingestHistory(db, 'm2', [summary({ lastMessageAt: 3000, messageCount: 9 })]);
    expect(row(SID).machine_id).toBe('m2');
    expect(row(SID).message_count).toBe(9);
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_transcripts').get()).toEqual({ n: 2 });
  });

  it('keeps scan rows out of the review digest', () => {
    ingestHistory(db, 'm1', [summary({ lastMessageAt: Math.floor(Date.now() / 1000) })]);
    expect(createDAL(db).listFinishedUnreviewed(0, 50)).toHaveLength(0);
  });
});

describe('ingestHistory cost', () => {
  const NOW = Math.floor(Date.now() / 1000);
  const THIRTY_DAYS = 30 * 86400;

  function costRow(): Record<string, unknown> | undefined {
    return db.prepare('SELECT * FROM session_costs WHERE session_id = ?').get(SID) as
      | Record<string, unknown>
      | undefined;
  }

  it('records a transcript cost dated by the session last message', () => {
    ingestHistory(db, 'm1', [summary({ lastMessageAt: 2000, costUsd: 3 })]);
    const c = costRow();
    expect(c?.source).toBe('transcript');
    expect(c?.cost_usd).toBe(3);
    expect(c?.incurred_at).toBe(2000);
    expect(
      db.prepare("SELECT incurred_at FROM cost_ledger WHERE source = 'transcript'").get(),
    ).toEqual({ incurred_at: 2000 });
  });

  it('is idempotent across re-ingest', () => {
    ingestHistory(db, 'm1', [summary()]);
    ingestHistory(db, 'm1', [summary()]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_costs').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM cost_ledger').get()).toEqual({ n: 1 });
  });

  it('leaves live spend and the hard stop at 0 for a 30-day-old backfill', () => {
    db.prepare(
      "INSERT OR REPLACE INTO budget_config (id, global_daily_usd, enabled, hard_stop) VALUES ('default', 1, 1, 1)",
    ).run();
    ingestHistory(db, 'm1', [summary({ lastMessageAt: NOW - THIRTY_DAYS, costUsd: 500 })]);
    expect(liveSpendSince(db, NOW - 86400)).toBe(0);
    expect(liveSpendSince(db, 0)).toBe(0);
    const stop = checkHardStop(db);
    expect(stop.blocked).toBe(false);
    expect(stop.spentUsd).toBe(0);
  });

  it('prices usage-sourced token counts with the hub pricing table', () => {
    ingestHistory(db, 'm1', [
      summary({
        costUsd: undefined,
        costSource: 'usage',
        modelCosts: [
          {
            model: 'claude-sonnet-4-6',
            costUsd: 0,
            inputTokens: 100_000,
            outputTokens: 100_000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
        ],
      }),
    ]);
    expect(costRow()?.cost_usd).toBeCloseTo(1.8, 6);
  });

  it('records tokens at cost 0 for an unknown model', () => {
    ingestHistory(db, 'm1', [
      summary({
        costUsd: undefined,
        costSource: 'usage',
        model: 'mystery-1',
        inputTokens: 500,
        outputTokens: 100,
      }),
    ]);
    const c = costRow();
    expect(c?.cost_usd).toBe(0);
    expect(c?.input_tokens).toBe(500);
  });

  it('does not write a final cost for a running session', () => {
    db.prepare(
      "INSERT INTO machines (id, last_seen, status, max_sessions) VALUES ('m1', 1, 'online', 1)",
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, machine_id, prompt, cwd, status, claude_session_id, source, created_at) VALUES ('hub-1', 'm1', 'p', '/live', 'running', ?, 'hub', 5)",
    ).run(SID);
    ingestHistory(db, 'm1', [summary()]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_costs').get()).toEqual({ n: 0 });
  });
});
