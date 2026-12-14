import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverProjects } from '../project-discovery.js';

let base: string;
let root: string;
let home: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'ignore' },
  );
}

function makeRepo(dir: string, remote?: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'chq-disc-')));
  root = path.join(base, 'Projects');
  home = path.join(base, 'home');
  mkdirSync(root, { recursive: true });
  mkdirSync(path.join(home, '.claude'), { recursive: true });

  // alpha: remote, sibling worktree, ephemeral worktree under .claude/worktrees
  makeRepo(path.join(root, 'alpha'), 'git@github.com:Owner/Alpha.git');
  git(path.join(root, 'alpha'), 'worktree', 'add', '-q', '-b', 'sib', path.join(root, 'alpha-sib'));
  git(
    path.join(root, 'alpha'),
    'worktree',
    'add',
    '-q',
    '-b',
    'eph',
    path.join(root, 'alpha', '.claude', 'worktrees', 'e1'),
  );
  // beta: no remote
  makeRepo(path.join(root, 'beta'));
  // gamma: git repo with a submodule-like nested dir is skipped; has docs folder
  // notes: non-git with history; scratch: non-git without history
  mkdirSync(path.join(root, 'notes'));
  mkdirSync(path.join(root, 'scratch'));
  // symlink to alpha must not duplicate it
  symlinkSync(path.join(root, 'alpha'), path.join(root, 'alpha-link'));

  const hist = [
    {
      display: 'SECRET PROMPT',
      timestamp: 1_700_000_000_000,
      project: path.join(root, 'alpha'),
      sessionId: 'x',
    },
    {
      display: 'SECRET PROMPT',
      timestamp: 1_700_000_500_000,
      project: path.join(root, 'alpha', 'sub'),
      sessionId: 'x',
    },
    {
      display: 'SECRET PROMPT',
      timestamp: 1_600_000_000_000,
      project: path.join(root, 'notes'),
      sessionId: 'y',
    },
    'not json',
  ];
  writeFileSync(
    path.join(home, '.claude', 'history.jsonl'),
    hist.map((h) => (typeof h === 'string' ? h : JSON.stringify(h))).join('\n') + '\n',
  );
  writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { token: 'secret' },
      projects: {
        [path.join(root, 'alpha')]: { hasTrustDialogAccepted: true },
        [path.join(root, 'beta')]: { hasTrustDialogAccepted: false },
      },
    }),
  );
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('discoverProjects', () => {
  it('lists git checkouts and history-named non-git folders, with keys, worktrees, trust and recency', async () => {
    const out = await discoverProjects({ roots: [root], machineId: 'm1', homeDir: home });
    expect(out.map((p) => p.name)).toEqual(['alpha', 'notes', 'beta']);

    const alpha = out[0]!;
    expect(alpha.key).toBe('git:github.com/owner/alpha');
    expect(alpha.path).toBe(path.join(root, 'alpha'));
    expect(alpha.isGit).toBe(true);
    expect(alpha.currentBranch).toBe('main');
    expect(alpha.trusted).toBe(true);
    expect(alpha.lastUsedAt).toBe(1_700_000_500);
    expect(alpha.remoteUrl).toBe('github.com/owner/alpha');
    // sibling worktree kept; the .claude/worktrees one is not persisted
    expect(alpha.worktrees).toEqual([{ path: path.join(root, 'alpha-sib'), branch: 'sib' }]);

    const notes = out[1]!;
    expect(notes).toMatchObject({
      key: `path:m1:${path.join(root, 'notes')}`,
      isGit: false,
      lastUsedAt: 1_600_000_000,
    });

    const beta = out[2]!;
    expect(beta.key).toBe(`path:m1:${path.join(root, 'beta')}`);
    expect(beta.trusted).toBe(false);
    expect(beta.lastUsedAt).toBeUndefined();
  });

  it('does not list the sibling worktree, symlink duplicate, or non-git folder without history', async () => {
    const out = await discoverProjects({ roots: [root], machineId: 'm1', homeDir: home });
    const names = out.map((p) => p.name);
    expect(names).not.toContain('alpha-sib');
    expect(names).not.toContain('alpha-link');
    expect(names).not.toContain('scratch');
  });

  it('never lists a root itself (checkout used as root)', async () => {
    const out = await discoverProjects({
      roots: [path.join(root, 'alpha')],
      machineId: 'm1',
      homeDir: home,
    });
    expect(out.map((p) => p.path)).not.toContain(path.join(root, 'alpha'));
  });

  it('never lists an ancestor of a root', async () => {
    const out = await discoverProjects({
      roots: [root, path.join(base, 'nested')],
      machineId: 'm1',
      homeDir: home,
    });
    expect(out.every((p) => !root.startsWith(p.path + path.sep))).toBe(true);
  });

  it('skips bare repos and survives git failures', async () => {
    const bareRoot = path.join(base, 'bare-root');
    mkdirSync(bareRoot);
    const bare = path.join(bareRoot, 'b.git');
    mkdirSync(bare);
    git(bare, 'init', '-q', '--bare');
    mkdirSync(path.join(bareRoot, 'broken'));
    mkdirSync(path.join(bareRoot, 'broken', '.git'));
    const out = await discoverProjects({ roots: [bareRoot], machineId: 'm1', homeDir: home });
    expect(out).toEqual([]);
  });

  it('uses the injected git runner and climbs out of submodules', async () => {
    const subRoot = path.join(base, 'sub-root');
    const outer = path.join(subRoot, 'outer');
    const inner = path.join(subRoot, 'inner');
    for (const d of [outer, inner]) mkdirSync(path.join(d, '.git'), { recursive: true });
    const out = await discoverProjects({
      roots: [subRoot],
      machineId: 'm1',
      homeDir: home,
      runGit: async (cwd, args) => {
        if (args[0] === 'worktree') return `worktree ${cwd}\nHEAD abc\nbranch refs/heads/x\n`;
        if (args[0] === 'rev-parse') return cwd === inner ? outer : '';
        if (args[0] === 'remote') {
          return 'origin\thttps://user:tok@github.com/o/r.git (fetch)\norigin\thttps://user:tok@github.com/o/r.git (push)';
        }
        return null;
      },
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: outer, key: 'git:github.com/o/r', remoteUrl: 'github.com/o/r' });
  });

  it('returns [] for no usable roots and caps at 500', async () => {
    expect(
      await discoverProjects({
        roots: [path.join(base, 'missing')],
        machineId: 'm1',
        homeDir: home,
      }),
    ).toEqual([]);
    const many = path.join(base, 'many');
    mkdirSync(many);
    for (let i = 0; i < 520; i++)
      mkdirSync(path.join(many, `d${String(i).padStart(3, '0')}`, '.git'), { recursive: true });
    const out = await discoverProjects({
      roots: [many],
      machineId: 'm1',
      homeDir: home,
      runGit: async (cwd, args) => (args[0] === 'worktree' ? `worktree ${cwd}\nHEAD a\n` : ''),
    });
    expect(out).toHaveLength(500);
  });
});
