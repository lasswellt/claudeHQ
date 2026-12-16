import { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { AgentHandler } from '../ws/agent-handler.js';
import { createAttentionStore } from '../attention/store.js';
import { createAttentionEngine } from '../attention/engine.js';

class FakeSocket extends EventEmitter {
  send(): void {}
  ping(): void {}
  terminate(): void {}
}

const emit = (socket: FakeSocket, msg: unknown): void => {
  socket.emit('message', Buffer.from(JSON.stringify(msg)));
};

const register = (socket: FakeSocket, capabilities: string[]): void =>
  emit(socket, {
    type: 'agent:register',
    machineId: 'm1',
    version: '1',
    maxSessions: 4,
    os: 'linux',
    protocolVersion: 2,
    capabilities,
  });

const snapshot = (sessions: unknown[]): unknown => ({
  type: 'agent:sessions:snapshot',
  machineId: 'm1',
  at: Date.now(),
  sessions,
});

describe('hub session resync', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let dal: DAL;
  let handler: AgentHandler;
  let broadcasts: Array<{ type: string; session?: { id: string; status: string } }>;

  const insertRunning = (id: string, machineId = 'm1'): void => {
    dal.insertSession({ id, machineId, prompt: 'p', cwd: '/w', status: 'running' });
    // Past the 5 s start-race grace.
    db.prepare('UPDATE sessions SET created_at = created_at - 60 WHERE id = ?').run(id);
  };

  beforeEach(() => {
    app = Fastify();
    db = initDatabase(':memory:');
    dal = createDAL(db);
    dal.upsertMachine({ id: 'm1', lastSeen: 1, status: 'online', maxSessions: 4 });
    dal.upsertMachine({ id: 'm2', lastSeen: 1, status: 'online', maxSessions: 4 });
    handler = new AgentHandler(app, dal, db, '/tmp/chq-rec-test');
    broadcasts = [];
    handler.setDashboardBroadcast((m) => broadcasts.push(m as (typeof broadcasts)[number]));
    handler.setAttentionEngine(
      createAttentionEngine({ store: createAttentionStore(db), dal, broadcast: () => {} }),
    );
  });

  afterEach(async () => {
    handler.dispose();
    await app.close();
  });

  const connect = (capabilities: string[]): FakeSocket => {
    const socket = new FakeSocket();
    handler.handleConnection(socket as unknown as WebSocket);
    register(socket, capabilities);
    return socket;
  };

  it('ends a running hub session missing from the snapshot as failed and broadcasts it', () => {
    insertRunning('h-missing');
    insertRunning('h-present');
    insertRunning('h-other-machine', 'm2');
    const socket = connect(['resync']);

    emit(socket, snapshot([{ sessionId: 'h-present', state: 'running' }]));

    expect(dal.getSession('h-missing')).toMatchObject({ status: 'failed' });
    expect(dal.getSession('h-missing')?.ended_at).toBeTypeOf('number');
    expect(dal.getSession('h-missing')?.outcome_summary).toContain('Lost');
    expect(dal.getSession('h-present')?.status).toBe('running');
    expect(dal.getSession('h-other-machine')?.status).toBe('running');
    expect(broadcasts.filter((b) => b.type === 'session:updated').map((b) => b.session?.id)).toEqual([
      'h-missing',
    ]);
  });

  it('takes the exit code of a session the agent reports as exited', () => {
    insertRunning('h-ok');
    insertRunning('h-bad');
    const socket = connect(['resync']);

    emit(
      socket,
      snapshot([
        { sessionId: 'h-ok', state: 'exited', exitCode: 0 },
        { sessionId: 'h-bad', state: 'exited', exitCode: 2 },
      ]),
    );

    expect(dal.getSession('h-ok')).toMatchObject({ status: 'completed', exit_code: 0 });
    expect(dal.getSession('h-bad')).toMatchObject({ status: 'failed', exit_code: 2 });
  });

  it('does not touch sessions for agents without the resync capability', () => {
    insertRunning('h-missing');
    const socket = connect([]);

    emit(socket, snapshot([]));

    expect(dal.getSession('h-missing')?.status).toBe('running');
    expect(broadcasts.filter((b) => b.type === 'session:updated')).toHaveLength(0);
  });

  it('leaves agent_view rows and just-started sessions alone', () => {
    dal.applyAgentViewSnapshot('m1', [
      { sessionId: 'av-1', kind: 'bg', status: 'running', cwd: '/w', startedAt: 1, attachable: true },
    ]);
    dal.insertSession({ id: 'h-fresh', machineId: 'm1', prompt: 'p', cwd: '/w', status: 'running' });
    const socket = connect(['resync']);

    emit(socket, snapshot([]));

    expect(dal.getSession('av-1')?.status).toBe('running');
    expect(dal.getSession('h-fresh')?.status).toBe('running');
  });

  it('resolves open inbox items of a lost session and keeps its failed status', () => {
    insertRunning('h-missing');
    const store = createAttentionStore(db);
    const engine = createAttentionEngine({ store, dal, broadcast: () => {} });
    handler.setAttentionEngine(engine);
    engine.apply({
      sessionId: 'h-missing',
      event: { kind: 'notification', notificationType: 'idle_prompt' },
    });
    expect(store.listOpenBySession('h-missing')).toHaveLength(1);
    const socket = connect(['resync']);

    emit(socket, snapshot([]));

    expect(store.listOpenBySession('h-missing')).toHaveLength(0);
    expect(dal.getSession('h-missing')?.status).toBe('failed');
  });

  it('ignores a snapshot whose machineId differs from the registered socket', () => {
    insertRunning('h-missing');
    const socket = connect(['resync']);

    emit(socket, { ...(snapshot([]) as object), machineId: 'm2' });

    expect(dal.getSession('h-missing')?.status).toBe('running');
  });
});
