import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { linkSessions, backfillProjectLinks } from '../project-links.js';

let db: Database.Database;

function project(id: string): void {
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, id);
}

function location(machine: string, path: string, projectId: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, 1, ?, 1)',
  ).run(machine, 'online');
  db.prepare(
    'INSERT INTO project_locations (machine_id, path, project_id, last_seen_at) VALUES (?, ?, ?, 1)',
  ).run(machine, path, projectId);
}

function session(
  id: string,
  machine: string,
  cwd: string,
  link?: { projectId: string; source: 'auto' | 'manual' },
): void {
  db.prepare(
    'INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, 1, ?, 1)',
  ).run(machine, 'online');
  db.prepare(
    `INSERT INTO sessions (id, machine_id, prompt, cwd, status, created_at, project_id, project_source)
     VALUES (?, ?, 'p', ?, 'completed', 500, ?, ?)`,
  ).run(id, machine, cwd, link?.projectId ?? null, link?.source ?? null);
}

function link(id: string): { project_id: string | null; project_source: string | null } {
  return db.prepare('SELECT project_id, project_source FROM sessions WHERE id = ?').get(id) as {
    project_id: string | null;
    project_source: string | null;
  };
}

beforeEach(() => {
  db = initDatabase(':memory:');
  project('P');
  project('Q');
});

afterEach(() => {
  db.close();
});

describe('linkSessions', () => {
  it('links a session in the checkout folder and in a subfolder', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '/a/foo');
    session('s2', 'm1', '/a/foo/src/deep');
    expect(linkSessions(db, {})).toBe(2);
    expect(link('s1')).toEqual({ project_id: 'P', project_source: 'auto' });
    expect(link('s2')).toEqual({ project_id: 'P', project_source: 'auto' });
  });

  it('links a worktree under the main checkout to the main project (longest prefix wins)', () => {
    location('m1', '/a/foo', 'P');
    location('m1', '/a/foo/.worktrees/x', 'Q');
    session('main', 'm1', '/a/foo/lib');
    session('wt', 'm1', '/a/foo/.worktrees/x/lib');
    linkSessions(db, {});
    expect(link('main').project_id).toBe('P');
    expect(link('wt').project_id).toBe('Q');
  });

  it('links a worktree folder nested under main to main when it has no location of its own', () => {
    location('m1', '/a/foo', 'P');
    session('wt', 'm1', '/a/foo/.claude/worktrees/w1');
    linkSessions(db, {});
    expect(link('wt').project_id).toBe('P');
  });

  it('does not match a sibling folder that shares a name prefix', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '/a/foobar');
    session('s2', 'm1', '/a/foobar/src');
    expect(linkSessions(db, {})).toBe(0);
    expect(link('s1')).toEqual({ project_id: null, project_source: null });
    expect(link('s2').project_id).toBeNull();
  });

  it('treats % and _ in paths literally', () => {
    location('m1', '/a/f_o', 'P');
    session('s1', 'm1', '/a/fxo');
    linkSessions(db, {});
    expect(link('s1').project_id).toBeNull();
  });

  it('never overwrites a manual link', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '/a/foo', { projectId: 'Q', source: 'manual' });
    expect(linkSessions(db, {})).toBe(0);
    expect(link('s1')).toEqual({ project_id: 'Q', project_source: 'manual' });
  });

  it('leaves a session with an empty cwd unlinked (sessions.cwd is NOT NULL)', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '');
    expect(linkSessions(db, {})).toBe(0);
    expect(link('s1')).toEqual({ project_id: null, project_source: null });
  });

  it("never matches another machine's location", () => {
    location('m2', '/a/foo', 'P');
    session('s1', 'm1', '/a/foo');
    expect(linkSessions(db, {})).toBe(0);
    expect(link('s1').project_id).toBeNull();
  });

  it('keeps the link when its location was purged', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '/a/foo');
    linkSessions(db, {});
    db.prepare('DELETE FROM project_locations').run();
    expect(linkSessions(db, {})).toBe(0);
    expect(link('s1')).toEqual({ project_id: 'P', project_source: 'auto' });
  });

  it('re-points an auto link when a longer location appears, and reports 0 when nothing changes', () => {
    location('m1', '/a/foo', 'P');
    session('s1', 'm1', '/a/foo/sub');
    expect(linkSessions(db, {})).toBe(1);
    expect(linkSessions(db, {})).toBe(0);
    location('m1', '/a/foo/sub', 'Q');
    expect(linkSessions(db, {})).toBe(1);
    expect(link('s1').project_id).toBe('Q');
  });

  it('respects machineId and sessionIds scope', () => {
    location('m1', '/a/foo', 'P');
    location('m2', '/a/foo', 'Q');
    session('s1', 'm1', '/a/foo');
    session('s2', 'm1', '/a/foo');
    session('s3', 'm2', '/a/foo');
    expect(linkSessions(db, { sessionIds: [] })).toBe(0);
    expect(linkSessions(db, { sessionIds: ['s1'] })).toBe(1);
    expect(link('s2').project_id).toBeNull();
    expect(linkSessions(db, { machineId: 'm2' })).toBe(1);
    expect(link('s3').project_id).toBe('Q');
    expect(link('s2').project_id).toBeNull();
  });
});

describe('backfillProjectLinks', () => {
  it('links every existing session', () => {
    location('m1', '/a/foo', 'P');
    location('m2', '/b', 'Q');
    session('s1', 'm1', '/a/foo');
    session('s2', 'm2', '/b/x');
    expect(backfillProjectLinks(db)).toBe(2);
  });
});
