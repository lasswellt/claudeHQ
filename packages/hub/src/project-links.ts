import type Database from 'better-sqlite3';

export interface LinkScope {
  machineId?: string;
  sessionIds?: string[];
}

// Longest project_locations.path on the same machine that equals the session cwd or is a
// directory prefix of it (path + '/'), so '/a/foo' never matches '/a/foobar'. No pattern matching:
// paths may contain % and _.
const LINK_SQL = `
  UPDATE sessions SET project_id = m.pid, project_source = 'auto'
  FROM (
    SELECT s.id AS sid,
      (SELECT pl.project_id FROM project_locations pl
        WHERE pl.machine_id = s.machine_id
          AND (pl.path = s.cwd OR substr(s.cwd, 1, length(pl.path) + 1) = pl.path || '/')
        ORDER BY length(pl.path) DESC, pl.path
        LIMIT 1) AS pid
    FROM sessions s
    WHERE s.cwd IS NOT NULL
      AND s.project_source IS NOT 'manual'
      AND (@machineId IS NULL OR s.machine_id = @machineId)
      AND (@sessionIds IS NULL OR s.id IN (SELECT value FROM json_each(@sessionIds)))
  ) AS m
  WHERE sessions.id = m.sid
    AND m.pid IS NOT NULL
    AND (sessions.project_id IS NOT m.pid OR sessions.project_source IS NOT 'auto')
`;

/**
 * Links sessions to the project whose checkout contains their folder. Rows with
 * project_source='manual' are never touched; a session with no matching location keeps
 * whatever link it already has (a purged location never unlinks).
 * @param db - hub database
 * @param scope - limit to one machine and/or specific session ids; empty scope = all sessions
 * @returns number of session rows changed
 */
export function linkSessions(db: Database.Database, scope: LinkScope): number {
  if (scope.sessionIds && scope.sessionIds.length === 0) return 0;
  const stmt = db.prepare(LINK_SQL);
  const params = {
    machineId: scope.machineId ?? null,
    sessionIds: scope.sessionIds ? JSON.stringify(scope.sessionIds) : null,
  };
  return db.transaction(() => stmt.run(params).changes)();
}

/**
 * Startup backfill: links every existing session that has a matching project location.
 * @param db - hub database
 * @returns number of session rows changed
 */
export function backfillProjectLinks(db: Database.Database): number {
  return linkSessions(db, {});
}
