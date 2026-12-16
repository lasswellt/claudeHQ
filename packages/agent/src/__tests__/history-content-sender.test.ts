import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentHistoryContentMessage, HubHistoryAckMessage, HubHistoryWantMessage } from '@chq/shared';
import {
  HistoryContentSender,
  MAX_BUFFERED_BYTES,
  MIN_CHUNK_INTERVAL_MS,
  TERMINAL_QUIET_MS,
  type HistoryContentSenderDeps,
  type KnownTranscript,
} from '../history-content-sender.js';
import type { ContentChunk } from '../history-worker.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const PATH_A = '/home/u/.claude/projects/p/11111111-1111-4111-8111-111111111111.jsonl';

function want(over: Partial<HubHistoryWantMessage> = {}): HubHistoryWantMessage {
  return { type: 'hub:history:want', requestId: 'r1', sessionId: SESSION, path: PATH_A, fromOffset: 0, reset: false, ...over };
}
function ack(offset: number, over: Partial<HubHistoryAckMessage> = {}): HubHistoryAckMessage {
  return { type: 'hub:history:ack', requestId: 'r1', sessionId: SESSION, offset, ...over };
}
function chunk(toOffset: number, eof: boolean): ContentChunk {
  return { messages: [], toOffset, headHash: 'h'.repeat(8), eof };
}

interface Harness {
  sender: HistoryContentSender;
  sent: AgentHistoryContentMessage[];
  reads: number[];
  buffered: { value: number };
  known: { value: KnownTranscript | undefined };
  chunks: ContentChunk[];
}

function harness(overrides: Partial<HistoryContentSenderDeps> = {}): Harness {
  const sent: AgentHistoryContentMessage[] = [];
  const reads: number[] = [];
  const buffered = { value: 0 };
  const known: { value: KnownTranscript | undefined } = { value: { path: PATH_A } };
  const chunks: ContentChunk[] = [];
  const sender = new HistoryContentSender({
    machineId: 'm1',
    lookup: () => known.value,
    read: async (_p, from) => {
      reads.push(from);
      const next = chunks.shift();
      if (!next) throw new Error('no chunk queued');
      return next;
    },
    send: (m) => {
      sent.push(m);
      return true;
    },
    bufferedAmount: () => buffered.value,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ...overrides,
  });
  return { sender, sent, reads, buffered, known, chunks };
}

describe('HistoryContentSender', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('sends one chunk for a want, then waits for the ack before the next', async () => {
    const h = harness();
    h.chunks.push(chunk(100, false), chunk(200, true));

    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sent.map((m) => [m.fromOffset, m.toOffset, m.eof])).toEqual([[0, 100, false]]);

    await vi.advanceTimersByTimeAsync(5000);
    expect(h.sent).toHaveLength(1); // no ack, no second chunk

    h.sender.handleAck(ack(100));
    await vi.advanceTimersByTimeAsync(MIN_CHUNK_INTERVAL_MS);
    expect(h.sent.map((m) => [m.fromOffset, m.toOffset, m.eof])).toEqual([
      [0, 100, false],
      [100, 200, true],
    ]);
    expect(h.sent[1]?.requestId).toBe('r1');
  });

  it('resumes from the hub offset in the ack, not its own', async () => {
    const h = harness();
    h.chunks.push(chunk(100, false), chunk(150, true));
    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(0);

    h.sender.handleAck(ack(40));
    await vi.advanceTimersByTimeAsync(MIN_CHUNK_INTERVAL_MS);

    expect(h.reads).toEqual([0, 40]);
  });

  it('ignores an ack for another request', async () => {
    const h = harness();
    h.chunks.push(chunk(100, false), chunk(200, true));
    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(0);

    h.sender.handleAck(ack(100, { requestId: 'other' }));
    await vi.advanceTimersByTimeAsync(5000);

    expect(h.sent).toHaveLength(1);
  });

  it('starts at offset 0 on reset', async () => {
    const h = harness();
    h.chunks.push(chunk(10, true));
    h.sender.handleWant(want({ fromOffset: 500, reset: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads).toEqual([0]);
  });

  it('never sends content for sdk-cli sessions; answers with an empty final chunk', async () => {
    const h = harness();
    h.known.value = { path: PATH_A, entrypoint: 'sdk-cli' };
    h.sender.handleWant(want({ fromOffset: 7 }));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.reads).toEqual([]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ messages: [], eof: true, fromOffset: 7, toOffset: 7 });
  });

  it('refuses a path the agent did not index', async () => {
    const h = harness();
    h.sender.handleWant(want({ path: '/etc/passwd' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.reads).toEqual([]);
    expect(h.sent[0]).toMatchObject({ messages: [], eof: true });
  });

  it('pauses for 2 s after terminal output', async () => {
    const h = harness();
    h.chunks.push(chunk(10, true));
    h.sender.noteTerminalActivity();

    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(TERMINAL_QUIET_MS - 1);
    expect(h.sent).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(1);
  });

  it('waits while the socket buffer is at or above 256 KiB', async () => {
    const h = harness();
    h.chunks.push(chunk(10, true));
    h.buffered.value = MAX_BUFFERED_BYTES;

    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent).toHaveLength(0);

    h.buffered.value = MAX_BUFFERED_BYTES - 1;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.sent).toHaveLength(1);
  });

  it('never sends more than 4 chunks a second', async () => {
    const h = harness();
    h.chunks.push(chunk(1, false), chunk(2, false), chunk(3, true));
    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(0);
    h.sender.handleAck(ack(1));
    await vi.advanceTimersByTimeAsync(MIN_CHUNK_INTERVAL_MS - 1);
    expect(h.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(2);
  });

  it('a new want replaces the one in flight; cancel drops it', async () => {
    const h = harness();
    h.chunks.push(chunk(10, false), chunk(20, true));
    h.sender.handleWant(want());
    await vi.advanceTimersByTimeAsync(0);

    h.sender.cancel();
    h.sender.handleAck(ack(10));
    await vi.advanceTimersByTimeAsync(5000);

    expect(h.sent).toHaveLength(1);
  });

  it('reports a read failure and stops without sending', async () => {
    const onError = vi.fn();
    const h = harness({ onError });
    h.sender.handleWant(want()); // nothing queued: read throws
    await vi.advanceTimersByTimeAsync(0);

    expect(h.sent).toHaveLength(0);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), SESSION);
  });
});
