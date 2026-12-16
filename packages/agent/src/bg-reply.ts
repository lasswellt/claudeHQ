import type { AttachOptions } from './attach-pool.js';

/** The slice of AttachPool that BgReplier needs (AttachPool satisfies it). */
export interface ReplyPool {
  has(sessionId: string): boolean;
  attach(sessionId: string, opts: AttachOptions): void;
  write(sessionId: string, input: string): boolean;
  detach(sessionId: string): boolean;
  on(event: 'output' | 'detached', listener: (sessionId: string) => void): unknown;
  off(event: 'output' | 'detached', listener: (sessionId: string) => void): unknown;
}

export interface BgReplierDeps {
  pool: ReplyPool;
  attachOpts: () => AttachOptions;
  /** Used only when attaching fails: `claude --resume --bg` (forks a copy). */
  fallback: (sessionId: string, text: string) => Promise<{ forkedSessionId?: string }>;
  quietMs?: number;
  maxWaitMs?: number;
  detachAfterMs?: number;
  /** Pause between the text and the Enter key; see buildReplyBody. */
  submitDelayMs?: number;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * Keystrokes that type `text` into the prompt, without submitting it. Multi-line text is
 * sent as a bracketed paste so embedded newlines do not submit early; a paste terminator
 * inside the text is stripped. The Enter key (SUBMIT_KEY) must follow as a separate write:
 * Claude Code treats one burst of text plus CR as a paste and leaves the CR in the input.
 */
export function buildReplyBody(text: string): string {
  let body = text.replace(/\r\n?/g, '\n');
  for (let prev = ''; prev !== body; ) {
    prev = body;
    body = body.split(PASTE_END).join('').split(PASTE_START).join('');
  }
  return body.includes('\n') ? `${PASTE_START}${body}${PASTE_END}` : body;
}

export const SUBMIT_KEY = '\r';

/**
 * Replies to a background session through its attach PTY, so the same session
 * continues. Attaches on demand (auto-detaching after a quiet period); forks only
 * when attaching fails.
 */
export class BgReplier {
  private readonly auto = new Map<string, NodeJS.Timeout | null>();
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly detachAfterMs: number;
  private readonly submitDelayMs: number;

  constructor(private readonly deps: BgReplierDeps) {
    this.quietMs = deps.quietMs ?? 1500;
    this.maxWaitMs = deps.maxWaitMs ?? 15_000;
    this.detachAfterMs = deps.detachAfterMs ?? 30_000;
    this.submitDelayMs = deps.submitDelayMs ?? 150;
    deps.pool.on('detached', (id) => this.forget(id));
  }

  /** @returns forkedSessionId only when the fallback forked a copy */
  async reply(sessionId: string, text: string): Promise<{ forkedSessionId?: string }> {
    const { pool } = this.deps;
    if (pool.has(sessionId)) {
      if (await this.submit(sessionId, text)) {
        if (this.auto.has(sessionId)) this.armDetach(sessionId);
        return {};
      }
      return this.deps.fallback(sessionId, text);
    }
    let ready = false;
    try {
      pool.attach(sessionId, this.deps.attachOpts());
      this.auto.set(sessionId, null);
      ready = await this.waitUntilQuiet(sessionId);
      if (ready && (await this.submit(sessionId, text))) {
        if (this.auto.has(sessionId)) this.armDetach(sessionId);
        return {};
      }
    } catch {
      ready = false;
    }
    this.releaseAuto(sessionId, true);
    return this.deps.fallback(sessionId, text);
  }

  /** Types the text, pauses, then presses Enter as its own write so it is not read as part of a paste. */
  private async submit(sessionId: string, text: string): Promise<boolean> {
    const { pool } = this.deps;
    if (!pool.write(sessionId, buildReplyBody(text))) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, this.submitDelayMs));
    return pool.write(sessionId, SUBMIT_KEY);
  }

  /** The dashboard attached the session: stop managing it so it is never auto-detached. */
  release(sessionId: string): void {
    this.releaseAuto(sessionId, false);
  }

  dispose(): void {
    for (const t of this.auto.values()) if (t) clearTimeout(t);
    this.auto.clear();
  }

  private forget(sessionId: string): void {
    const t = this.auto.get(sessionId);
    if (t) clearTimeout(t);
    this.auto.delete(sessionId);
  }

  private releaseAuto(sessionId: string, detach: boolean): void {
    const ours = this.auto.has(sessionId);
    this.forget(sessionId);
    if (detach && ours) this.deps.pool.detach(sessionId);
  }

  private armDetach(sessionId: string): void {
    const prev = this.auto.get(sessionId);
    if (prev) clearTimeout(prev);
    this.auto.set(
      sessionId,
      setTimeout(() => this.releaseAuto(sessionId, true), this.detachAfterMs),
    );
  }

  /** Resolves true once the attach PTY produced output and then stayed quiet; false on detach or timeout without output. */
  private waitUntilQuiet(sessionId: string): Promise<boolean> {
    const { pool } = this.deps;
    return new Promise((resolve) => {
      let sawOutput = false;
      let quiet: NodeJS.Timeout | undefined;
      const finish = (ok: boolean): void => {
        clearTimeout(quiet);
        clearTimeout(cap);
        pool.off('output', onOutput);
        pool.off('detached', onDetached);
        resolve(ok);
      };
      const onOutput = (id: string): void => {
        if (id !== sessionId) return;
        sawOutput = true;
        clearTimeout(quiet);
        quiet = setTimeout(() => finish(true), this.quietMs);
      };
      const onDetached = (id: string): void => {
        if (id === sessionId) finish(false);
      };
      const cap = setTimeout(() => finish(sawOutput), this.maxWaitMs);
      pool.on('output', onOutput);
      pool.on('detached', onDetached);
    });
  }
}
