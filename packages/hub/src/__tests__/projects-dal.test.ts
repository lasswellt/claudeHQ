import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { ProjectSnapshotEntry } from '@chq/shared';
import { initDatabase } from '../db.js';
import {
  applySnapshot,
  setProjectRoots,
  getProjectRoots,
  MISSING_RETENTION_SECONDS,
} from '../projects-dal.js';

let db: Database.Database;

function entry(
  over: Partial<ProjectSnapshotEntry> & { key: string; path: string },
): ProjectSnapshotEntry {
  return { name: 'proj', isGit: true, worktrees: [], ...over };
}

interface Loc {
  path: string;
  project_id: string;
  kind: string;
  missing_since: number | null;
}
function locs(machine = 'm1'): Loc[] {
  return db
    .prepare(
      'SELECT path, project_id, kind, missing_since FROM project_locations WHERE machine_id = ? ORDER BY path',
    )
    .all(machine) as Loc[];
}
function projectCount(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
}
function keysOf(projectId: string): { key: string; is_primary: number }[] {
  return db
    .prepare('SELECT key, is_primary FROM project_keys WHERE project_id = ? ORDER BY key')
    .all(projectId) as { key: string; is_primary: number }[];
}

beforeEach(() => {
  db = initDatabase(':memory:');
  for (const id of ['m1', 'm2']) {
    db.prepare(
      'INSERT INTO machines (id, last_seen, status, max_sessions) VALUES (?, 1, ?, 1)',
    ).run(id, 'online');
  }
});
afterEach(() => db.close());

describe('applySnapshot', () => {
  it('creates a project and location, and shares one project across machines by key', () => {
    applySnapshot(
      db,
      'm1',
      [entry({ key: 'git:github.com/a/b', path: '/p/b', remoteUrl: 'u' })],
      100,
    );
    applySnapshot(db, 'm2', [entry({ key: 'git:github.com/a/b', path: '/q/b' })], 100);
    expect(projectCount()).toBe(1);
    expect(locs('m1')).toHaveLength(1);
    expect(locs('m2')).toHaveLength(1);
    const p = db.prepare('SELECT remote_url FROM projects').get() as { remote_url: string };
    expect(p.remote_url).toBe('u');
  });

  it('path: to git: at the same location: project adopts the key', () => {
    applySnapshot(db, 'm1', [entry({ key: 'path:m1:/p/b', path: '/p/b', isGit: false })], 100);
    const id = locs()[0]!.project_id;
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 200);
    expect(projectCount()).toBe(1);
    expect(locs()[0]!.project_id).toBe(id);
    expect(keysOf(id)).toEqual([
      { key: 'git:github.com/a/b', is_primary: 1 },
      { key: 'path:m1:/p/b', is_primary: 0 },
    ]);
  });

  it('git: to a different git: moves the location to another project', () => {
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 100);
    const first = locs()[0]!.project_id;
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/me/fork', path: '/p/b' })], 200);
    expect(projectCount()).toBe(2);
    expect(locs()[0]!.project_id).not.toBe(first);
  });

  it('git: to path: keeps the location in its project', () => {
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 100);
    const id = locs()[0]!.project_id;
    applySnapshot(db, 'm1', [entry({ key: 'path:m1:/p/b', path: '/p/b' })], 200);
    expect(projectCount()).toBe(1);
    expect(locs()[0]!.project_id).toBe(id);
    expect(keysOf(id)).toHaveLength(1);
  });

  it('a known key at a location owned by another project moves the location there', () => {
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 100);
    applySnapshot(db, 'm1', [entry({ key: 'path:m1:/p/c', path: '/p/c', isGit: false })], 100);
    const target = locs().find((l) => l.path === '/p/b')!.project_id;
    applySnapshot(
      db,
      'm1',
      [
        entry({ key: 'git:github.com/a/b', path: '/p/b' }),
        entry({ key: 'git:github.com/a/b', path: '/p/c' }),
      ],
      200,
    );
    expect(locs().map((l) => l.project_id)).toEqual([target, target]);
  });

  it('does not store worktrees under the main checkout; stores outside ones within roots', () => {
    setProjectRoots(db, 'm1', ['/p', '/w']);
    expect(getProjectRoots(db, 'm1')).toEqual(['/p', '/w']);
    applySnapshot(
      db,
      'm1',
      [
        entry({
          key: 'git:github.com/a/b',
          path: '/p/b',
          worktrees: [
            { path: '/p/b/.claude/worktrees/x' },
            { path: '/w/b-slot1', branch: 'slot1' },
            { path: '/elsewhere/b' },
          ],
        }),
      ],
      100,
    );
    expect(locs().map((l) => [l.path, l.kind])).toEqual([
      ['/p/b', 'main'],
      ['/w/b-slot1', 'worktree'],
    ]);
  });

  it('marks absent locations missing, clears on return, deletes after 30 days', () => {
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 100);
    applySnapshot(db, 'm1', [], 200);
    expect(locs()[0]!.missing_since).toBe(200);
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 300);
    expect(locs()[0]!.missing_since).toBeNull();
    applySnapshot(db, 'm1', [], 400);
    applySnapshot(db, 'm1', [], 400 + MISSING_RETENTION_SECONDS - 1);
    expect(locs()).toHaveLength(1);
    applySnapshot(db, 'm1', [], 400 + MISSING_RETENTION_SECONDS + 1);
    expect(locs()).toHaveLength(0);
  });

  it('a snapshot for one machine leaves other machines untouched', () => {
    applySnapshot(db, 'm1', [entry({ key: 'git:github.com/a/b', path: '/p/b' })], 100);
    applySnapshot(db, 'm2', [], 200);
    expect(locs('m1')[0]!.missing_since).toBeNull();
  });
});
