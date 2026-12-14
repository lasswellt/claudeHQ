import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { historyRoutes } from '../routes/history.js';

interface Seed {
  id: string;
  status?: string;
  scan?: boolean;
  title?: string;
  cwd?: string;
  entrypoint?: string;
  sortAt?: number | null;
  machine?: string;
}

describe('GET /api/history', () => {
  let app: FastifyInstance;
  let dal: DAL;
  let db: Database.Database;

  const seed = (s: Seed): void => {
    db.prepare(
      `INSERT INTO sessions (id, machine_id, prompt, cwd, status, created_at, title, entrypoint, discovered_via, sort_at)
       VALUES (?, ?, 'p', ?, ?, 100, ?, ?, ?, ?)`,
    ).run(
      s.id,
      s.machine ?? 'm1',
      s.cwd ?? '/w',
      s.status ?? 'completed',
      s.title ?? null,
      s.entrypoint ?? null,
      s.scan ? 'scan' : null,
      s.sortAt === undefined ? 100 : s.sortAt,
    );
  };
  const get = async (qs: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/history${qs}` });
    return { code: res.statusCode, body: res.json() as { sessions: { id: string }[]; nextCursor?: string; error?: string } };
  };

  beforeEach(async () => {
    db = initDatabase(':memory:');
    dal = createDAL(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 4 });
    dal.upsertMachine({ id: 'm2', lastSeen: 1, status: 'online', maxSessions: 4 });
    app = Fastify();
    await app.register(async (a) => {
      await historyRoutes(a, dal);
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('pages by keyset with ties on sort_at and no duplicates', async () => {
    for (let i = 0; i < 5; i++) seed({ id: `s${i}`, sortAt: i < 3 ? 500 : 400 + i });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 5; n++) {
      const r = await get(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...r.body.sessions.map((s) => s.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.slice(0, 3)).toEqual(['s2', 's1', 's0']);
  });

  it('treats NULL sort_at via COALESCE', async () => {
    seed({ id: 'n1', sortAt: null });
    expect((await get('')).body.sessions.map((s) => s.id)).toEqual(['n1']);
  });

  it('q escapes LIKE wildcards', async () => {
    seed({ id: 'a', title: '100% done' });
    seed({ id: 'b', title: '100 percent' });
    seed({ id: 'c', title: 'a_b' });
    seed({ id: 'd', title: 'axb' });
    expect((await get('?q=100%25')).body.sessions.map((s) => s.id)).toEqual(['a']);
    expect((await get('?q=a_b')).body.sessions.map((s) => s.id)).toEqual(['c']);
  });

  it('origin=cli hides sdk-cli unless origin=all', async () => {
    seed({ id: 'cli', entrypoint: 'cli' });
    seed({ id: 'sdk', entrypoint: 'sdk-cli' });
    expect((await get('')).body.sessions.map((s) => s.id)).toEqual(['cli']);
    expect((await get('?origin=all')).body.sessions).toHaveLength(2);
  });

  it('filters machine, status, from/to and rejects bad input', async () => {
    seed({ id: 'x', machine: 'm2', sortAt: 10 });
    seed({ id: 'y', status: 'failed', sortAt: 20 });
    expect((await get('?machine=m2')).body.sessions.map((s) => s.id)).toEqual(['x']);
    expect((await get('?status=failed')).body.sessions.map((s) => s.id)).toEqual(['y']);
    expect((await get('?from=15')).body.sessions.map((s) => s.id)).toEqual(['y']);
    expect((await get('?to=15')).body.sessions.map((s) => s.id)).toEqual(['x']);
    expect((await get('?limit=500')).code).toBe(400);
    expect((await get('?cursor=%25%25')).code).toBe(400);
  });

  it('default listSessions hides non-live scan rows, keeps running ones', () => {
    seed({ id: 'old', scan: true });
    seed({ id: 'live', scan: true, status: 'running' });
    seed({ id: 'plain' });
    const ids = dal.listSessions({}).map((s) => s.id);
    expect(ids).toContain('live');
    expect(ids).toContain('plain');
    expect(ids).not.toContain('old');
    expect(dal.listSessions({ includeHistory: true }).map((s) => s.id)).toContain('old');
  });

  it('live agent-view upsert sets sort_at', () => {
    dal.applyAgentViewSnapshot('m1', [
      { sessionId: 'live1', kind: 'bg', status: 'running', cwd: '/w', startedAt: 1000 },
    ]);
    const row = db.prepare('SELECT sort_at FROM sessions WHERE id = ?').get('live1') as { sort_at: number | null };
    expect(row.sort_at).not.toBeNull();
  });
});
