import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { MIN_AGENT_PROTOCOL, PROTOCOL_VERSION } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL, type DAL } from '../dal.js';
import { AgentHandler } from '../ws/agent-handler.js';

class FakeSocket extends EventEmitter {
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {}
  terminate(): void {}
}

const register = (socket: FakeSocket, extra: Record<string, unknown> = {}): void => {
  socket.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'agent:register',
        machineId: 'm1',
        version: '1.2.3',
        maxSessions: 2,
        os: 'linux',
        ...extra,
      }),
    ),
  );
};

const heartbeat = (socket: FakeSocket): void => {
  socket.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'agent:heartbeat',
        machineId: 'm1',
        activeSessions: 1,
        cpuPercent: 12,
        memPercent: 34,
      }),
    ),
  );
};

describe('agent version tracking', () => {
  let app: FastifyInstance;
  let dal: DAL;
  let handler: AgentHandler;
  let socket: FakeSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    app = Fastify();
    app.decorate('recordHealthData', () => undefined);
    dal = createDAL(initDatabase(':memory:'));
    handler = new AgentHandler(app, dal, initDatabase(':memory:'), '/tmp/chq-rec-test');
    socket = new FakeSocket();
    handler.handleConnection(socket as unknown as WebSocket);
  });

  afterEach(async () => {
    handler.dispose();
    vi.useRealTimers();
    await app.close();
  });

  it('stores the agent version, build, arch, protocol and capabilities', () => {
    register(socket, {
      protocolVersion: PROTOCOL_VERSION,
      buildId: 'abc123',
      arch: 'arm64',
      capabilities: ['resume'],
    });

    expect(dal.getMachine('m1')?.meta).toMatchObject({
      version: '1.2.3',
      buildId: 'abc123',
      arch: 'arm64',
      protocolVersion: PROTOCOL_VERSION,
      capabilities: ['resume'],
      outdated: false,
    });
  });

  it('keeps those facts across heartbeats while recording load', () => {
    register(socket, { protocolVersion: PROTOCOL_VERSION, buildId: 'abc123', arch: 'arm64' });
    heartbeat(socket);

    const meta = dal.getMachine('m1')?.meta as unknown as Record<string, unknown>;
    expect(meta).toMatchObject({ version: '1.2.3', buildId: 'abc123', arch: 'arm64', cpuPercent: 12 });
  });

  it('flags an agent with no protocol as outdated and sends no welcome', () => {
    register(socket);

    const meta = dal.getMachine('m1')?.meta as unknown as Record<string, unknown>;
    expect(meta.protocolVersion).toBe(1);
    expect(meta.outdated).toBe(true);
    expect(socket.sent).toHaveLength(0);
  });

  it('welcomes a current agent with the hub protocol', () => {
    register(socket, { protocolVersion: PROTOCOL_VERSION });

    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      expect.objectContaining({
        type: 'hub:welcome',
        protocolVersion: PROTOCOL_VERSION,
        minAgentProtocol: MIN_AGENT_PROTOCOL,
      }),
    ]);
  });

  it('sendToAgentIfCapable reports offline, unsupported and sent', () => {
    const msg = { type: 'hub:ping' } as never;
    expect(handler.sendToAgentIfCapable('m1', 'resume', msg)).toBe('offline');

    register(socket, { protocolVersion: PROTOCOL_VERSION, capabilities: ['history'] });
    socket.sent.length = 0;
    expect(handler.sendToAgentIfCapable('m1', 'resume', msg)).toBe('unsupported');
    expect(socket.sent).toHaveLength(0);

    expect(handler.sendToAgentIfCapable('m1', 'history', msg)).toBe('sent');
    expect(socket.sent).toHaveLength(1);
  });
});
