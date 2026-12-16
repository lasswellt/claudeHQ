import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { AgentHistoryContentMessage, HistoryMessage, HistorySummary } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { createAuditLogger } from '../audit-log.js';
import { ingestHistory } from '../history-dal.js';
import { applyContentChunk } from '../history-content-dal.js';
import { historyRoutes } from '../routes/history.js';

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

function summary(sessionId: string): HistorySummary {
  return {
    sessionId,
    path: `/home/u/.claude/projects/x/${sessionId}.jsonl`,
    sizeBytes: 1000,
    mtime: 1000,
    launchCwd: '/work/a',
    lastCwd: '/work/a',
    title: 'T',
    firstPrompt: 'hello',
    messageCount: 4,
    turnCount: 2,
    compactionCount: 0,
    firstMessageAt: 1000,
    lastMessageAt: 2000,
    costUsd: 0,
  };
}

function msg(over: Partial<HistoryMessage> = {}): HistoryMessage {
  return {
    uuid: 'u1',
    lineOffset: 0,
    block: 0,
    ts: 1500,
    role: 'user',
    kind: 'prompt',
    text: 'please refactor the upsertAgentView helper',
    ...over,
  };
}

function store(sessionId: string, messages: HistoryMessage[]): void {
  const chunk: AgentHistoryContentMessage = {
    type: 'agent:history:content',
    requestId: 'r1',
    machineId: 'm1',
    sessionId,
    fromOffset: 0,
    toOffset: 100,
    headHash: 'h1',
    eof: true,
    messages,
  };
  applyContentChunk(db, 'm1', chunk);
}

let db: Database.Database;
let app: FastifyInstance;

beforeEach(async () => {
  db = initDatabase(':memory:');
  ingestHistory(db, 'm1', [summary(SID), summary(SID2)]);
  const dal = createDAL(db);
  const audit = createAuditLogger(db);
  app = Fastify();
  await app.register(async (a) => {
    await historyRoutes(a, dal, db, audit);
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

describe('GET /api/sessions/:id/messages', () => {
  it('pages messages without detail and reports content state', async () => {
    store(SID, [
      msg({ uuid: 'a', lineOffset: 0, detail: 'secret detail' }),
      msg({ uuid: 'b', lineOffset: 10, text: 'second' }),
      msg({ uuid: 'c', lineOffset: 20, text: 'third' }),
    ]);

    const first = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages?limit=2` });
    const body = first.json() as {
      messages: { id: number; detail?: string }[];
      next?: number;
      contentState: string;
    };
    const second = await app.inject({
      method: 'GET',
      url: `/api/sessions/${SID}/messages?limit=2&after=${body.next}`,
    });

    expect(first.statusCode).toBe(200);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0]?.detail).toBeUndefined();
    expect(body.contentState).toBe('indexed');
    expect(body.next).toBe(body.messages[1]?.id);
    expect((second.json() as { messages: unknown[] }).messages).toHaveLength(1);
  });

  it('returns 404 for an unknown session and 400 for a bad limit', async () => {
    const missing = await app.inject({ method: 'GET', url: '/api/sessions/nope/messages' });
    const bad = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages?limit=0` });

    expect(missing.statusCode).toBe(404);
    expect(bad.statusCode).toBe(400);
  });

  it('answers with an empty list and state none for a session with no content', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages` });

    expect(res.json()).toMatchObject({ messages: [], contentState: 'none' });
  });
});

describe('GET /api/sessions/:id/messages/:mid', () => {
  it('returns one message with its detail', async () => {
    store(SID, [msg({ detail: 'full detail text' })]);
    const list = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages` });
    const id = (list.json() as { messages: { id: number }[] }).messages[0]?.id;

    const res = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages/${id}` });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { message: { detail: string } }).message.detail).toBe('full detail text');
  });

  it('returns 404 for a message of another session and 400 for a bad id', async () => {
    store(SID, [msg()]);
    const list = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages` });
    const id = (list.json() as { messages: { id: number }[] }).messages[0]?.id;

    const other = await app.inject({ method: 'GET', url: `/api/sessions/${SID2}/messages/${id}` });
    const bad = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages/abc` });

    expect(other.statusCode).toBe(404);
    expect(bad.statusCode).toBe(400);
  });
});

describe('GET /api/history/search', () => {
  it('returns one row per session with a marked snippet', async () => {
    store(SID, [
      msg({ uuid: 'a', text: 'refactor the upsertAgentView helper' }),
      msg({ uuid: 'b', lineOffset: 10, text: 'upsertAgentView again' }),
    ]);
    store(SID2, [msg({ uuid: 'c', text: 'unrelated words' })]);

    const res = await app.inject({ method: 'GET', url: '/api/history/search?q=upsertAgentView' });
    const body = res.json() as {
      sessions: { id: string; hit: { seq: number; snippet: string } }[];
    };

    expect(res.statusCode).toBe(200);
    expect(body.sessions.map((s) => s.id)).toEqual([SID]);
    expect(body.sessions[0]?.hit.snippet).toContain('\u0002');
  });

  it('returns 400 for an empty or missing query', async () => {
    const empty = await app.inject({ method: 'GET', url: '/api/history/search?q=%20' });
    const missing = await app.inject({ method: 'GET', url: '/api/history/search' });

    expect(empty.statusCode).toBe(400);
    expect(missing.statusCode).toBe(400);
  });

  it('applies the machine filter', async () => {
    store(SID, [msg({ text: 'findable words' })]);

    const hit = await app.inject({ method: 'GET', url: '/api/history/search?q=findable&machine=m1' });
    const miss = await app.inject({ method: 'GET', url: '/api/history/search?q=findable&machine=m2' });

    expect((hit.json() as { sessions: unknown[] }).sessions).toHaveLength(1);
    expect((miss.json() as { sessions: unknown[] }).sessions).toHaveLength(0);
  });

  it('rejects a non-uuid project filter', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/history/search?q=x&project=none' });

    expect(res.statusCode).toBe(400);
  });
});

describe('DELETE /api/sessions/:id/messages', () => {
  it('forgets the content, marks it pruned and audits', async () => {
    store(SID, [msg({ text: 'forgettable words' })]);

    const res = await app.inject({ method: 'DELETE', url: `/api/sessions/${SID}/messages` });
    const list = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/messages` });
    const search = await app.inject({ method: 'GET', url: '/api/history/search?q=forgettable' });
    const audited = db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.content.forget' AND entity_id = ?")
      .get(SID) as { n: number };

    expect(res.json()).toEqual({ removed: 1, contentState: 'pruned' });
    expect(list.json()).toMatchObject({ messages: [], contentState: 'pruned' });
    expect((search.json() as { sessions: unknown[] }).sessions).toHaveLength(0);
    expect(audited.n).toBe(1);
  });

  it('returns 404 for an unknown session', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/sessions/nope/messages' });

    expect(res.statusCode).toBe(404);
  });
});
