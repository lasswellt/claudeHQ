import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { WebSocket } from 'ws';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { createAuditLogger } from '../audit-log.js';
import { AgentHandler } from '../ws/agent-handler.js';
import { resumeRoutes } from '../routes/resume.js';

// End-to-end through the real AgentHandler: the agent's agent:bg:resumed reply must
// reach the resume route. Before this test it fell into the handler's default case and
// every dashboard resume timed out after 30 s.

const SID = '11111111-1111-4111-8111-111111111111';

class FakeSocket extends EventEmitter {
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  ping(): void {}
  terminate(): void {}
}

describe('resume reply wiring through AgentHandler', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let handler: AgentHandler;
  let socket: FakeSocket;

  const agentSays = (msg: Record<string, unknown>): void => {
    socket.emit('message', Buffer.from(JSON.stringify(msg)));
  };

  beforeEach(async () => {
    db = initDatabase(':memory:');
    const dal = createDAL(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 2 });
    dal.insertSession({ id: SID, machineId: 'm1', prompt: 'p', cwd: '/w', status: 'completed' });
    app = Fastify();
    handler = new AgentHandler(app, dal, db, '/tmp/rec');
    await resumeRoutes(app, dal, handler, createAuditLogger(db));
    await app.ready();
    socket = new FakeSocket();
    handler.handleConnection(socket as unknown as WebSocket);
    agentSays({
      type: 'agent:register',
      machineId: 'm1',
      version: '1',
      maxSessions: 2,
      os: 'linux',
      capabilities: ['resume'],
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const answerResume = (extra: Record<string, unknown>): void => {
    const timer = setInterval(() => {
      const req = socket.sent.find((m) => m.type === 'hub:bg:resume');
      if (!req) return;
      clearInterval(timer);
      agentSays({
        type: 'agent:bg:resumed',
        requestId: req.requestId,
        sessionId: req.sessionId,
        ...extra,
      });
    }, 5);
  };

  it('returns 200 when the agent confirms the resume', async () => {
    answerResume({ ok: true, forked: false, resultSessionId: SID });
    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${SID}/resume`,
      payload: { prompt: 'go' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sessionId: SID, forked: false });
  });

  it('returns 409 with the agent code when the agent refuses', async () => {
    answerResume({ ok: false, forked: false, code: 'no_transcript', error: 'no transcript' });
    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${SID}/resume`,
      payload: { prompt: 'go' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'no_transcript' });
  });
});
