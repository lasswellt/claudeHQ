import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { HistorySummary } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { ingestHistory } from '../history-dal.js';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
let db: Database.Database;
let dal: DAL;

function machine(id: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, 1, ?, 1)',
  ).run(id, 'online');
}

function location(machineId: string, path: string, projectId: string): void {
  machine(machineId);
  db.prepare('INSERT OR IGNORE INTO projects (id, name) VALUES (?, ?)').run(projectId, projectId);
  db.prepare(
    'INSERT INTO project_locations (machine_id, path, project_id, last_seen_at) VALUES (?, ?, ?, 1)',
  ).run(machineId, path, projectId);
}

function link(id: string): { project_id: string | null; project_source: string | null } {
  return db.prepare('SELECT project_id, project_source FROM sessions WHERE id = ?').get(id) as {
    project_id: string | null;
    project_source: string | null;
  };
}

function historySummary(sessionId: string, cwd: string): HistorySummary {
  return {
    sessionId,
    path: `/home/u/.claude/projects/x/${sessionId}.jsonl`,
    sizeBytes: 100,
    mtime: 1000,
    launchCwd: cwd,
    lastCwd: cwd,
    title: 'T',
    firstPrompt: 'hello',
    messageCount: 4,
    turnCount: 2,
    compactionCount: 0,
    firstMessageAt: 1000,
    lastMessageAt: 2000,
    costUsd: 1,
  };
}

beforeEach(() => {
  db = initDatabase(':memory:');
  dal = createDAL(db);
});
afterEach(() => db.close());

describe('project link wiring', () => {
  it('insertSession links the new session to the project containing its cwd', () => {
    location('m1', '/work/app', 'p1');
    machine('m1');
    dal.insertSession({ id: 's1', machineId: 'm1', prompt: 'p', cwd: '/work/app/sub' });
    expect(link('s1')).toEqual({ project_id: 'p1', project_source: 'auto' });
  });

  it('upsertAgentViewSession links the upserted session', () => {
    location('m1', '/work/app', 'p1');
    dal.upsertAgentViewSession('m1', {
      sessionId: SID_A,
      kind: 'bg',
      status: 'running',
      cwd: '/work/app',
      startedAt: 1,
    });
    expect(link(SID_A).project_id).toBe('p1');
  });

  it('applyAgentViewSnapshot links the sessions it changed', () => {
    location('m1', '/work/app', 'p1');
    dal.applyAgentViewSnapshot('m1', [
      { sessionId: SID_A, kind: 'bg', status: 'running', cwd: '/work/app', startedAt: 1 },
    ]);
    expect(link(SID_A).project_id).toBe('p1');
  });

  it('ensureHookSession links a session first seen through a hook', () => {
    location('m1', '/work/app', 'p1');
    dal.ensureHookSession(SID_A, 'm1', '/work/app');
    expect(link(SID_A)).toEqual({ project_id: 'p1', project_source: 'auto' });
  });

  it('a moved hook session drops its old auto link and takes the new machine one', () => {
    location('m1', '/work/app', 'p1');
    location('m2', '/srv/other', 'p2');
    dal.ensureHookSession(SID_A, 'm1', '/work/app');
    expect(link(SID_A).project_id).toBe('p1');
    const moved = dal.ensureHookSession(SID_A, 'm2', '/srv/other');
    expect(moved).toEqual({ movedFrom: 'm1' });
    expect(link(SID_A)).toEqual({ project_id: 'p2', project_source: 'auto' });
  });

  it('a moved hook session with no match on the new machine ends up unlinked', () => {
    location('m1', '/work/app', 'p1');
    machine('m2');
    dal.ensureHookSession(SID_A, 'm1', '/work/app');
    dal.ensureHookSession(SID_A, 'm2', '/nowhere');
    expect(link(SID_A)).toEqual({ project_id: null, project_source: null });
  });

  it('a move keeps a manual link', () => {
    location('m1', '/work/app', 'p1');
    location('m2', '/srv/other', 'p2');
    dal.ensureHookSession(SID_A, 'm1', '/work/app');
    db.prepare("UPDATE sessions SET project_id = 'p2', project_source = 'manual' WHERE id = ?").run(
      SID_A,
    );
    dal.ensureHookSession(SID_A, 'm2', '/work/app');
    expect(link(SID_A)).toEqual({ project_id: 'p2', project_source: 'manual' });
  });

  it('ingestHistory links ingested sessions', () => {
    location('m1', '/work/app', 'p1');
    ingestHistory(db, 'm1', [
      historySummary(SID_A, '/work/app'),
      historySummary(SID_B, '/elsewhere'),
    ]);
    expect(link(SID_A)).toEqual({ project_id: 'p1', project_source: 'auto' });
    expect(link(SID_B)).toEqual({ project_id: null, project_source: null });
  });
});
