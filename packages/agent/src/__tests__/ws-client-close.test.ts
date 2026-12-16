import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sockets, makeFake } = vi.hoisted(() => {
  const list: EventEmitter[] = [];
  return {
    sockets: list,
    makeFake: (Base: new () => EventEmitter) =>
      class FakeWebSocket extends Base {
        constructor() {
          super();
          list.push(this);
        }
        send(): void {}
        close(): void {}
      },
  };
});

vi.mock('ws', () => {
  return { default: makeFake(EventEmitter) };
});

import { WsClient, explainAuthClose } from '../ws-client.js';

function makeClient(log: (line: string) => void): WsClient {
  return new WsClient({
    url: 'ws://hub.test:7700',
    machineId: 'm1',
    version: '0.1.0',
    maxSessions: 1,
    os: 'linux-x64',
    log,
    onMessage: () => {},
  });
}

describe('WsClient auth close codes', () => {
  beforeEach(() => {
    sockets.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('explains 4403 and waits the maximum backoff before reconnecting', () => {
    const lines: string[] = [];
    const client = makeClient((l) => lines.push(l));
    const refused = vi.fn();
    client.on('authRefused', refused);
    client.connect();

    sockets[0]!.emit('close', 4403, Buffer.from('machine mismatch'));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/revoked/);
    expect(lines[0]).toMatch(/machine mismatch/);
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ code: 4403 }));
    vi.advanceTimersByTime(29999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    client.destroy();
  });

  it('explains 4401 and backs off at the maximum even on the first attempt', () => {
    const lines: string[] = [];
    const client = makeClient((l) => lines.push(l));
    client.connect();

    sockets[0]!.emit('close', 4401, Buffer.from(''));

    expect(lines[0]).toMatch(/credentials/);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(1);
    client.destroy();
  });

  it('keeps the fast backoff and stays silent for an ordinary close', () => {
    const lines: string[] = [];
    const client = makeClient((l) => lines.push(l));
    client.connect();

    sockets[0]!.emit('close', 1006, Buffer.from(''));

    expect(lines).toHaveLength(0);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    client.destroy();
  });

  it('explainAuthClose returns undefined for non-auth codes', () => {
    expect(explainAuthClose(1000, '')).toBeUndefined();
  });
});
