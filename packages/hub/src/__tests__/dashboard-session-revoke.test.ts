import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { hubConfigSchema } from '@chq/shared';
import { createServer } from '../server.js';
import { initDatabase } from '../db.js';
import { cleanupAuthRecords } from '../retention.js';

const TOKEN = 'dash-token';
const DAY = 24 * 60 * 60;

describe('revoking a dashboard sign-in closes its sockets', () => {
  let app: Awaited<ReturnType<typeof createServer>>;
  let dir: string;

  beforeEach(async () => {
    vi.stubEnv('CHQ_DASHBOARD_TOKEN', TOKEN);
    vi.stubEnv('CHQ_SESSION_SECRET', 'secret');
    dir = mkdtempSync(path.join(tmpdir(), 'chq-revoke-'));
    app = await createServer(
      hubConfigSchema.parse({
        databasePath: path.join(dir, 'db', 'chq.db'),
        recordingsPath: path.join(dir, 'rec'),
        logLevel: 'fatal',
      }),
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const login = async (): Promise<string> => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { token: TOKEN } });
    return String(res.headers['set-cookie']).split(';')[0] ?? '';
  };

  const sessionIds = async (cookie: string): Promise<{ id: string; current: boolean }[]> =>
    (
      (await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { cookie } })).json() as {
        sessions: { id: string; current: boolean }[];
      }
    ).sessions;

  const openSocket = async (cookie: string): Promise<{ closed: Promise<number> }> => {
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/dashboard`, { headers: { cookie } } as never);
    const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    return { closed };
  };

  const within = (p: Promise<number>, ms: number): Promise<number | 'open'> =>
    Promise.race([p, new Promise<'open'>((r) => setTimeout(() => r('open'), ms))]);

  it('DELETE /api/auth/sessions/:id closes that sign-in sockets with 4401 and leaves others open', async () => {
    const a = await login();
    const b = await login();
    const sockA = await openSocket(a);
    const sockB = await openSocket(b);
    const idA = (await sessionIds(b)).find((s) => !s.current && s.id)?.id as string;

    const res = await app.inject({ method: 'DELETE', url: `/api/auth/sessions/${idA}`, headers: { cookie: b } });

    expect(res.statusCode).toBe(200);
    expect(await within(sockA.closed, 2000)).toBe(4401);
    expect(await within(sockB.closed, 200)).toBe('open');
  });

  it('logout closes its sockets', async () => {
    const a = await login();
    const sock = await openSocket(a);

    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: a } });

    expect(await within(sock.closed, 2000)).toBe(4401);
  });

  it('logout-all closes every socket, or all but the current one with keepCurrent', async () => {
    const a = await login();
    const b = await login();
    const sockA = await openSocket(a);
    const sockB = await openSocket(b);

    await app.inject({
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: { cookie: b },
      payload: { keepCurrent: true },
    });

    expect(await within(sockA.closed, 2000)).toBe(4401);
    expect(await within(sockB.closed, 200)).toBe('open');

    await app.inject({ method: 'POST', url: '/api/auth/logout-all', headers: { cookie: b }, payload: {} });
    expect(await within(sockB.closed, 2000)).toBe(4401);
  });
});

describe('cleanupAuthRecords', () => {
  let db: Database.Database;
  const now = 10_000_000;

  beforeEach(() => {
    db = initDatabase(':memory:');
  });
  afterEach(() => db.close());

  const addSession = (id: string, expiresAt: number, revokedAt: number | null): void => {
    db.prepare(
      'INSERT INTO dashboard_sessions (id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run(id, `h-${id}`, expiresAt, revokedAt);
  };
  const ids = (table: string, col: string): string[] =>
    (db.prepare(`SELECT ${col} AS v FROM ${table} ORDER BY ${col}`).all() as { v: string }[]).map((r) => r.v);

  it('deletes revoked and expired sign-ins older than 30 days, keeps recent and live ones', () => {
    addSession('live', now + DAY, null);
    addSession('recently-revoked', now + DAY, now - DAY);
    addSession('old-revoked', now + DAY, now - 31 * DAY);
    addSession('old-expired', now - 31 * DAY, null);
    addSession('recently-expired', now - DAY, null);

    const result = cleanupAuthRecords(db, 30, now);

    expect(result.sessions).toBe(2);
    expect(ids('dashboard_sessions', 'id')).toEqual(['live', 'recently-expired', 'recently-revoked']);
  });

  it('deletes used and expired enrolment codes older than 30 days', () => {
    const insert = db.prepare(
      'INSERT INTO enrollment_codes (code_hash, created_at, expires_at, used_at) VALUES (?, 1, ?, ?)',
    );
    insert.run('unused-live', now + 600, null);
    insert.run('old-used', now + 600, now - 31 * DAY);
    insert.run('recent-used', now + 600, now - DAY);
    insert.run('old-expired', now - 31 * DAY, null);
    insert.run('recent-expired', now - DAY, null);

    const result = cleanupAuthRecords(db, 30, now);

    expect(result.codes).toBe(2);
    expect(ids('enrollment_codes', 'code_hash')).toEqual(['recent-expired', 'recent-used', 'unused-live']);
  });
});
