import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { ingestHistory } from '../history-dal.js';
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
  it('inserts a completed, reviewed, scan-discovered row and no cost', () => {
    ingestHistory(db, 'm1', [summary()]);
    const r = row(SID);
    expect(r.status).toBe('completed');
    expect(r.source).toBe('agent_view');
    expect(r.discovered_via).toBe('scan');
    expect(r.reviewed_at).toBeGreaterThan(0);
    expect(r.ended_at).toBe(2000);
    expect(r.sort_at).toBe(2000);
    expect(r.launch_cwd).toBe('/work/a');
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_costs').get()).toEqual({ n: 0 });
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
