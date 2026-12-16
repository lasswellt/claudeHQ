import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { createEnrollmentCode, redeemEnrollmentCode, revokeMachine } from '../machine-auth.js';
import { AgentHandler } from '../ws/agent-handler.js';

class FakeSocket extends EventEmitter {
  sent: string[] = [];
  closed: { code: number; reason?: string } | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {}
  terminate(): void {}
  close(code: number, reason?: string): void {
    this.closed = { code, reason };
  }
}

const emit = (socket: FakeSocket, msg: Record<string, unknown>): void => {
  socket.emit('message', Buffer.from(JSON.stringify(msg)));
};
const register = (socket: FakeSocket, machineId: string): void =>
  emit(socket, { type: 'agent:register', machineId, version: '1', maxSessions: 2, os: 'linux' });

describe('agent socket machine binding', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let handler: AgentHandler;

  const connect = (boundMachineId?: string): FakeSocket => {
    const socket = new FakeSocket();
    handler.handleConnection(socket as unknown as WebSocket, { boundMachineId });
    return socket;
  };
  const enrol = (machineId: string): void => {
    const { code } = createEnrollmentCode(db, machineId);
    expect(redeemEnrollmentCode(db, code, machineId)).not.toBeNull();
  };
  const lastAuth = (id: string): string | null =>
    (db.prepare('SELECT last_auth FROM machines WHERE id = ?').get(id) as { last_auth: string | null })
      .last_auth;

  beforeEach(() => {
    vi.useFakeTimers();
    app = Fastify();
    db = initDatabase(':memory:');
    handler = new AgentHandler(app, createDAL(db), db, '/tmp/chq-rec-test');
  });

  afterEach(async () => {
    handler.dispose();
    vi.useRealTimers();
    await app.close();
  });

  it('lets a bound socket register its own machine and records last_auth=enrolled', () => {
    enrol('m1');
    const socket = connect('m1');
    register(socket, 'm1');
    expect(socket.closed).toBeNull();
    expect(handler.getConnectedAgentIds()).toEqual(['m1']);
    expect(lastAuth('m1')).toBe('enrolled');
  });

  it('closes 4403 when a bound socket registers another machine', () => {
    enrol('m1');
    const socket = connect('m1');
    register(socket, 'm2');
    expect(socket.closed?.code).toBe(4403);
    expect(handler.getConnectedAgentIds()).toEqual([]);
  });

  it('closes 4403 when a bound socket sends another machine id after registering', () => {
    enrol('m1');
    const socket = connect('m1');
    register(socket, 'm1');
    emit(socket, { type: 'agent:heartbeat', machineId: 'm2', activeSessions: 0, cpuPercent: 1, memPercent: 1 });
    expect(socket.closed?.code).toBe(4403);
  });

  it('closes 4403 when a legacy socket registers a machine with active credentials', () => {
    enrol('m1');
    const socket = connect();
    register(socket, 'm1');
    expect(socket.closed?.code).toBe(4403);
    expect(handler.getConnectedAgentIds()).toEqual([]);
  });

  it('lets a legacy socket register an un-enrolled machine and records last_auth=shared', () => {
    const socket = connect();
    register(socket, 'legacy1');
    expect(socket.closed).toBeNull();
    expect(lastAuth('legacy1')).toBe('shared');
  });

  it('lets a legacy socket register again after credentials were revoked', () => {
    enrol('m1');
    revokeMachine(db, 'm1');
    const socket = connect();
    register(socket, 'm1');
    expect(socket.closed).toBeNull();
  });

  it('closes a legacy socket that switches to another machine id mid-connection', () => {
    const socket = connect();
    register(socket, 'legacy1');
    emit(socket, { type: 'agent:heartbeat', machineId: 'other', activeSessions: 0, cpuPercent: 1, memPercent: 1 });
    expect(socket.closed?.code).toBe(4403);
  });

  it('disconnect() closes the live socket with the given code and reports absence', () => {
    enrol('m1');
    const socket = connect('m1');
    register(socket, 'm1');
    expect(handler.disconnect('m1', 4401)).toBe(true);
    expect(socket.closed?.code).toBe(4401);
    expect(handler.disconnect('nobody', 4401)).toBe(false);
  });
});
