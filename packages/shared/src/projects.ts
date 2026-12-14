import { z } from 'zod';

/** Hosts whose repository paths are case-insensitive; only these get lowercased paths. */
const CASE_INSENSITIVE_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

/** Hosts that serve git over a different name than the web host. */
const HOST_ALIASES: Record<string, string> = {
  'ssh.dev.azure.com': 'dev.azure.com',
  'ssh.github.com': 'github.com',
};

const URL_FORM = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i;
const SCP_FORM = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.*)$/;

function finish(rawHost: string, rawPath: string): string | null {
  let host = rawHost.toLowerCase();
  host = HOST_ALIASES[host] ?? host;
  if (host === '') return null;
  let segments = rawPath.split('/').filter((s) => s !== '');
  if (host === 'dev.azure.com') {
    if (segments[0]?.toLowerCase() === 'v3') segments = segments.slice(1);
    segments = segments.filter((s) => s.toLowerCase() !== '_git');
  }
  if (segments.length === 0) return null;
  const last = segments.length - 1;
  segments[last] = (segments[last] as string).replace(/\.git$/i, '');
  if (segments[last] === '') return null;
  let path = segments.join('/');
  if (CASE_INSENSITIVE_HOSTS.has(host)) path = path.toLowerCase();
  return `${host}/${path}`;
}

/**
 * Normalises a git remote URL to `host/path` (no credentials, port, `.git`
 * suffix or trailing slash). Returns null for local paths, `file://` URLs and
 * relative remotes, which are machine-local and must not become global keys.
 * @param url - Raw remote URL (ssh, scp-style, https, git forms)
 * @returns `host/path` or null when the remote is not globally addressable
 */
export function normaliseRemoteUrl(url: string): string | null {
  const raw = url.trim();
  if (raw === '') return null;

  const urlMatch = URL_FORM.exec(raw);
  if (urlMatch) {
    const scheme = (urlMatch[1] as string).toLowerCase();
    if (scheme === 'file') return null;
    let authority = urlMatch[2] as string;
    authority = authority.slice(authority.lastIndexOf('@') + 1);
    const host = authority.startsWith('[')
      ? authority.slice(0, authority.indexOf(']') + 1)
      : authority.replace(/:\d*$/, '');
    return finish(host, urlMatch[3] ?? '');
  }

  if (raw.startsWith('/') || raw.startsWith('.') || raw.startsWith('~')) return null;
  const scp = SCP_FORM.exec(raw);
  if (!scp) return null;
  const host = scp[1] as string;
  // A single-letter "host" is a Windows drive path (C:\...).
  if (host.length === 1) return null;
  return finish(host, scp[2] as string);
}

export interface ProjectKeyRemote {
  name: string;
  url: string;
}

export interface ProjectKeyInput {
  remotes: ProjectKeyRemote[];
  machineId: string;
  path: string;
}

/**
 * Derives the stable project key: `git:<host/path>` from the `origin` remote
 * (or the sole remote), otherwise machine-local `path:<machineId>:<path>`.
 * Root-commit keys are deliberately not produced.
 * @param input - Remotes of the checkout plus the machine id and folder path
 * @returns The project key
 */
export function projectKeyFor(input: ProjectKeyInput): string {
  const origin = input.remotes.find((r) => r.name === 'origin');
  const chosen = origin ?? (input.remotes.length === 1 ? input.remotes[0] : undefined);
  const normalised = chosen ? normaliseRemoteUrl(chosen.url) : null;
  if (normalised) return `git:${normalised}`;
  const path = input.path.length > 1 ? input.path.replace(/\/+$/, '') : input.path;
  return `path:${input.machineId}:${path}`;
}

const optStr = z.string().optional().catch(undefined);
const optBool = z.boolean().optional().catch(undefined);
const optTime = z.number().int().optional().catch(undefined);

export const projectWorktreeSchema = z.object({
  path: z.string(),
  branch: optStr,
});

export const projectSnapshotEntrySchema = z.object({
  key: z.string(),
  name: z.string(),
  path: z.string(),
  isGit: z.boolean(),
  remoteUrl: optStr,
  defaultBranch: optStr,
  currentBranch: optStr,
  trusted: optBool,
  lastUsedAt: optTime,
  worktrees: z.array(projectWorktreeSchema).catch([]),
});
export type ProjectSnapshotEntry = z.infer<typeof projectSnapshotEntrySchema>;

export const projectRecordSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  remoteUrl: optStr,
  defaultBranch: optStr,
  createdAt: optTime,
  updatedAt: optTime,
});
export type ProjectRecord = z.infer<typeof projectRecordSchema>;

export const projectLocationRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  machineId: z.string(),
  path: z.string(),
  isGit: z.boolean(),
  currentBranch: optStr,
  trusted: optBool,
  lastUsedAt: optTime,
  lastSeenAt: optTime,
});
export type ProjectLocationRecord = z.infer<typeof projectLocationRecordSchema>;
