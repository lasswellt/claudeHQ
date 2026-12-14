/**
 * Resume, continue or fork a past Claude Code session from claudeHQ
 * (`claude --resume <uuid> --bg [--fork-session] -- <prompt>`).
 *
 * Safety rules (design review #3, #4, #9, #20):
 * - A session that is live (listed with a live pid, named by a `sessions/<pid>.json`
 *   with a live pid, or whose transcript changed in the last 30 s) is never continued:
 *   the dashboard opens it instead. Only a fork is allowed. When liveness cannot be
 *   determined the session counts as live.
 * - One resume per session at a time in this process (`busy`).
 * - The command runs in the session's launch cwd, read from its transcript, which
 *   must exist and lie inside the project root.
 * - `--permission-mode manual` is passed only when the session is not live (the CLI
 *   exits 1 when a config flag is passed to a running background session).
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  listAgentSessions,
  parseBackgroundedShortId,
  parseStartedCopyShortId,
  runClaudeCli,
  type AgentViewSession,
} from './agent-view.js';
import { isWithinRoot } from './attach-pool.js';
import { findTranscriptFile, readTranscriptLaunchCwd } from './transcript.js';

export const LIVE_TRANSCRIPT_WINDOW_MS = 30_000;
const RESUME_TIMEOUT_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ResumeCode =
  | 'live'
  | 'cwd_missing'
  | 'outside_root'
  | 'no_transcript'
  | 'busy'
  | 'failed';

export interface ResumeRequest {
  sessionId: string;
  fork: boolean;
  prompt: string;
  permissionMode?: 'manual';
}

export interface ResumeResult {
  ok: boolean;
  forked: boolean;
  resultSessionId?: string;
  code?: ResumeCode;
  error?: string;
}

/** A `~/.claude/sessions/<pid>.json` entry (only the fields liveness needs). */
export interface SessionPidFile {
  pid: number;
  sessionId: string;
}

export interface ResumeDeps {
  /** Allowed project root; the launch cwd must be inside it. */
  projectRoot: string | undefined;
  /** Runs `claude <args>` in `cwd`; resolves to stdout. */
  runCli: (args: string[], cwd: string) => Promise<string>;
  /** `claude agents --json --all`. */
  listSessions: () => Promise<AgentViewSession[]>;
  /** Parsed `~/.claude/sessions/*.json` files. */
  readSessionFiles: () => Promise<SessionPidFile[]>;
  /** Transcript file path for a session id, or null. */
  findTranscript: (sessionId: string) => Promise<string | null>;
  /** First cwd recorded in the session's transcript, or null. */
  readLaunchCwd: (sessionId: string) => Promise<string | null>;
  /** mtime in epoch ms; null when the file cannot be read. */
  mtimeMs: (file: string) => Promise<number | null>;
  dirExists: (dir: string) => Promise<boolean>;
  isAlive: (pid: number) => boolean;
  now: () => number;
}

const sessionPidFileSchema = z.object({ pid: z.number().int().positive(), sessionId: z.string() });

/**
 * Production dependencies: real CLI, filesystem and process table.
 * @param opts - project root, claude binary (default `claude`), claude config dir (default $CLAUDE_CONFIG_DIR or ~/.claude)
 * @returns ResumeDeps wired to the machine
 */
export function defaultResumeDeps(opts: {
  projectRoot: string | undefined;
  claudeBinary?: string;
  claudeDir?: string;
}): ResumeDeps {
  const claudeBinary = opts.claudeBinary ?? 'claude';
  const claudeDir =
    opts.claudeDir ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  return {
    projectRoot: opts.projectRoot,
    runCli: (args, cwd) => runClaudeCli(claudeBinary, args, { cwd, timeoutMs: RESUME_TIMEOUT_MS }),
    listSessions: () => listAgentSessions({ claudeBinary, all: true }),
    readSessionFiles: async () => {
      const dir = path.join(claudeDir, 'sessions');
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
      const out: SessionPidFile[] = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
          const parsed = sessionPidFileSchema.safeParse(
            JSON.parse(await readFile(path.join(dir, name), 'utf8')),
          );
          if (parsed.success) out.push(parsed.data);
        } catch {
          // a file removed or half-written while reading names no session
        }
      }
      return out;
    },
    findTranscript: (sessionId) => findTranscriptFile(claudeDir, sessionId),
    readLaunchCwd: (sessionId) => readTranscriptLaunchCwd(sessionId, { claudeDir }),
    mtimeMs: async (file) => {
      try {
        return (await stat(file)).mtimeMs;
      } catch {
        return null;
      }
    },
    dirExists: async (dir) => {
      try {
        return (await stat(dir)).isDirectory();
      } catch {
        return false;
      }
    },
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    now: () => Date.now(),
  };
}

/**
 * True when a process may still be writing the session. Unknown counts as live.
 * @returns whether the session is live
 */
export async function isSessionLive(
  sessionId: string,
  transcript: string,
  deps: ResumeDeps,
): Promise<boolean> {
  const id = sessionId.toLowerCase();
  try {
    const listed = await deps.listSessions();
    if (
      listed.some(
        (s) => s.sessionId.toLowerCase() === id && s.pid !== undefined && deps.isAlive(s.pid),
      )
    )
      return true;
    const files = await deps.readSessionFiles();
    if (files.some((f) => f.sessionId.toLowerCase() === id && deps.isAlive(f.pid))) return true;
  } catch {
    return true;
  }
  const mtime = await deps.mtimeMs(transcript);
  if (mtime === null) return true;
  return deps.now() - mtime < LIVE_TRANSCRIPT_WINDOW_MS;
}

const inFlight = new Set<string>();

/**
 * Resumes (continues under the same id) or forks a past session in the background.
 * Never throws: every failure is reported as `{ ok: false, code }`.
 * @param req - session id (full UUID), fork flag, prompt, optional `manual` permission mode
 * @param deps - injected CLI, filesystem, process and clock access
 * @returns ok with the resulting session id (the fork's id when forked), or a failure code
 */
export async function resumeSession(req: ResumeRequest, deps: ResumeDeps): Promise<ResumeResult> {
  const fail = (code: ResumeCode, error: string): ResumeResult => ({
    ok: false,
    forked: false,
    code,
    error,
  });
  if (!UUID_RE.test(req.sessionId)) return fail('failed', 'invalid session id');
  if (req.prompt.length === 0) return fail('failed', 'empty prompt');
  // The CLI continues a session under its own id only when given the full lowercase UUID.
  const sessionId = req.sessionId.toLowerCase();
  if (inFlight.has(sessionId))
    return fail('busy', 'a resume of this session is already in progress');
  inFlight.add(sessionId);
  try {
    const transcript = await deps.findTranscript(sessionId);
    if (!transcript) return fail('no_transcript', 'no transcript for this session on this machine');
    const cwd = await deps.readLaunchCwd(sessionId);
    if (!cwd || !(await deps.dirExists(cwd)))
      return fail('cwd_missing', 'the session directory no longer exists');
    if (!deps.projectRoot || !isWithinRoot(deps.projectRoot, cwd)) {
      return fail('outside_root', 'session cwd is outside the allowed project root');
    }

    const live = await isSessionLive(sessionId, transcript, deps);
    if (live && !req.fork) return fail('live', 'the session is still running; open it instead');

    const args = [
      '--resume',
      sessionId,
      '--bg',
      ...(req.fork ? ['--fork-session'] : []),
      ...(req.permissionMode === 'manual' && !live ? ['--permission-mode', 'manual'] : []),
      '--',
      req.prompt,
    ];
    const stdout = await deps.runCli(args, cwd);

    const copyShort = parseStartedCopyShortId(stdout);
    const forked = req.fork || copyShort !== undefined;
    if (!forked) return { ok: true, forked: false, resultSessionId: sessionId };
    const shortId = copyShort ?? parseBackgroundedShortId(stdout);
    if (!shortId || sessionId.startsWith(shortId)) return { ok: true, forked: true };
    const listed = await deps.listSessions().catch((): AgentViewSession[] => []);
    const match = listed.filter((s) => s.sessionId.toLowerCase().startsWith(shortId));
    return match.length === 1
      ? { ok: true, forked: true, resultSessionId: match[0]!.sessionId }
      : { ok: true, forked: true };
  } catch (err) {
    return fail('failed', (err instanceof Error ? err.message : 'resume failed').slice(0, 500));
  } finally {
    inFlight.delete(sessionId);
  }
}
