import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { createAuditLogger } from '../audit-log.js';
import { sessionRoutes } from '../routes/sessions.js';
import { historyRoutes } from '../routes/history.js';
import type { AgentHandler } from '../ws/agent-handler.js';

const P1 = randomUUID();
const P2 = randomUUID();

describe('project filter on /api/sessions and /api/history', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let dal: DAL;

  const seed = (id: string, projectId: string | null, scan: boolean): void => {
    db.prepare(
      `INSERT INTO sessions (id, machine_id, prompt, cwd, status, created_at, discovered_via, sort_at, project_id)
       VALUES (?, 'm1', 'p', '/w', 'completed', 100, ?, 100, ?)`,
    ).run(id, scan ? 'scan' : null, projectId);
  };
  const ids = async (url: string): Promise<{ code: number; ids: string[] }> => {
    const res = await app.inject({ method: 'GET', url });
    const body = res.json() as unknown;
    const list = Array.isArray(body) ? body : ((body as { sessions?: unknown[] }).sessions ?? []);
    return { code: res.statusCode, ids: (list as { id: string }[]).map((s) => s.id).sort() };
  };

  beforeEach(async () => {
    db = initDatabase(':memory:');
    dal = createDAL(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 4 });
    for (const [id, name] of [
      [P1, 'one'],
      [P2, 'two'],
    ] as const) {
      db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, name);
    }
    seed('a1', P1, false);
    seed('a2', P1, false);
    seed('b1', P2, false);
    seed('n1', null, false);
    seed('h1', P1, true);
    seed('h2', null, true);
    app = Fastify();
    await app.register(async (a) => {
      await sessionRoutes(a, dal, {} as unknown as AgentHandler, createAuditLogger(db), db);
      await historyRoutes(a, dal);
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('sessions: filters by project id', async () => {
    expect(await ids(`/api/sessions?project=${P1}`)).toEqual({ code: 200, ids: ['a1', 'a2'] });
    expect(await ids(`/api/sessions?project=${P2}`)).toEqual({ code: 200, ids: ['b1'] });
  });

  it('sessions: none returns only sessions without a project', async () => {
    expect(await ids('/api/sessions?project=none')).toEqual({ code: 200, ids: ['n1'] });
  });

  it('sessions: no filter returns every non-history session', async () => {
    expect((await ids('/api/sessions')).ids).toEqual(['a1', 'a2', 'b1', 'n1']);
  });

  it('sessions: rejects a malformed project value', async () => {
    expect((await ids('/api/sessions?project=nope')).code).toBe(400);
    expect((await ids("/api/sessions?project=' OR 1=1 --")).code).toBe(400);
  });

  it('history: filters by project id and none', async () => {
    expect(await ids(`/api/history?project=${P1}&origin=all`)).toEqual({ code: 200, ids: ['a1', 'a2', 'h1'] });
    expect(await ids('/api/history?project=none&origin=all')).toEqual({ code: 200, ids: ['h2', 'n1'] });
  });

  it('history: rejects a malformed project value', async () => {
    expect((await ids('/api/history?project=nope')).code).toBe(400);
  });

  it('history: project filter composes with keyset paging', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/history?project=${P1}&origin=all&limit=2` });
    const body = res.json() as { sessions: { id: string }[]; nextCursor?: string };
    expect(body.sessions).toHaveLength(2);
    expect(body.nextCursor).toBeTruthy();
    const next = await app.inject({
      method: 'GET',
      url: `/api/history?project=${P1}&origin=all&limit=2&cursor=${body.nextCursor}`,
    });
    const rest = (next.json() as { sessions: { id: string }[] }).sessions;
    expect([...body.sessions, ...rest].map((s) => s.id).sort()).toEqual(['a1', 'a2', 'h1']);
  });
});
