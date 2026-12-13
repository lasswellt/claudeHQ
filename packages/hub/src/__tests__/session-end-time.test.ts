import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';

let db: Database.Database;
let dal: ReturnType<typeof createDAL>;

function seed(
  id: string,
  status: string,
  extra: {
    kind?: string | null;
    attention?: string | null;
    last?: number | null;
    started?: number | null;
    ended?: number | null;
  } = {},
): void {
  db.prepare(
    'INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, ?, ?, ?)',
  ).run('m1', 1, 'online', 1);
  db.prepare(
    `INSERT INTO sessions (id, machine_id, prompt, cwd, status, kind, attention_state, last_activity_at, started_at, ended_at, created_at)
     VALUES (?, ?, 'p', '/tmp', ?, ?, ?, ?, ?, ?, 500)`,
  ).run(
    id,
    'm1',
    status,
    extra.kind ?? null,
    extra.attention ?? null,
    extra.last ?? null,
    extra.started ?? null,
    extra.ended ?? null,
  );
}

function row(id: string): {
  ended_at: number | null;
  reviewed_at: number | null;
  attention_state: string | null;
} {
  return db
    .prepare('SELECT ended_at, reviewed_at, attention_state FROM sessions WHERE id = ?')
    .get(id) as {
    ended_at: number | null;
    reviewed_at: number | null;
    attention_state: string | null;
  };
}

beforeEach(() => {
  db = initDatabase(':memory:');
  dal = createDAL(db);
});

afterEach(() => {
  db.close();
});

describe('session end time', () => {
  it('sets ended_at when a session completes, never for running', () => {
    seed('a', 'queued');
    dal.updateSessionStatus('a', 'running');
    expect(row('a').ended_at).toBeNull();
    dal.updateSessionStatus('a', 'completed');
    expect(row('a').ended_at).toBeGreaterThan(0);
  });

  it('keeps the first ended_at when completing twice', () => {
    seed('b', 'running', { ended: 1234 });
    dal.updateSessionStatus('b', 'completed');
    dal.updateSessionStatus('b', 'completed');
    expect(row('b').ended_at).toBe(1234);
  });

  it('keeps completed terminal rows out of the review list', () => {
    seed('t', 'running', { kind: 'terminal' });
    seed('i', 'running', { kind: 'interactive' });
    seed('n', 'running', { kind: null });
    for (const id of ['t', 'i', 'n']) dal.updateSessionStatus(id, 'completed');
    const ids = dal.listFinishedUnreviewed(0).map((s) => s.id);
    expect(ids).toContain('i');
    expect(ids).toContain('n');
    expect(ids).not.toContain('t');
  });
});

describe('migration 024_session_end_repair', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../migrations/024_session_end_repair.sql', import.meta.url)),
    'utf8',
  );

  it('clears stale ended attention on running rows only', () => {
    seed('r', 'running', { attention: 'ended' });
    seed('c', 'completed', { attention: 'ended', ended: 10 });
    db.exec(sql);
    expect(row('r').attention_state).toBeNull();
    expect(row('c').attention_state).toBe('ended');
  });

  it('backfills ended_at and marks backfilled rows reviewed', () => {
    seed('x', 'completed', { last: 900, started: 800 });
    seed('y', 'failed', { started: 700 });
    seed('z', 'cancelled');
    seed('ok', 'completed', { ended: 50, last: 60 });
    seed('run', 'running', { last: 70 });
    db.exec(sql);
    expect(row('x')).toMatchObject({ ended_at: 900, reviewed_at: 900 });
    expect(row('y')).toMatchObject({ ended_at: 700, reviewed_at: 700 });
    expect(row('z')).toMatchObject({ ended_at: 500, reviewed_at: 500 });
    expect(row('ok')).toMatchObject({ ended_at: 50, reviewed_at: null });
    expect(row('run')).toMatchObject({ ended_at: null, reviewed_at: null });
  });
});
