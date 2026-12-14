import { describe, it, expect } from 'vitest';
import {
  normaliseRemoteUrl,
  projectKeyFor,
  projectSnapshotEntrySchema,
  projectRecordSchema,
  projectLocationRecordSchema,
} from '../projects.js';
import * as browser from '../browser.js';

const remoteVectors: [string, string, string | null][] = [
  ['ssh url', 'ssh://git@github.com/Acme/Repo.git', 'github.com/acme/repo'],
  ['ssh url with port', 'ssh://git@github.com:2222/acme/repo.git', 'github.com/acme/repo'],
  ['scp-style', 'git@github.com:Acme/Repo.git', 'github.com/acme/repo'],
  ['https with credentials', 'https://user:tok@github.com/acme/repo.git', 'github.com/acme/repo'],
  ['https trailing slash', 'https://github.com/acme/repo/', 'github.com/acme/repo'],
  ['git protocol', 'git://github.com/acme/repo.git', 'github.com/acme/repo'],
  ['azure https', 'https://acme@dev.azure.com/acme/Proj/_git/Repo', 'dev.azure.com/acme/Proj/Repo'],
  ['azure ssh', 'git@ssh.dev.azure.com:v3/acme/Proj/Repo', 'dev.azure.com/acme/Proj/Repo'],
  ['gitlab subgroups', 'git@gitlab.com:Group/Sub/Deep/Repo.git', 'gitlab.com/group/sub/deep/repo'],
  ['case-sensitive host keeps path case', 'https://Git.Example.COM/Team/Repo.git', 'git.example.com/Team/Repo'],
  ['bitbucket lowercases', 'git@bitbucket.org:Team/Repo.git', 'bitbucket.org/team/repo'],
  ['file url', 'file:///srv/git/repo.git', null],
  ['absolute path', '/srv/git/repo.git', null],
  ['relative path', '../repo', null],
  ['home path', '~/repo', null],
  ['windows path', 'C:\\repos\\x', null],
  ['empty', '', null],
];

describe('normaliseRemoteUrl vectors', () => {
  it.each(remoteVectors)('%s', (_n, input, expected) => {
    expect(normaliseRemoteUrl(input)).toBe(expected);
  });

  it('converges ssh, scp and https forms', () => {
    const forms = [
      'ssh://git@github.com/a/b.git',
      'git@github.com:a/b.git',
      'https://u:p@github.com/a/b',
    ];
    expect(new Set(forms.map(normaliseRemoteUrl)).size).toBe(1);
  });
});

describe('projectKeyFor', () => {
  const base = { machineId: 'm1', path: '/home/u/code/app/' };
  it('prefers origin', () => {
    expect(
      projectKeyFor({
        ...base,
        remotes: [
          { name: 'up', url: 'git@github.com:x/y.git' },
          { name: 'origin', url: 'git@github.com:a/b.git' },
        ],
      }),
    ).toBe('git:github.com/a/b');
  });
  it('uses the sole remote when not named origin', () => {
    expect(projectKeyFor({ ...base, remotes: [{ name: 'up', url: 'git@github.com:a/b.git' }] })).toBe(
      'git:github.com/a/b',
    );
  });
  it('falls back to path with no remote', () => {
    expect(projectKeyFor({ ...base, remotes: [] })).toBe('path:m1:/home/u/code/app');
  });
  it('falls back to path with two remotes and no origin', () => {
    expect(
      projectKeyFor({
        ...base,
        remotes: [
          { name: 'a', url: 'git@github.com:a/b.git' },
          { name: 'b', url: 'git@github.com:c/d.git' },
        ],
      }),
    ).toBe('path:m1:/home/u/code/app');
  });
  it('treats a file:// remote as no remote', () => {
    expect(projectKeyFor({ ...base, remotes: [{ name: 'origin', url: 'file:///srv/x.git' }] })).toBe(
      'path:m1:/home/u/code/app',
    );
  });
});

describe('project schemas', () => {
  it('tolerates bad optional fields without failing the entry', () => {
    const r = projectSnapshotEntrySchema.safeParse({
      key: 'git:github.com/a/b',
      name: 'b',
      path: '/x',
      isGit: true,
      trusted: 'yes',
      lastUsedAt: 'soon',
      remoteUrl: 5,
      worktrees: 'nope',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.trusted).toBeUndefined();
      expect(r.data.lastUsedAt).toBeUndefined();
      expect(r.data.worktrees).toEqual([]);
    }
  });
  it('still requires key and path', () => {
    expect(projectSnapshotEntrySchema.safeParse({ name: 'b', isGit: true }).success).toBe(false);
  });
  it('parses project and location records', () => {
    expect(projectRecordSchema.safeParse({ id: 'p', key: 'k', name: 'n' }).success).toBe(true);
    expect(
      projectLocationRecordSchema.safeParse({ id: 'l', projectId: 'p', machineId: 'm', path: '/x', isGit: false })
        .success,
    ).toBe(true);
  });
  it('browser entry re-exports the normaliser', () => {
    expect(browser.normaliseRemoteUrl).toBe(normaliseRemoteUrl);
    expect(browser.projectKeyFor).toBe(projectKeyFor);
    expect(browser.projectSnapshotEntrySchema).toBe(projectSnapshotEntrySchema);
  });
});
