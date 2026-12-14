/**
 * Project discovery: builds the list of projects on this machine from the
 * configured roots (one level deep), enriched with git remotes/worktrees and
 * Claude Code's own usage records. Nobody types a path.
 *
 * Privacy: ~/.claude/history.jsonl is read for `project` and `timestamp` only
 * (never prompt text); ~/.claude.json is read for `projects` path keys and the
 * trust flag only.
 */
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { normaliseRemoteUrl, projectKeyFor, type ProjectSnapshotEntry } from '@chq/shared';
import { childEnv } from './child-env.js';

/** Max entries in one snapshot. */
export const MAX_PROJECTS = 500;
const GIT_TIMEOUT_MS = 10_000;
const MAX_SUPERPROJECT_HOPS = 5;
const CONCURRENCY = 4;

/** Runs git in `cwd`; resolves stdout, or null when git fails or times out. */
export type RunGit = (cwd: string, args: string[]) => Promise<string | null>;

export interface DiscoverProjectsOptions {
  roots: string[];
  machineId: string;
  homeDir: string;
  runGit?: RunGit;
}

/**
 * Default git runner: execFile (no shell) with a timeout.
 * @param cwd - Directory to run git in
 * @param args - git arguments
 * @returns trimmed-right stdout, or null on any failure
 */
export const defaultRunGit: RunGit = (cwd, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: childEnv(process.env, { GIT_TERMINAL_PROMPT: '0' }),
      },
      (err, stdout) => {
        resolve(err ? null : stdout.replace(/\s+$/, ''));
      },
    );
  });

async function real(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function within(parent: string, child: string): boolean {
  return (
    child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
  );
}

function strictlyWithin(parent: string, child: string): boolean {
  return child !== parent && within(parent, child);
}

interface WorktreeInfo {
  path: string;
  branch?: string;
  bare: boolean;
  prunable: boolean;
}

/** Parses `git worktree list --porcelain`; the first entry is the main checkout. */
function parseWorktrees(out: string): WorktreeInfo[] {
  const result: WorktreeInfo[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    let info: WorktreeInfo | undefined;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) {
        info = { path: line.slice('worktree '.length), bare: false, prunable: false };
      } else if (info && line.startsWith('branch ')) {
        info.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (info && line === 'bare') {
        info.bare = true;
      } else if (info && line.startsWith('prunable')) {
        info.prunable = true;
      }
    }
    if (info) result.push(info);
  }
  return result;
}

/** Parses `git remote -v`, keeping the fetch URL of each remote. */
function parseRemotes(out: string): { name: string; url: string }[] {
  const seen = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url, kind] = m as unknown as [string, string, string, string];
    if (kind === 'fetch' || !seen.has(name)) seen.set(name, url);
  }
  return [...seen].map(([name, url]) => ({ name, url }));
}

interface ResolvedMain {
  main: string;
  worktrees: WorktreeInfo[];
}

/**
 * Finds the main checkout of a candidate: first entry of `git worktree list`
 * (bare layouts are skipped), climbing out of submodules.
 */
async function resolveMain(candidate: string, runGit: RunGit): Promise<ResolvedMain | null> {
  let dir = candidate;
  for (let hop = 0; hop <= MAX_SUPERPROJECT_HOPS; hop++) {
    const listing = await runGit(dir, ['worktree', 'list', '--porcelain']);
    if (listing === null) return null;
    const worktrees = parseWorktrees(listing);
    const first = worktrees[0];
    if (!first || first.bare) return null;
    const mainReal = await real(first.path);
    if (!mainReal) return null;
    const superproject = await runGit(mainReal, ['rev-parse', '--show-superproject-working-tree']);
    if (!superproject) return { main: mainReal, worktrees };
    const up = await real(superproject.split('\n')[0] as string);
    if (!up) return { main: mainReal, worktrees };
    dir = up;
  }
  return null;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Last-use time per real project path, from history.jsonl (`project`, `timestamp` only). */
async function readHistory(homeDir: string): Promise<Map<string, number>> {
  const latest = new Map<string, number>();
  const file = path.join(homeDir, '.claude', 'history.jsonl');
  const raw = new Map<string, number>();
  try {
    const rl = createInterface({
      input: createReadStream(file, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null) continue;
      const project: unknown = (parsed as Record<string, unknown>).project;
      const ts: unknown = (parsed as Record<string, unknown>).timestamp;
      if (typeof project !== 'string' || typeof ts !== 'number' || !Number.isFinite(ts)) continue;
      const seconds = Math.floor(ts > 1e11 ? ts / 1000 : ts);
      if (seconds > (raw.get(project) ?? 0)) raw.set(project, seconds);
    }
  } catch {
    return latest;
  }
  for (const [project, seconds] of raw) {
    const resolved = (await real(project)) ?? project;
    if (seconds > (latest.get(resolved) ?? 0)) latest.set(resolved, seconds);
  }
  return latest;
}

/** Trust flag per real project path, from ~/.claude.json `projects` (keys + flag only). */
async function readTrust(homeDir: string): Promise<Map<string, boolean>> {
  const trust = new Map<string, boolean>();
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(homeDir, '.claude.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return trust;
    const projects: unknown = (parsed as Record<string, unknown>).projects;
    if (typeof projects !== 'object' || projects === null) return trust;
    for (const [key, value] of Object.entries(projects)) {
      if (typeof value !== 'object' || value === null) continue;
      const flag: unknown = (value as Record<string, unknown>).hasTrustDialogAccepted;
      if (typeof flag !== 'boolean') continue;
      trust.set((await real(key)) ?? key, flag);
    }
  } catch {
    return trust;
  }
  return trust;
}

interface Candidate {
  path: string;
  hasGit: boolean;
}

async function listCandidates(roots: string[]): Promise<Candidate[]> {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const root of roots) {
    let names: string[];
    try {
      names = (await readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const resolved = await real(path.join(root, name));
      if (!resolved || seen.has(resolved) || !(await isDir(resolved))) continue;
      seen.add(resolved);
      out.push({ path: resolved, hasGit: (await real(path.join(resolved, '.git'))) !== null });
    }
  }
  return out;
}

/**
 * Discovers projects under the given roots.
 * @param opts - roots to scan, machine id, home dir (for Claude records), optional git runner
 * @returns up to 500 snapshot entries, most recently used first
 */
export async function discoverProjects(
  opts: DiscoverProjectsOptions,
): Promise<ProjectSnapshotEntry[]> {
  const runGit = opts.runGit ?? defaultRunGit;
  const home = (await real(opts.homeDir)) ?? opts.homeDir;
  const roots = [
    ...new Set(
      (await Promise.all(opts.roots.map((r) => real(r)))).filter((r): r is string => r !== null),
    ),
  ];
  if (roots.length === 0) return [];

  const [history, trust, candidates] = await Promise.all([
    readHistory(opts.homeDir),
    readTrust(opts.homeDir),
    listCandidates(roots),
  ]);
  const inRoot = (p: string): boolean => roots.some((r) => strictlyWithin(r, p));

  // Pass 1: map each candidate to its main checkout (git) or itself (non-git with history).
  const mains = new Map<string, ResolvedMain | null>();
  const resolved = await mapLimit(candidates, CONCURRENCY, async (c) => {
    if (!c.hasGit) return history.has(c.path) ? { path: c.path, git: null } : null;
    const r = await resolveMain(c.path, runGit);
    return r ? { path: r.main, git: r } : null;
  });
  const entriesToBuild: { path: string; git: ResolvedMain | null }[] = [];
  for (const r of resolved) {
    if (!r || mains.has(r.path)) continue;
    if (r.path === home || !inRoot(r.path)) continue;
    mains.set(r.path, r.git);
    entriesToBuild.push(r);
  }

  // Pass 2: details per project.
  const built = await mapLimit(
    entriesToBuild,
    CONCURRENCY,
    async (e): Promise<ProjectSnapshotEntry> => {
      const name = path.basename(e.path);
      const lastUsedAt = latestUse(history, e.path);
      const trusted = trust.get(e.path);
      if (!e.git) {
        return {
          key: projectKeyFor({ remotes: [], machineId: opts.machineId, path: e.path }),
          name,
          path: e.path,
          isGit: false,
          worktrees: [],
          ...(trusted !== undefined ? { trusted } : {}),
          ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
        };
      }
      const remotes = parseRemotes((await runGit(e.path, ['remote', '-v'])) ?? '');
      const key = projectKeyFor({ remotes, machineId: opts.machineId, path: e.path });
      const chosen =
        remotes.find((r) => r.name === 'origin') ?? (remotes.length === 1 ? remotes[0] : undefined);
      const remoteUrl = chosen ? (normaliseRemoteUrl(chosen.url) ?? undefined) : undefined;
      const head = await runGit(e.path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
      const defaultBranch = head ? head.replace(/^origin\//, '') : undefined;
      const currentBranch = e.git.worktrees[0]?.branch;

      const worktrees: { path: string; branch?: string }[] = [];
      for (const wt of e.git.worktrees.slice(1)) {
        if (wt.prunable || wt.bare) continue;
        const wtReal = await real(wt.path);
        if (!wtReal || within(e.path, wtReal) || !inRoot(wtReal)) continue;
        worktrees.push({ path: wtReal, ...(wt.branch ? { branch: wt.branch } : {}) });
      }
      const lastUsed = latestUse(
        history,
        e.path,
        worktrees.map((w) => w.path),
      );
      return {
        key,
        name,
        path: e.path,
        isGit: true,
        ...(remoteUrl ? { remoteUrl } : {}),
        ...(defaultBranch ? { defaultBranch } : {}),
        ...(currentBranch ? { currentBranch } : {}),
        ...(trusted !== undefined ? { trusted } : {}),
        ...(lastUsed !== undefined ? { lastUsedAt: lastUsed } : {}),
        worktrees,
      };
    },
  );

  // Never list an ancestor of a root or of another location.
  const locations = [
    ...built.map((b) => b.path),
    ...built.flatMap((b) => b.worktrees.map((w) => w.path)),
  ];
  const kept = built.filter(
    (b) =>
      !roots.some((r) => strictlyWithin(b.path, r)) &&
      !locations.some((l) => strictlyWithin(b.path, l)),
  );

  kept.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name));
  return kept.slice(0, MAX_PROJECTS);
}

/** Newest history timestamp for the project path, anything under it, or its outside worktrees. */
function latestUse(
  history: Map<string, number>,
  main: string,
  extra: string[] = [],
): number | undefined {
  let best: number | undefined;
  for (const [p, ts] of history) {
    if (within(main, p) || extra.some((x) => within(x, p))) {
      if (best === undefined || ts > best) best = ts;
    }
  }
  return best;
}
