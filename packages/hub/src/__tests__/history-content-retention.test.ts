import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { pruneContent } from '../retention.js';

let db: Database.Database;

function seed(id: string, bytes: number, at: number): void {
  db.prepare('INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, ?, ?, ?)').run(
    'm1',
    1,
    'online',
    1,
  );
  db.prepare(
    `INSERT INTO sessions (id, machine_id, prompt, cwd, status, created_at, last_message_at, content_state, content_bytes)
     VALUES (?, 'm1', 'p', '/tmp', 'completed', ?, ?, 'indexed', ?)`,
  ).run(id, at, at, bytes);
  db.prepare(
    "INSERT INTO session_messages (session_id, msg_key, line_offset, block, role, kind, text) VALUES (?, 'k', 0, 0, 'user', 'prompt', 'hello')",
  ).run(id);
}

function state(id: string): { content_state: string; content_bytes: number; n: number } {
  return db
    .prepare(
      `SELECT content_state, content_bytes,
        (SELECT COUNT(*) FROM session_messages WHERE session_id = sessions.id) AS n
       FROM sessions WHERE id = ?`,
    )
    .get(id) as { content_state: string; content_bytes: number; n: number };
}

beforeEach(() => {
  db = initDatabase(':memory:');
});
afterEach(() => {
  db.close();
});

describe('pruneContent', () => {
  it('prunes oldest sessions first until the total fits', () => {
    seed('old', 400, 100);
    seed('mid', 400, 200);
    seed('new', 400, 300);

    const pruned = pruneContent(db, { maxTotalBytes: 800, maxPerSessionBytes: 1000 });

    expect(pruned).toEqual(['old']);
    expect(state('old')).toMatchObject({ content_state: 'pruned', content_bytes: 0, n: 0 });
    expect(state('mid')).toMatchObject({ content_state: 'indexed', n: 1 });
    expect(state('new')).toMatchObject({ content_state: 'indexed', n: 1 });
  });

  it('prunes a session over the per-session cap', () => {
    seed('big', 900, 300);
    seed('small', 100, 100);

    const pruned = pruneContent(db, { maxTotalBytes: 10_000, maxPerSessionBytes: 500 });

    expect(pruned).toEqual(['big']);
    expect(state('big').content_state).toBe('pruned');
    expect(state('small').content_state).toBe('indexed');
  });

  it('leaves everything alone under the caps', () => {
    seed('a', 100, 100);

    expect(pruneContent(db, { maxTotalBytes: 1000, maxPerSessionBytes: 500 })).toEqual([]);
    expect(state('a').n).toBe(1);
  });
});
