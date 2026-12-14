import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubToAgentMessage } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { createAuditLogger } from '../audit-log.js';
import { resumeRoutes } from '../routes/resume.js';
import type { AgentHandler } from '../ws/agent-handler.js';

const DONE = '11111111-1111-4111-8111-111111111111';
const LIVE = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';

interface Fake {
  sent: HubToAgentMessage[];
  connected: string[];
  capable: boolean;
  bgEvents: EventEmitter;
  reply?: (msg: HubToAgentMessage) => void;
  sendToAgent(machineId: string, msg: HubToAgentMessage): boolean;
  getConnectedAgentIds(): string[];
  hasCapability(machineId: string, cap: string): boolean;
}

describe('resume routes', () => {
  let app: FastifyInstance;
  let dal: DAL;
  let fake: Fake;
  let auditCount: () => number;

  beforeEach(async () => {
    const db = initDatabase(':memory:');
    dal = createDAL(db);
    const audit = createAuditLogger(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 4 });
    dal.insertSession({ id: DONE, machineId: 'm1', prompt: 'p', cwd: '/w', status: 'completed' });
    dal.insertSession({ id: LIVE, machineId: 'm1', prompt: 'p', cwd: '/w', status: 'running' });
    fake = {
      sent: [],
      connected: ['m1'],
      capable: true,
      bgEvents: new EventEmitter(),
      sendToAgent(_m, msg) {
        fake.sent.push(msg);
        fake.reply?.(msg);
        return true;
      },
      getConnectedAgentIds: () => fake.connected,
      hasCapability: () => fake.capable,
    };
    auditCount = () => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.resume'").get() as { n: number }).n;
    app = Fastify();
    await app.register(async (a) => {
      await resumeRoutes(a, dal, fake as unknown as AgentHandler, audit);
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  const post = (payload: unknown, id = DONE) =>
    app.inject({ method: 'POST', url: `/api/sessions/${id}/resume`, payload: payload as object });
  const answer = (extra: Record<string, unknown>) => {
    fake.reply = (msg) => {
      if (msg.type !== 'hub:bg:resume') return;
      fake.bgEvents.emit('bg', { type: 'agent:bg:resumed', requestId: msg.requestId, sessionId: msg.sessionId, ...extra });
    };
  };

  it('resume-check reports readiness', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${DONE}/resume-check` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ canResume: true, live: false, machineOnline: true, agentCapable: true });
    expect(typeof res.json().permissionNote).toBe('string');
    const live = await app.inject({ method: 'GET', url: `/api/sessions/${LIVE}/resume-check` });
    expect(live.json().live).toBe(true);
  });

  it('resume-check explains an old agent and an offline machine', async () => {
    fake.capable = false;
    let res = await app.inject({ method: 'GET', url: `/api/sessions/${DONE}/resume-check` });
    expect(res.json()).toMatchObject({ canResume: false, agentCapable: false });
    expect(res.json().reason).toMatch(/too old/);
    fake.connected = [];
    res = await app.inject({ method: 'GET', url: `/api/sessions/${DONE}/resume-check` });
    expect(res.json()).toMatchObject({ canResume: false, machineOnline: false });
  });

  it('404 for unknown session, 400 for a bad body', async () => {
    expect((await post({ prompt: 'x' }, '99999999-9999-4999-8999-999999999999')).statusCode).toBe(404);
    expect((await post({ prompt: '' })).statusCode).toBe(400);
  });

  it('409 agent too old without the resume capability', async () => {
    fake.capable = false;
    const res = await post({ prompt: 'go' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/agent too old/);
    expect(fake.sent).toHaveLength(0);
  });

  it('409 when offline', async () => {
    fake.connected = [];
    expect((await post({ prompt: 'go' })).statusCode).toBe(409);
  });

  it('live and not fork -> open, nothing sent', async () => {
    const res = await post({ prompt: 'go' }, LIVE);
    expect(res.json()).toEqual({ action: 'open', sessionId: LIVE });
    expect(fake.sent).toHaveLength(0);
  });

  it('resumes: sends hub:bg:resume and returns the result id', async () => {
    answer({ ok: true, resultSessionId: NEW, forked: true });
    const res = await post({ prompt: 'go', fork: true }, LIVE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sessionId: NEW, forked: true });
    expect(fake.sent[0]).toMatchObject({ type: 'hub:bg:resume', fork: true, prompt: 'go', permissionMode: 'manual' });
    expect(fake.bgEvents.listenerCount('bg')).toBe(0);
    expect(auditCount()).toBe(1);
  });

  it('falls back to the original id when the agent gives none', async () => {
    answer({ ok: true, forked: false });
    const res = await post({ prompt: 'go' });
    expect(res.json()).toEqual({ sessionId: DONE, forked: false });
  });

  it('409 with the agent code on refusal', async () => {
    answer({ ok: false, forked: false, code: 'cwd_missing', error: 'gone' });
    const res = await post({ prompt: 'go' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'gone', code: 'cwd_missing' });
  });

  it('409 for a second resume while one is in flight, then 504 on timeout', async () => {
    vi.useFakeTimers();
    const first = post({ prompt: 'go' });
    await vi.advanceTimersByTimeAsync(10);
    const secondP = post({ prompt: 'again' });
    await vi.advanceTimersByTimeAsync(10);
    const second = await secondP;
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toMatch(/already in progress/);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await first).statusCode).toBe(504);
    expect(fake.bgEvents.listenerCount('bg')).toBe(0);
    expect(auditCount()).toBe(2);
  });
});
