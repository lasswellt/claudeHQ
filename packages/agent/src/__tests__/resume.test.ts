import { describe, it, expect } from 'vitest';
import {
  resumeSession,
  LIVE_TRANSCRIPT_WINDOW_MS,
  type ResumeDeps,
  type SessionPidFile,
} from '../resume.js';
import type { AgentViewSession } from '../agent-view.js';

const SID = '123e4567-e89b-42d3-a456-426614174000';
const FORK_ID = 'abcdef01-1111-4222-8333-444444444444';
const ROOT = '/work';
const CWD = '/work/proj';
const FILE = `/home/u/.claude/projects/-work-proj/${SID}.jsonl`;
const NOW = 1_800_000_000_000;
const LIVE_PID = 4242;
const DEAD_PID = 9999;

function listed(o: Partial<AgentViewSession> & { sessionId: string }): AgentViewSession {
  return { cwd: CWD, kind: 'background', startedAt: 0, status: 'starting', ...o };
}

interface Harness {
  deps: ResumeDeps;
  calls: Array<{ args: string[]; cwd: string }>;
}

function harness(
  o: {
    sessions?: AgentViewSession[] | Error;
    afterRun?: AgentViewSession[];
    pidFiles?: SessionPidFile[];
    transcript?: string | null;
    launchCwd?: string | null;
    dirs?: string[];
    root?: string;
    mtime?: number | null;
    stdout?: string | Error;
    runGate?: Promise<void>;
  } = {},
): Harness {
  const calls: Harness['calls'] = [];
  let ran = false;
  const deps: ResumeDeps = {
    projectRoot: 'root' in o ? o.root : ROOT,
    runCli: async (args, cwd) => {
      calls.push({ args, cwd });
      if (o.runGate) await o.runGate;
      ran = true;
      if (o.stdout instanceof Error) throw o.stdout;
      return o.stdout ?? 'backgrounded · 123e4567\n';
    },
    listSessions: async () => {
      if (ran && o.afterRun) return o.afterRun;
      if (o.sessions instanceof Error) throw o.sessions;
      return o.sessions ?? [];
    },
    readSessionFiles: async () => o.pidFiles ?? [],
    findTranscript: async () => ('transcript' in o ? (o.transcript ?? null) : FILE),
    readLaunchCwd: async () => ('launchCwd' in o ? (o.launchCwd ?? null) : CWD),
    mtimeMs: async () => ('mtime' in o ? (o.mtime ?? null) : NOW - 3_600_000),
    dirExists: async (d) => (o.dirs ?? [CWD]).includes(d),
    isAlive: (pid) => pid === LIVE_PID,
    now: () => NOW,
  };
  return { deps, calls };
}

const req = { sessionId: SID, fork: false, prompt: 'carry on', permissionMode: 'manual' as const };

describe('resumeSession: continue a dormant session', () => {
  it('runs claude --resume <uuid> --bg --permission-mode manual -- <prompt> in the launch cwd', async () => {
    const h = harness({
      sessions: [listed({ sessionId: SID, state: 'done' })],
      pidFiles: [{ pid: DEAD_PID, sessionId: SID }],
    });
    const res = await resumeSession(req, h.deps);
    expect(res).toEqual({ ok: true, forked: false, resultSessionId: SID });
    expect(h.calls).toEqual([
      {
        args: ['--resume', SID, '--bg', '--permission-mode', 'manual', '--', 'carry on'],
        cwd: CWD,
      },
    ]);
  });

  it('passes the full lowercase uuid and omits the permission flag when not requested', async () => {
    const h = harness();
    const res = await resumeSession(
      { sessionId: SID.toUpperCase(), fork: false, prompt: '-p not a flag' },
      h.deps,
    );
    expect(res.ok).toBe(true);
    expect(h.calls[0]!.args).toEqual(['--resume', SID, '--bg', '--', '-p not a flag']);
  });

  it('reports a fork when the CLI says it started a copy, resolving the short id', async () => {
    const h = harness({
      stdout:
        'note: session 123e4567 is already running in the background, so this started a copy as abcdef01.\nbackgrounded · abcdef01\n',
      afterRun: [listed({ sessionId: SID }), listed({ sessionId: FORK_ID })],
    });
    expect(await resumeSession(req, h.deps)).toEqual({
      ok: true,
      forked: true,
      resultSessionId: FORK_ID,
    });
  });
});

describe('resumeSession: liveness', () => {
  it('refuses to continue a listed session whose pid is alive', async () => {
    const h = harness({ sessions: [listed({ sessionId: SID, state: 'done', pid: LIVE_PID })] });
    const res = await resumeSession(req, h.deps);
    expect(res).toMatchObject({ ok: false, forked: false, code: 'live' });
    expect(h.calls).toHaveLength(0);
  });

  it('ignores a listed entry whose pid is dead', async () => {
    const h = harness({ sessions: [listed({ sessionId: SID, state: 'done', pid: DEAD_PID })] });
    expect((await resumeSession(req, h.deps)).ok).toBe(true);
  });

  it('treats an unlisted session named by a live sessions/<pid>.json as live', async () => {
    const h = harness({ pidFiles: [{ pid: LIVE_PID, sessionId: SID.toUpperCase() }] });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'live' });
    expect(h.calls).toHaveLength(0);
  });

  it('treats a transcript written within the last 30 s as live', async () => {
    const h = harness({ mtime: NOW - LIVE_TRANSCRIPT_WINDOW_MS + 1 });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'live' });
  });

  it('treats a transcript written just over 30 s ago as not live', async () => {
    const h = harness({ mtime: NOW - LIVE_TRANSCRIPT_WINDOW_MS - 1 });
    expect((await resumeSession(req, h.deps)).ok).toBe(true);
  });

  it('counts the session as live when the CLI listing fails', async () => {
    const h = harness({ sessions: new Error('claude agents timed out') });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'live' });
    expect(h.calls).toHaveLength(0);
  });

  it('forks a live session with --fork-session and no permission flag', async () => {
    const h = harness({
      sessions: [listed({ sessionId: SID, pid: LIVE_PID })],
      stdout: 'backgrounded · abcdef01\n',
      afterRun: [listed({ sessionId: SID, pid: LIVE_PID }), listed({ sessionId: FORK_ID })],
    });
    const res = await resumeSession({ ...req, fork: true }, h.deps);
    expect(res).toEqual({ ok: true, forked: true, resultSessionId: FORK_ID });
    expect(h.calls[0]!.args).toEqual(['--resume', SID, '--bg', '--fork-session', '--', 'carry on']);
  });

  it('forks a dormant session with --fork-session and the manual permission flag', async () => {
    const h = harness({
      stdout: 'backgrounded · abcdef01\n',
      afterRun: [listed({ sessionId: FORK_ID })],
    });
    const res = await resumeSession({ ...req, fork: true }, h.deps);
    expect(res).toEqual({ ok: true, forked: true, resultSessionId: FORK_ID });
    expect(h.calls[0]!.args).toEqual([
      '--resume',
      SID,
      '--bg',
      '--fork-session',
      '--permission-mode',
      'manual',
      '--',
      'carry on',
    ]);
  });

  it('reports forked without an id when the fork id cannot be resolved', async () => {
    const h = harness({ stdout: 'backgrounded · abcdef01\n', afterRun: [] });
    expect(await resumeSession({ ...req, fork: true }, h.deps)).toEqual({ ok: true, forked: true });
  });
});

describe('resumeSession: transcript and cwd checks', () => {
  it('needs a transcript', async () => {
    const h = harness({ transcript: null });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'no_transcript' });
    expect(h.calls).toHaveLength(0);
  });

  it('needs a launch cwd recorded in the transcript', async () => {
    const h = harness({ launchCwd: null });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'cwd_missing' });
  });

  it('needs the launch cwd to still exist', async () => {
    const h = harness({ dirs: [] });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'cwd_missing' });
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a launch cwd outside the project root', async () => {
    const h = harness({ launchCwd: '/etc', dirs: ['/etc'] });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'outside_root' });
    expect(h.calls).toHaveLength(0);
  });

  it('refuses when no project root is configured', async () => {
    const h = harness({ root: undefined });
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'outside_root' });
  });

  it('rejects an id that is not a uuid without running anything', async () => {
    const h = harness();
    expect(await resumeSession({ ...req, sessionId: '--help' }, h.deps)).toMatchObject({
      ok: false,
      code: 'failed',
    });
    expect(h.calls).toHaveLength(0);
  });
});

describe('resumeSession: lock and failures', () => {
  it('returns busy for a second resume of the same session while the first runs, then releases', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h = harness({ runGate: gate });
    const first = resumeSession(req, h.deps);
    await new Promise((r) => setImmediate(r));
    expect(await resumeSession(req, h.deps)).toMatchObject({ ok: false, code: 'busy' });
    open();
    expect((await first).ok).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect((await resumeSession(req, harness().deps)).ok).toBe(true);
  });

  it('reports a CLI failure as failed and releases the lock', async () => {
    const h = harness({ stdout: new Error('claude --resume failed: exit 1') });
    expect(await resumeSession(req, h.deps)).toEqual({
      ok: false,
      forked: false,
      code: 'failed',
      error: 'claude --resume failed: exit 1',
    });
    expect((await resumeSession(req, harness().deps)).ok).toBe(true);
  });
});
