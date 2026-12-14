import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ProjectSnapshotEntry } from '@chq/shared';

/** Locations missing from snapshots for this long are deleted. */
export const MISSING_RETENTION_SECONDS = 30 * 24 * 60 * 60;

interface KeyRow {
  project_id: string;
}
interface LocationRow {
  project_id: string;
}
interface PrimaryKeyRow {
  key: string;
}

function keyKind(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(0, i);
}

function isWithin(root: string, path: string): boolean {
  const r = root.length > 1 ? root.replace(/\/+$/, '') : root;
  return path === r || path.startsWith(r === '/' ? '/' : `${r}/`);
}

/** Roots the machine reported at register time (empty when none). */
export function getProjectRoots(db: Database.Database, machineId: string): string[] {
  const row = db.prepare('SELECT project_roots FROM machines WHERE id = ?').get(machineId) as
    | { project_roots: string | null }
    | undefined;
  if (!row?.project_roots) return [];
  try {
    const parsed: unknown = JSON.parse(row.project_roots);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/** Stores the folders an agent scans; called on every register. */
export function setProjectRoots(db: Database.Database, machineId: string, roots: string[]): void {
  db.prepare('UPDATE machines SET project_roots = ? WHERE id = ?').run(
    JSON.stringify(roots),
    machineId,
  );
}

/**
 * Applies one agent snapshot for a machine in a single transaction.
 *
 * Key-change rule, when (machine, path) already belongs to project P and the
 * snapshot reports a key that P does not own:
 * - key already owned by another project Q: the location moves to Q.
 * - key unknown, P's primary key is `path:` (or `root:`): P adopts the key and
 *   it becomes primary (`path:` to `git:` after a remote is added).
 * - key unknown, P's primary key is `git:` and the new key is a different
 *   `git:`: the location moves to a new project for the new key (origin was
 *   re-pointed at a fork or the repo was renamed).
 * - key unknown, P's primary key is `git:` and the new key is `path:`: P keeps
 *   the location (the remote vanished; a machine-local key must not fork it).
 * Keys never leave a project, so a merged project is not recreated by an agent
 * that keeps reporting its old key.
 *
 * Worktrees inside the main checkout are not stored (the main path prefix-matches
 * them), nor are those outside every reported root. Locations absent from the
 * snapshot get `missing_since`; those missing for 30 days are deleted.
 * @param db - Hub database
 * @param machineId - Machine the snapshot came from (must exist in machines)
 * @param entries - Snapshot entries
 * @param now - Epoch seconds, injectable for tests
 */
export function applySnapshot(
  db: Database.Database,
  machineId: string,
  entries: ProjectSnapshotEntry[],
  now: number = Math.floor(Date.now() / 1000),
): void {
  const roots = getProjectRoots(db, machineId);

  const keyOwner = db.prepare('SELECT project_id FROM project_keys WHERE key = ?');
  const primaryKey = db.prepare(
    'SELECT key FROM project_keys WHERE project_id = ? AND is_primary = 1',
  );
  const insertProject = db.prepare(
    `INSERT INTO projects (id, name, remote_url, default_branch, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const touchProject = db.prepare(
    `UPDATE projects SET remote_url = COALESCE(?, remote_url),
       default_branch = COALESCE(?, default_branch), updated_at = ?
     WHERE id = ?`,
  );
  const insertKey = db.prepare(
    'INSERT INTO project_keys (key, project_id, is_primary) VALUES (?, ?, ?)',
  );
  const demoteKeys = db.prepare('UPDATE project_keys SET is_primary = 0 WHERE project_id = ?');
  const getLocation = db.prepare(
    'SELECT project_id FROM project_locations WHERE machine_id = ? AND path = ?',
  );
  const upsertLocation = db.prepare(
    `INSERT INTO project_locations
       (machine_id, path, project_id, kind, branch, is_git, trusted, last_used_at, last_seen_at, missing_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT (machine_id, path) DO UPDATE SET
       project_id = excluded.project_id, kind = excluded.kind, branch = excluded.branch,
       is_git = excluded.is_git, trusted = excluded.trusted,
       last_used_at = COALESCE(excluded.last_used_at, project_locations.last_used_at),
       last_seen_at = excluded.last_seen_at, missing_since = NULL`,
  );
  const markMissing = db.prepare(
    `UPDATE project_locations SET missing_since = ?
     WHERE machine_id = ? AND last_seen_at < ? AND missing_since IS NULL`,
  );
  const purge = db.prepare(
    'DELETE FROM project_locations WHERE machine_id = ? AND missing_since IS NOT NULL AND missing_since < ?',
  );

  function createProject(entry: ProjectSnapshotEntry): string {
    const id = randomUUID();
    insertProject.run(
      id,
      entry.name,
      entry.remoteUrl ?? null,
      entry.defaultBranch ?? null,
      now,
      now,
    );
    insertKey.run(entry.key, id, 1);
    return id;
  }

  function resolveProject(entry: ProjectSnapshotEntry): string {
    const owner = keyOwner.get(entry.key) as KeyRow | undefined;
    const existing = getLocation.get(machineId, entry.path) as LocationRow | undefined;

    if (owner) return owner.project_id;
    if (!existing) return createProject(entry);

    const current = primaryKey.get(existing.project_id) as PrimaryKeyRow | undefined;
    const currentKind = current ? keyKind(current.key) : 'path';
    const newKind = keyKind(entry.key);
    if (currentKind !== 'git') {
      demoteKeys.run(existing.project_id);
      insertKey.run(entry.key, existing.project_id, 1);
      return existing.project_id;
    }
    if (newKind === 'git') return createProject(entry);
    return existing.project_id;
  }

  const run = db.transaction(() => {
    for (const entry of entries) {
      const projectId = resolveProject(entry);
      touchProject.run(entry.remoteUrl ?? null, entry.defaultBranch ?? null, now, projectId);
      upsertLocation.run(
        machineId,
        entry.path,
        projectId,
        'main',
        entry.currentBranch ?? null,
        entry.isGit ? 1 : 0,
        entry.trusted === undefined ? null : entry.trusted ? 1 : 0,
        entry.lastUsedAt ?? null,
        now,
      );
      for (const wt of entry.worktrees) {
        if (isWithin(entry.path, wt.path)) continue;
        if (roots.length > 0 && !roots.some((r) => isWithin(r, wt.path))) continue;
        upsertLocation.run(
          machineId,
          wt.path,
          projectId,
          'worktree',
          wt.branch ?? null,
          1,
          null,
          null,
          now,
        );
      }
    }
    markMissing.run(now, machineId, now);
    purge.run(machineId, now - MISSING_RETENTION_SECONDS);
  });
  run();
}
