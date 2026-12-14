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
    projectId = (db.prepare("SELECT id FROM projects WHERE name = 'app'").get() as { id: string }).id;
    fake = {
      sent: [],
      connected: ['m1', 'm2'],
      capable: ['m1'],
      bgEvents: new EventEmitter(),
      sendToAgent(machineId, msg) {
        fake.sent.push({ machineId, msg });
        if (msg.type === 'hub:bg:start') {
          queueMicrotask(() =>
            fake.bgEvents.emit('bg', { type: 'agent:bg:started', requestId: msg.requestId, sessionId: 's1' }),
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
    db.prepare("UPDATE project_locations SET missing_since = 1 WHERE path = '/home/u/code/app'").run();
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
