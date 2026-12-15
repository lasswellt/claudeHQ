import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AttentionResolvedMessage } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { registerAuth, signSession } from '../auth.js';
import { createAttentionEngine, type AttentionMessage } from '../attention/engine.js';
import { createAttentionStore } from '../attention/store.js';
import { attentionRoutes } from '../routes/attention.js';
import { createAttentionNotifier } from '../attention/engine.js';
import type { NotificationEvent } from '../notifications.js';

const SECRET = 'test-secret';
const SID = '11111111-1111-4111-8111-111111111111';

describe('attention routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let sent: AttentionMessage[];
  let cookie: string;
  let engine: ReturnType<typeof createAttentionEngine>;

  beforeEach(async () => {
    db = initDatabase(':memory:');
    const dal = createDAL(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 2 });
    dal.insertSession({ id: SID, machineId: 'm1', prompt: 'fix the bug', cwd: '/work/x' });
    db.prepare("UPDATE sessions SET source = 'agent_view', kind = 'background', attachable = 1, display_name = 'bg one' WHERE id = ?").run(SID);
    sent = [];
    engine = createAttentionEngine({
      store: createAttentionStore(db),
      dal,
      broadcast: (m) => sent.push(m),
    });
    app = Fastify();
    await registerAuth(app, { dashboardToken: 'tok', sessionSecret: SECRET });
    await attentionRoutes(app, db, engine);
    await app.ready();
    cookie = `chq_session=${signSession(SECRET, Date.now() + 100000)}`;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const get = (url: string, withCookie = true) =>
    app.inject({ method: 'GET', url, headers: withCookie ? { cookie } : {} });

  it('401 without cookie', async () => {
    expect((await get('/api/attention', false)).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/api/attention/x/resolve' });
    expect(res.statusCode).toBe(401);
  });

  it('lists open items with session context', async () => {
    engine.apply({ sessionId: SID, event: { kind: 'stop', lastAssistantMessage: 'Which one?' } });
    const res = await get('/api/attention?state=open');
    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sessionId: SID,
      reason: 'stop_question',
      session: { name: 'bg one', prompt: 'fix the bug', cwd: '/work/x', machineId: 'm1', kind: 'background', isBackground: true },
    });
  });

  it('validates and bounds limit', async () => {
    expect((await get('/api/attention?limit=0')).statusCode).toBe(400);
    expect((await get('/api/attention?limit=201')).statusCode).toBe(400);
    expect((await get('/api/attention?state=bogus')).statusCode).toBe(400);
    expect((await get('/api/attention?limit=200')).statusCode).toBe(200);
  });

  it('resolve broadcasts, moves item to resolved list, then 409 and 404', async () => {
    const { upserted } = engine.apply({ sessionId: SID, event: { kind: 'stop', lastAssistantMessage: 'Done.' } });
    const id = upserted!.id;
    sent.length = 0;

    const res = await app.inject({ method: 'POST', url: `/api/attention/${id}/resolve`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().item).toMatchObject({ id, resolution: 'dismissed' });
    expect(sent).toEqual([{ type: 'attention:resolved', id, resolution: 'dismissed' } satisfies AttentionResolvedMessage]);

    expect((await get('/api/attention?state=open')).json().items).toHaveLength(0);
    expect((await get('/api/attention?state=resolved')).json().items.map((i: { id: string }) => i.id)).toEqual([id]);

    const again = await app.inject({ method: 'POST', url: `/api/attention/${id}/resolve`, headers: { cookie } });
    expect(again.statusCode).toBe(409);
    const missing = await app.inject({ method: 'POST', url: '/api/attention/nope/resolve', headers: { cookie } });
    expect(missing.statusCode).toBe(404);
  });

  describe('approval and activity context', () => {
    const insertApproval = (id: string, status: string, createdAt: number, heldReason: string | null): void => {
      db.prepare(
        `INSERT INTO approval_requests
         (id, session_id, machine_id, request_type, source, tool_name, tool_input, risk_level, status,
          timeout_seconds, timeout_action, timeout_at, held_reason, created_at)
         VALUES (?, ?, 'm1', 'permission', 'hook', 'Bash', ?, 'high', ?, 300, 'deny', 9999999999, ?, ?)`,
      ).run(id, SID, `{"command":"rm ${id}"}`, status, heldReason, createdAt);
    };

    it('attaches the newest pending approval and session activity to awaiting_approval items', async () => {
      insertApproval('ap-old', 'pending', 100, null);
      insertApproval('ap-new', 'pending', 200, 'Matches rule: destructive');
      insertApproval('ap-done', 'approved', 300, 'ignored');
      engine.apply({ sessionId: SID, event: { kind: 'notification', notificationType: 'permission_prompt' } });
      db.prepare('UPDATE sessions SET last_activity_at = 1234 WHERE id = ?').run(SID);

      const { items } = (await get('/api/attention?state=open')).json();
      expect(items).toHaveLength(1);
      expect(items[0].state).toBe('awaiting_approval');
      expect(items[0].approval).toEqual({
        id: 'ap-new',
        toolName: 'Bash',
        toolInput: '{"command":"rm ap-new"}',
        riskLevel: 'high',
        heldReason: 'Matches rule: destructive',
      });
      expect(items[0].session).toMatchObject({ source: 'agent_view', lastActivityAt: 1234 });
    });

    it('approval is null without a pending row and for other states', async () => {
      insertApproval('ap-done', 'approved', 300, null);
      engine.apply({ sessionId: SID, event: { kind: 'notification', notificationType: 'permission_prompt' } });
      let { items } = (await get('/api/attention?state=open')).json();
      expect(items[0].approval).toBeNull();

      insertApproval('ap-pend', 'pending', 400, null);
      engine.apply({ sessionId: SID, event: { kind: 'stop', lastAssistantMessage: 'Which one?' } });
      items = (await get('/api/attention?state=open')).json().items;
      expect(items[0].state).not.toBe('awaiting_approval');
      expect(items[0].approval).toBeNull();
    });
  });

  describe('project context and filter', () => {
    const SID2 = '22222222-2222-4222-8222-222222222222';
    const PID = '33333333-3333-4333-8333-333333333333';

    beforeEach(() => {
      db.prepare("INSERT INTO projects (id, name) VALUES (?, 'Acme API')").run(PID);
      const dal = createDAL(db);
      dal.insertSession({ id: SID2, machineId: 'm1', prompt: 'other', cwd: '/work/y' });
      db.prepare('UPDATE sessions SET project_id = ? WHERE id = ?').run(PID, SID);
      engine.apply({ sessionId: SID, event: { kind: 'stop', lastAssistantMessage: 'Which one?' } });
      engine.apply({ sessionId: SID2, event: { kind: 'stop', lastAssistantMessage: 'Which two?' } });
    });

    it('adds projectId and projectName for linked sessions and omits them otherwise', async () => {
      const { items } = (await get('/api/attention')).json();
      const linked = items.find((i: { sessionId: string }) => i.sessionId === SID);
      const unlinked = items.find((i: { sessionId: string }) => i.sessionId === SID2);
      expect(linked.session).toMatchObject({ projectId: PID, projectName: 'Acme API' });
      expect(unlinked.session).not.toHaveProperty('projectId');
      expect(unlinked.session).not.toHaveProperty('projectName');
    });

    it('filters by project id and by none', async () => {
      const ids = async (q: string): Promise<string[]> =>
        (await get(`/api/attention?${q}`)).json().items.map((i: { sessionId: string }) => i.sessionId);
      expect(await ids(`project=${PID}`)).toEqual([SID]);
      expect(await ids('project=none')).toEqual([SID2]);
      expect(await ids('project=44444444-4444-4444-8444-444444444444')).toEqual([]);
      expect((await ids('')).sort()).toEqual([SID, SID2].sort());
    });

    it('applies the project filter to resolved items too', async () => {
      const { items } = (await get(`/api/attention?project=${PID}`)).json();
      await app.inject({ method: 'POST', url: `/api/attention/${items[0].id}/resolve`, headers: { cookie } });
      const resolved = (await get(`/api/attention?state=resolved&project=${PID}`)).json().items;
      expect(resolved).toHaveLength(1);
      expect((await get('/api/attention?state=resolved&project=none')).json().items).toHaveLength(0);
    });

    it('rejects an empty project filter', async () => {
      expect((await get('/api/attention?project=')).statusCode).toBe(400);
    });

    it('notification label is display_name, else project name, else cwd basename', async () => {
      const dal = createDAL(db);
      const events: NotificationEvent[] = [];
      const notify = createAttentionNotifier({
        dal,
        dispatch: async (e) => {
          events.push(e);
        },
        projectName: (id) => (db.prepare('SELECT name FROM projects WHERE id = ?').get(id) as { name: string } | undefined)?.name,
      });
      const item = (sessionId: string): Parameters<typeof notify>[0]['item'] => ({
        id: 'a1',
        sessionId,
        machineId: 'm1',
        state: 'awaiting_reply',
        reason: 'stop_question',
        summary: 'Which?',
        waitingFor: null,
        autoContinueCount: 0,
        createdAt: 1,
      });
      notify({ item: item(SID) });
      expect(events[0]!.data?.['sessionName']).toBe('bg one');
      db.prepare('UPDATE sessions SET display_name = NULL WHERE id = ?').run(SID);
      notify({ item: item(SID) });
      expect(events[1]!.data?.['sessionName']).toBe('Acme API');
      notify({ item: item(SID2) });
      expect(events[2]!.data?.['sessionName']).toBe('y');
    });
  });
});
