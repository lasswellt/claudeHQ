import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HubToAgentMessage } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { createAuditLogger } from '../audit-log.js';
import { applySnapshot, setProjectRoots } from '../projects-dal.js';
import { projectRoutes } from '../routes/projects.js';
import { sessionRoutes } from '../routes/sessions.js';
import type { AgentHandler } from '../ws/agent-handler.js';

interface Fake {
  sent: { machineId: string; msg: HubToAgentMessage }[];
  connected: string[];
  capable: string[];
  bgEvents: EventEmitter;
  sendToAgent(machineId: string, msg: HubToAgentMessage): boolean;
  getConnectedAgentIds(): string[];
  hasCapability(machineId: string, cap: string): boolean;
}

describe('projects routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let fake: Fake;
  let projectId: string;

  beforeEach(async () => {
    db = initDatabase(':memory:');
    const dal = createDAL(db);
    const audit = createAuditLogger(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 4 });
    dal.upsertMachine({ id: 'm2', lastSeen: 1, status: 'online', maxSessions: 4 });
    setProjectRoots(db, 'm1', ['/home/u/code']);
    applySnapshot(
      db,
      'm1',
      [
        {
          key: 'git:example.com/a/app',
          name: 'app',
          path: '/home/u/code/app',
          isGit: true,
          worktrees: [{ path: '/home/u/code/app-wt', branch: 'feat' }],
          lastUsedAt: 500,
        },
        {
          key: 'git:example.com/a/old',
          name: 'old',
          path: '/home/u/code/old',
          isGit: true,
          worktrees: [],
          lastUsedAt: 100,
        },
      ],
      1000,
    );
    projectId = (db.prepare("SELECT id FROM projects WHERE name = 'app'").get() as { id: string })
      .id;
    fake = {
      sent: [],
      connected: ['m1', 'm2'],
      capable: ['m1'],
      bgEvents: new EventEmitter(),
      sendToAgent(machineId, msg) {
        fake.sent.push({ machineId, msg });
        if (msg.type === 'hub:bg:start') {
          queueMicrotask(() =>
            fake.bgEvents.emit('bg', {
              type: 'agent:bg:started',
              requestId: msg.requestId,
              sessionId: 's1',
            }),
          );
        }
        return true;
      },
      getConnectedAgentIds: () => fake.connected,
      hasCapability: (id, cap) => cap === 'projects' && fake.capable.includes(id),
    };
    app = Fastify();
    await app.register(async (a) => {
      await projectRoutes(a, db, fake as unknown as AgentHandler, audit);
      await sessionRoutes(a, dal, fake as unknown as AgentHandler, audit, db);
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('lists projects by most recent use, with machines', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/projects' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      projects: { name: string; locations: { path: string; kind: string; missing: boolean }[] }[];
      machines: { machineId: string; projectRoots: string[]; capable: boolean }[];
    };
    expect(body.projects.map((p) => p.name)).toEqual(['app', 'old']);
    expect(body.projects[0]?.locations.map((l) => l.path).sort()).toEqual([
      '/home/u/code/app',
      '/home/u/code/app-wt',
    ]);
    expect(body.machines).toEqual([
      { machineId: 'm1', projectRoots: ['/home/u/code'], capable: true },
      { machineId: 'm2', projectRoots: [], capable: false },
    ]);
  });

  describe('stats and detail', () => {
    const insert = (
      id: string,
      o: {
        project?: string | null;
        status?: string;
        kind?: string | null;
        claude?: string | null;
        entrypoint?: string | null;
        at?: number;
        messages?: number | null;
      },
    ): void => {
      db.prepare(
        `INSERT INTO sessions (id, machine_id, prompt, cwd, status, created_at, project_id, kind, claude_session_id, entrypoint, sort_at, message_count)
         VALUES (?, 'm1', 'p', '/home/u/code/app', ?, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        o.status ?? 'completed',
        o.project === undefined ? projectId : o.project,
        o.kind ?? null,
        o.claude === undefined ? `c-${id}` : o.claude,
        o.entrypoint ?? null,
        o.at ?? 10,
        o.messages === undefined ? 3 : o.messages,
      );
    };
    const attention = (id: string, sessionId: string, resolved: number | null = null): void => {
      db.prepare(
        `INSERT INTO attention_items (id, session_id, machine_id, state, reason, summary, created_at, resolved_at)
         VALUES (?, ?, 'm1', 'idle', ?, 's', 1, ?)`,
      ).run(id, sessionId, `r-${id}`, resolved);
    };

    it('counts live, waiting (excluding terminals and resolved), sessions and last activity per project', async () => {
      insert('a', { status: 'running', at: 30 });
      insert('b', { status: 'completed', at: 20 });
      insert('t', { status: 'running', kind: 'terminal', at: 40 });
      insert('x', { project: null, status: 'running', at: 99 });
      attention('i1', 'a');
      attention('i2', 'a');
      attention('i3', 'b', 5);
      attention('i4', 't');
      attention('i5', 'x');
      const res = await app.inject({ method: 'GET', url: '/api/projects' });
      const body = res.json() as { projects: { name: string; stats: Record<string, number> }[] };
      const app1 = body.projects.find((p) => p.name === 'app');
      const old = body.projects.find((p) => p.name === 'old');
      expect(app1?.stats).toEqual({
        liveCount: 2,
        waitingCount: 2,
        sessionCount: 3,
        lastActivityAt: 40,
      });
      expect(old?.stats).toEqual({ liveCount: 0, waitingCount: 0, sessionCount: 0 });
    });

    it('GET /api/projects/:id returns the project with its last resumable session', async () => {
      insert('old-ok', { status: 'completed', at: 10 });
      insert('new-ok', { status: 'failed', at: 20 });
      insert('sdk', { status: 'completed', entrypoint: 'sdk-cli', at: 50 });
      insert('running', { status: 'running', at: 60 });
      insert('noclaude', { status: 'completed', claude: null, at: 70 });
      insert('term', { status: 'completed', kind: 'terminal', at: 80 });
      // Zero-turn ghost row with no scanned transcript: the agent would refuse it.
      insert('ghost', { status: 'completed', messages: null, at: 90 });
      const res = await app.inject({ method: 'GET', url: `/api/projects/${projectId}` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        project: {
          id: string;
          name: string;
          lastSessionId?: string;
          stats: { sessionCount: number };
        };
        machines: { machineId: string }[];
      };
      expect(body.project.id).toBe(projectId);
      expect(body.project.name).toBe('app');
      expect(body.project.lastSessionId).toBe('new-ok');
      expect(body.project.stats.sessionCount).toBe(7);
      expect(body.machines.map((m) => m.machineId)).toEqual(['m1', 'm2']);
    });

    it('omits lastSessionId when nothing is resumable; 404 for unknown or hidden', async () => {
      insert('running', { status: 'running' });
      const ok = await app.inject({ method: 'GET', url: `/api/projects/${projectId}` });
      expect((ok.json() as { project: Record<string, unknown> }).project).not.toHaveProperty(
        'lastSessionId',
      );
      expect((await app.inject({ method: 'GET', url: '/api/projects/nope' })).statusCode).toBe(404);
      db.prepare('UPDATE projects SET hidden = 1 WHERE id = ?').run(projectId);
      expect(
        (await app.inject({ method: 'GET', url: `/api/projects/${projectId}` })).statusCode,
      ).toBe(404);
    });
  });

  it('refresh messages only capable connected agents', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/projects/refresh' });
    expect(res.statusCode).toBe(204);
    expect(fake.sent).toEqual([{ machineId: 'm1', msg: { type: 'hub:projects:refresh' } }]);
  });

  it('bg start with projectId + known path uses it as cwd', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/machines/m1/bg-sessions',
      payload: { prompt: 'hi', projectId, path: '/home/u/code/app-wt' },
    });
    expect(res.statusCode).toBe(201);
    const start = fake.sent.find((s) => s.msg.type === 'hub:bg:start')?.msg as { cwd: string };
    expect(start.cwd).toBe('/home/u/code/app-wt');
  });

  it('rejects a path that is not a location of the project, or a missing one', async () => {
    const other = await app.inject({
      method: 'POST',
      url: '/api/machines/m1/bg-sessions',
      payload: { prompt: 'hi', projectId, path: '/home/u/code/old' },
    });
    expect(other.statusCode).toBe(400);
    db.prepare(
      "UPDATE project_locations SET missing_since = 1 WHERE path = '/home/u/code/app'",
    ).run();
    const missing = await app.inject({
      method: 'POST',
      url: '/api/machines/m1/bg-sessions',
      payload: { prompt: 'hi', projectId, path: '/home/u/code/app' },
    });
    expect(missing.statusCode).toBe(400);
    expect(fake.sent).toHaveLength(0);
  });

  it('keeps the free cwd form and rejects incomplete bodies', async () => {
    const free = await app.inject({
      method: 'POST',
      url: '/api/machines/m1/bg-sessions',
      payload: { prompt: 'hi', cwd: '/tmp/x' },
    });
    expect(free.statusCode).toBe(201);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/machines/m1/bg-sessions',
      payload: { prompt: 'hi', projectId },
    });
    expect(bad.statusCode).toBe(400);
  });
});
