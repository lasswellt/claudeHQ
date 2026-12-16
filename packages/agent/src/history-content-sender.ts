import type {
  AgentHistoryContentMessage,
  HubHistoryAckMessage,
  HubHistoryWantMessage,
} from '@chq/shared';
import type { ContentChunk } from './history-worker.js';

/** Hold off while the socket still has this many bytes queued. */
export const MAX_BUFFERED_BYTES = 256 * 1024;
/** At most 4 chunks a second. */
export const MIN_CHUNK_INTERVAL_MS = 250;
/** Content sync stays quiet this long after any terminal traffic. */
export const TERMINAL_QUIET_MS = 2000;
/** Poll period while waiting on the socket buffer. */
const BUFFER_POLL_MS = 100;
/** Sessions started by `-p` / the SDK never have their content shipped (spec decision). */
const EXCLUDED_ENTRYPOINT = 'sdk-cli';

/** What the agent knows about a transcript it indexed. */
export interface KnownTranscript {
  path: string;
  entrypoint?: string;
}

export interface HistoryContentSenderDeps {
  /** The indexed transcript for a session; undefined when this agent never indexed it. */
  lookup: (sessionId: string) => KnownTranscript | undefined;
  read: (path: string, fromOffset: number) => Promise<ContentChunk>;
  /** @returns false when the message could not be sent (socket not connected) */
  send: (msg: AgentHistoryContentMessage) => boolean;
  bufferedAmount: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  machineId: string;
  onError?: (err: unknown, sessionId: string) => void;
}

interface Job {
  requestId: string;
  sessionId: string;
  path: string;
  offset: number;
  /** Set once a chunk is out; the next one waits for the hub's ack. */
  awaitingAck: boolean;
}

/**
 * Answers `hub:history:want` one chunk at a time. After each chunk it waits for
 * `hub:history:ack` (which carries the hub's authoritative offset) before
 * reading the next, and it yields to terminal traffic, socket backpressure and
 * a 4 chunks/s ceiling before every send.
 */
export class HistoryContentSender {
  private job: Job | null = null;
  private lastTerminalAt = Number.NEGATIVE_INFINITY;
  private lastSendAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: HistoryContentSenderDeps) {}

  /** Call whenever an attach or PTY stream wrote output or input. */
  noteTerminalActivity(): void {
    this.lastTerminalAt = this.deps.now();
  }

  /** Forget any in-flight request (connection lost); the hub requeues on its own timeout. */
  cancel(): void {
    this.job = null;
  }

  /** A new want replaces whatever was in flight: the hub keeps one outstanding per machine. */
  handleWant(msg: HubHistoryWantMessage): void {
    const known = this.deps.lookup(msg.sessionId);
    if (!known || known.path !== msg.path || known.entrypoint === EXCLUDED_ENTRYPOINT) {
      // Answer with an empty final chunk so the hub's queue moves on instead of timing out.
      this.job = null;
      this.deps.send(this.emptyChunk(msg));
      return;
    }
    const job: Job = {
      requestId: msg.requestId,
      sessionId: msg.sessionId,
      path: known.path,
      offset: msg.reset ? 0 : msg.fromOffset,
      awaitingAck: false,
    };
    this.job = job;
    void this.sendNext(job);
  }

  /** Continue from the hub's stored offset once it acknowledged the last chunk. */
  handleAck(msg: HubHistoryAckMessage): void {
    const job = this.job;
    if (!job || !job.awaitingAck || job.requestId !== msg.requestId || job.sessionId !== msg.sessionId) return;
    job.offset = msg.offset;
    job.awaitingAck = false;
    void this.sendNext(job);
  }

  private emptyChunk(msg: HubHistoryWantMessage): AgentHistoryContentMessage {
    return {
      type: 'agent:history:content',
      requestId: msg.requestId,
      machineId: this.deps.machineId,
      sessionId: msg.sessionId,
      fromOffset: msg.fromOffset,
      toOffset: msg.fromOffset,
      headHash: '',
      eof: true,
      messages: [],
    };
  }

  private async sendNext(job: Job): Promise<void> {
    try {
      await this.waitForTurn(job);
      if (this.job !== job) return;
      const fromOffset = job.offset;
      const chunk = await this.deps.read(job.path, fromOffset);
      if (this.job !== job) return;
      // Terminal traffic may have started while reading.
      await this.waitForTurn(job);
      if (this.job !== job) return;
      const sent = this.deps.send({
        type: 'agent:history:content',
        requestId: job.requestId,
        machineId: this.deps.machineId,
        sessionId: job.sessionId,
        fromOffset,
        toOffset: chunk.toOffset,
        headHash: chunk.headHash,
        eof: chunk.eof,
        messages: chunk.messages,
      });
      this.lastSendAt = this.deps.now();
      if (!sent) {
        this.job = null;
        return;
      }
      // After the final chunk the hub still acks; nothing more to send, so the job ends here.
      if (chunk.eof) this.job = null;
      else job.awaitingAck = true;
    } catch (err) {
      if (this.job === job) this.job = null;
      this.deps.onError?.(err, job.sessionId);
    }
  }

  /** Resolves when terminal traffic is quiet, the socket has drained and the rate limit allows a send. */
  private async waitForTurn(job: Job): Promise<void> {
    for (;;) {
      if (this.job !== job) return;
      const now = this.deps.now();
      const quietWait = this.lastTerminalAt + TERMINAL_QUIET_MS - now;
      const rateWait = this.lastSendAt + MIN_CHUNK_INTERVAL_MS - now;
      const wait = Math.max(quietWait, rateWait);
      if (wait > 0) {
        await this.deps.sleep(wait);
        continue;
      }
      if (this.deps.bufferedAmount() >= MAX_BUFFERED_BYTES) {
        await this.deps.sleep(BUFFER_POLL_MS);
        continue;
      }
      return;
    }
  }
}
