import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type Database from 'better-sqlite3';
import type { HistorySummary } from '@chq/shared';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { AgentHandler } from '../ws/agent-handler.js';
import { computeHistoryWants, ingestHistory } from '../history-dal.js';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const M = 'm1';

class FakeSocket extends EventEmitter {
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {}
  terminate(): void {}
  close(): void {}
  wants(): Array<Record<string, unknown>> {
    return this.parsed().filter((m) => m.type === 'hub:history:want');
  }
  acks(): Array<Record<string, unknown>> {
    return this.parsed().filter((m) => m.type === 'hub:history:ack');
  }
  private parsed(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function summary(over: Partial<HistorySummary> = {}): HistorySummary {
  return {
    sessionId: S1,
    path: '/home/u/.claude/projects/x/a.jsonl',
    sizeBytes: 500,
    mtime: 1000,
    launchCwd: '/work/a',
    lastCwd: '/work/a',
    title: 'T',
    messageCount: 2,
    turnCount: 1,
    compactionCount: 0,
    firstMessageAt: 1000,
    lastMessageAt: 2000,
    headHash: 'h1',
    ...over,
  } as HistorySummary;
}

function send(socket: FakeSocket, msg: Record<string, unknown>): void {
  socket.emit('message', Buffer.from(JSON.stringify(msg)));
}

function register(socket: FakeSocket, capabilities: string[]): void {
  send(socket, {
    type: 'agent:register',
    machineId: M,
    version: '1',
    maxSessions: 2,
    os: 'linux',
    capabilities,
  });
}

function index(socket: FakeSocket, sessions: HistorySummary[]): void {
  send(socket, { type: 'agent:history:index', machineId: M, at: 1, full: true, sessions });
}

function content(requestId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'agent:history:content',
    requestId,
    machineId: M,
    sessionId: S1,
    fromOffset: 0,
    toOffset: 500,
    headHash: 'h1',
    eof: true,
    messages: [
      { uuid: 'u1', lineOffset: 0, block: 0, role: 'user', kind: 'prompt', text: 'hello' },
    ],
    ...over,
  };
}

describe('history content scheduler', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let handler: AgentHandler;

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

  function connect(opts: { enrolled: boolean; capabilities?: string[] }): FakeSocket {
    const socket = new FakeSocket();
    handler.handleConnection(
      socket as unknown as WebSocket,
      opts.enrolled ? { boundMachineId: M } : {},
    );
    register(socket, opts.capabilities ?? ['history-content']);
    return socket;
  }

  it('sends a want for an enrolled, capable agent after the index', () => {
    const socket = connect({ enrolled: true });
    index(socket, [summary()]);
    expect(socket.wants()).toEqual([
      expect.objectContaining({ sessionId: S1, fromOffset: 0, reset: false, path: summary().path }),
    ]);
  });

  it('sends nothing to a shared-token socket', () => {
    const socket = connect({ enrolled: false });
    index(socket, [summary()]);
    expect(socket.wants()).toEqual([]);
  });

  it('sends nothing to an agent without the history-content capability', () => {
    const socket = connect({ enrolled: true, capabilities: [] });
    index(socket, [summary()]);
    expect(socket.wants()).toEqual([]);
  });

  it('keeps one want in flight and sends the next after the previous finishes', () => {
    const socket = connect({ enrolled: true });
    index(socket, [summary(), summary({ sessionId: S2, path: '/b.jsonl' })]);
    expect(socket.wants()).toHaveLength(1);

    send(socket, content(socket.wants()[0]!.requestId as string));
    expect(socket.acks()).toEqual([expect.objectContaining({ sessionId: S1, offset: 500 })]);
    expect(socket.wants()).toHaveLength(2);
    expect(socket.wants()[1]).toMatchObject({ sessionId: S2 });
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?').get(S1),
    ).toEqual({ n: 1 });
  });

  it('keeps the want in flight across a non-final chunk', () => {
    const socket = connect({ enrolled: true });
    index(socket, [summary(), summary({ sessionId: S2, path: '/b.jsonl' })]);
    const requestId = socket.wants()[0]!.requestId as string;

    send(socket, content(requestId, { toOffset: 200, eof: false }));

    expect(socket.acks()).toEqual([expect.objectContaining({ offset: 200 })]);
    expect(socket.wants()).toHaveLength(1);
  });

  it('requeues a want after 30 s without a chunk', () => {
    const socket = connect({ enrolled: true });
    index(socket, [summary()]);
    const first = socket.wants()[0]!.requestId;

    vi.advanceTimersByTime(30_000);

    expect(socket.wants()).toHaveLength(2);
    expect(socket.wants()[1]!.requestId).not.toBe(first);
  });

  it('ignores content whose requestId matches no want', () => {
    const socket = connect({ enrolled: true });
    index(socket, [summary()]);
    send(socket, content('forged'));
    expect(socket.acks()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_messages').get()).toEqual({ n: 0 });
  });
});

describe('computeHistoryWants', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = initDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
  });

  function ingest(s: HistorySummary): void {
    ingestHistory(db, M, [s]);
  }

  it('wants a never-pulled file from offset 0', () => {
    const s = summary();
    ingest(s);
    expect(computeHistoryWants(db, M, [s])).toEqual([
      { sessionId: S1, path: s.path, fromOffset: 0, reset: false },
    ]);
  });

  it('wants only the unread tail when the file grew', () => {
    const s = summary({ sizeBytes: 900 });
    ingest(s);
    db.prepare("UPDATE session_transcripts SET indexed_offset = 500, head_hash = 'h1'").run();
    expect(computeHistoryWants(db, M, [s])).toEqual([
      { sessionId: S1, path: s.path, fromOffset: 500, reset: false },
    ]);
  });

  it('wants nothing when fully indexed', () => {
    const s = summary({ sizeBytes: 500 });
    ingest(s);
    db.prepare("UPDATE session_transcripts SET indexed_offset = 500, head_hash = 'h1'").run();
    expect(computeHistoryWants(db, M, [s])).toEqual([]);
  });

  it('wants a reset from 0 when the head hash changed', () => {
    const s = summary({ sizeBytes: 500, headHash: 'h2' });
    ingest(s);
    db.prepare("UPDATE session_transcripts SET indexed_offset = 500, head_hash = 'h1'").run();
    expect(computeHistoryWants(db, M, [s])).toEqual([
      { sessionId: S1, path: s.path, fromOffset: 0, reset: true },
    ]);
  });

  it('skips sdk-cli sessions', () => {
    const s = summary({ entrypoint: 'sdk-cli' });
    ingest(s);
    expect(computeHistoryWants(db, M, [s])).toEqual([]);
  });
});
