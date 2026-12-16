import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hubConfigSchema } from '@chq/shared';
import { createServer } from '../server.js';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { createAuditLogger, type AuditLogger } from '../audit-log.js';
import { machineAuthRoutes } from '../routes/machine-auth.js';
import { resolveMachineAuth } from '../machine-auth.js';

describe('machine auth routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let audit: AuditLogger;

  beforeEach(async () => {
    db = initDatabase(':memory:');
    audit = createAuditLogger(db);
    app = Fastify();
    await machineAuthRoutes(app, db, audit);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const seedMachine = (id: string, lastAuth: string | null, ageSeconds: number): void => {
    db.prepare(
      "INSERT INTO machines (id, last_seen, status, last_auth) VALUES (?, ?, 'online', ?)",
    ).run(id, Math.floor(Date.now() / 1000) - ageSeconds, lastAuth);
  };

  const issueCode = async (machineId?: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/enrollment-codes',
      payload: { machineId },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { code: string }).code;
  };

  const enroll = (code: string, machineId: string) =>
    app.inject({ method: 'POST', url: '/api/enroll', payload: { code, machineId } });

  it('creates a formatted code and exchanges it once for working tokens', async () => {
    const code = await issueCode();
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/);

    const res = await enroll(code.toLowerCase(), 'devbox');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { machineId: string; agentToken: string; hookToken: string };
    expect(body.machineId).toBe('devbox');
    expect(resolveMachineAuth(db, 'agent', body.agentToken, {})).toEqual({ machineId: 'devbox' });
    expect(resolveMachineAuth(db, 'hook', body.hookToken, {})).toEqual({ machineId: 'devbox' });

    expect((await enroll(code, 'devbox')).statusCode).toBe(401);
  });

  it('answers failures uniformly: 400 for bad shape, 401 for bad code or mismatched binding', async () => {
    const bad = await enroll('NOPE-NOPE-NO', 'devbox');
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toEqual({ error: 'Unauthorized' });

    const bound = await issueCode('devbox');
    expect((await enroll(bound, 'other')).statusCode).toBe(401);

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/enroll',
      payload: { code: 1 },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: 'Invalid request' });
  });

  it('rejects an invalid machineId when creating a code', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/enrollment-codes',
      payload: { machineId: 'a b' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('lists credentials without secrets and revokes them', async () => {
    await enroll(await issueCode(), 'devbox');

    const list = await app.inject({ method: 'GET', url: '/api/machines/devbox/credentials' });
    const creds = (list.json() as { credentials: Record<string, unknown>[] }).credentials;
    expect(creds.map((c) => c.kind).sort()).toEqual(['agent', 'hook']);
    expect(creds.every((c) => typeof c.prefix === 'string' && c.revokedAt === null)).toBe(true);
    expect(JSON.stringify(creds)).not.toContain('token_hash');

    const del = await app.inject({ method: 'DELETE', url: '/api/machines/devbox/credentials' });
    expect(del.json()).toEqual({ revoked: 2 });
    const after = (
      await app.inject({ method: 'GET', url: '/api/machines/devbox/credentials' })
    ).json() as {
      credentials: { revokedAt: number | null }[];
    };
    expect(after.credentials.every((c) => c.revokedAt !== null)).toBe(true);
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/machines/devbox/credentials' })).statusCode,
    ).toBe(404);
  });

  it('refuses turning shared tokens off while a recently seen machine uses them, unless forced', async () => {
    seedMachine('old', 'shared', 30 * 24 * 3600);
    seedMachine('live', 'shared', 60);
    seedMachine('enrolled', 'enrolled', 60);

    const get = await app.inject({ method: 'GET', url: '/api/settings/auth' });
    expect(get.json()).toMatchObject({
      sharedTokens: true,
      machinesOnShared: 1,
      machineIdsOnShared: ['live'],
    });

    const refused = await app.inject({
      method: 'PUT',
      url: '/api/settings/auth',
      payload: { sharedTokens: false },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ machinesOnShared: 1 });
    expect((await app.inject({ method: 'GET', url: '/api/settings/auth' })).json()).toMatchObject({
      sharedTokens: true,
    });

    const forced = await app.inject({
      method: 'PUT',
      url: '/api/settings/auth',
      payload: { sharedTokens: false, force: true },
    });
    expect(forced.statusCode).toBe(200);
    expect(forced.json()).toMatchObject({ sharedTokens: false });

    const on = await app.inject({
      method: 'PUT',
      url: '/api/settings/auth',
      payload: { sharedTokens: true },
    });
    expect(on.json()).toMatchObject({ sharedTokens: true });
  });

  it('turns shared tokens off without force when no recent machine uses them', async () => {
    seedMachine('old', 'shared', 30 * 24 * 3600);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/auth',
      payload: { sharedTokens: false },
    });
    expect(res.statusCode).toBe(200);
  });

  it('audits every action', async () => {
    const code = await issueCode();
    await enroll('WRONG-CODE', 'devbox');
    await enroll(code, 'devbox');
    await app.inject({ method: 'DELETE', url: '/api/machines/devbox/credentials' });
    await app.inject({
      method: 'PUT',
      url: '/api/settings/auth',
      payload: { sharedTokens: false },
    });

    const actions = audit.list({ limit: 50 }).map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'enrollment_code.create',
        'enroll.failed',
        'machine.enroll',
        'machine.credentials_revoke',
        'settings.shared_tokens',
      ]),
    );
    const all = JSON.stringify(audit.list({ limit: 50 }));
    expect(all).not.toContain('chqa_');
    expect(all).not.toContain(code);
  });
});

describe('on the real server', () => {
  let dir = '';
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function build(): ReturnType<typeof createServer> {
    vi.stubEnv('CHQ_DASHBOARD_TOKEN', 'dash-token');
    vi.stubEnv('CHQ_SESSION_SECRET', 'secret');
    vi.stubEnv('CHQ_AGENT_TOKEN', 'agent-token');
    vi.stubEnv('CHQ_HOOK_TOKEN', 'hook-token');
    dir = mkdtempSync(path.join(tmpdir(), 'chq-enroll-'));
    const cfg = hubConfigSchema.parse({
      databasePath: path.join(dir, 'db', 'chq.db'),
      recordingsPath: path.join(dir, 'rec'),
      logLevel: 'fatal',
      featuresContainers: false,
      featuresGithub: false,
      featuresScheduler: false,
    });
    return createServer(cfg);
  }

  it('keeps code creation behind the cookie, exempts /api/enroll, and limits it to 10/min', async () => {
    const app = await build();
    expect(
      (await app.inject({ method: 'POST', url: '/api/enrollment-codes', payload: {} })).statusCode,
    ).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: 'dash-token' },
    });
    const raw = login.headers['set-cookie'];
    const cookie = ((Array.isArray(raw) ? raw[0] : raw) ?? '').split(';')[0] ?? '';
    const created = await app.inject({
      method: 'POST',
      url: '/api/enrollment-codes',
      headers: { cookie },
      payload: {},
    });
    const { code } = created.json() as { code: string };

    const ok = await app.inject({
      method: 'POST',
      url: '/api/enroll',
      payload: { code, machineId: 'devbox' },
    });
    expect(ok.statusCode).toBe(200);

    const codes: number[] = [];
    for (let i = 0; i < 10; i++) {
      codes.push(
        (
          await app.inject({
            method: 'POST',
            url: '/api/enroll',
            payload: { code: 'x', machineId: 'm' },
          })
        ).statusCode,
      );
    }
    expect(codes.slice(0, 9).every((c) => c === 401)).toBe(true);
    expect(codes[9]).toBe(429);
    await app.close();
  }, 30000);
});
