import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProjectsMessage, ProjectSnapshotEntry } from '@chq/shared';
import { agentProjectsSchema } from '@chq/shared';
import { buildRegisterMessage } from '../ws-client.js';
import { ProjectSync, snapshotSignature, type DiscoverFn } from '../project-sync.js';

const entry = (over: Partial<ProjectSnapshotEntry> = {}): ProjectSnapshotEntry => ({
  key: 'k1',
  name: 'app',
  path: '/w/app',
  isGit: true,
  worktrees: [],
  lastUsedAt: 100,
  ...over,
});

function setup(initial: ProjectSnapshotEntry[], roots = ['/w']) {
  let clock = 1_000_000_000_000;
  let current = initial;
  const sent: AgentProjectsMessage[] = [];
  const discover = vi.fn<DiscoverFn>(async () => current);
  const sync = new ProjectSync({
    machineId: 'm1',
    roots,
    send: (m) => sent.push(m),
    discover,
    now: () => clock,
    homeDir: '/home/x',
  });
  return {
    sync,
    sent,
    discover,
    set: (p: ProjectSnapshotEntry[]) => (current = p),
    advance: (ms: number) => (clock += ms),
  };
}

describe('ProjectSync', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends on start, in epoch seconds, matching the protocol', async () => {
    const t = setup([entry()]);
    await t.sync.start();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.at).toBe(1_000_000_000);
    expect(agentProjectsSchema.safeParse(t.sent[0]).success).toBe(true);
    t.sync.stop();
  });

  it('does not resend when only lastUsedAt or trusted changed', async () => {
    const t = setup([entry()]);
    await t.sync.start();
    t.set([entry({ lastUsedAt: 999, trusted: true })]);
    await t.sync.scan(false);
    expect(t.sent).toHaveLength(1);
    t.sync.stop();
  });

  it('sends when the branch changes', async () => {
    const t = setup([entry({ currentBranch: 'main' })]);
    await t.sync.start();
    t.set([entry({ currentBranch: 'dev' })]);
    await t.sync.scan(false);
    expect(t.sent).toHaveLength(2);
    t.sync.stop();
  });

  it('treats two clones with the same key as order-independent', () => {
    const a = entry({ path: '/w/a' });
    const b = entry({ path: '/w/b' });
    expect(snapshotSignature([a, b])).toBe(snapshotSignature([b, a]));
    expect(snapshotSignature([a, b])).not.toBe(snapshotSignature([a]));
  });

  it('rescans every 5 minutes and resends at least hourly', async () => {
    const t = setup([entry()]);
    await t.sync.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.discover).toHaveBeenCalledTimes(2);
    expect(t.sent).toHaveLength(1);
    t.advance(60 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.sent).toHaveLength(2);
    t.sync.stop();
  });

  it('always sends again on reconnect', async () => {
    const t = setup([entry()]);
    await t.sync.start();
    t.sync.stop();
    await t.sync.start();
    expect(t.sent).toHaveLength(2);
    t.sync.stop();
  });

  it('debounces hub refresh requests to one scan per 30 s', async () => {
    const t = setup([entry()]);
    await t.sync.start();
    t.advance(31_000);
    t.sync.requestRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(2);
    t.sync.requestRefresh();
    t.sync.requestRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(2);
    t.advance(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.sent).toHaveLength(3);
    t.sync.stop();
  });

  it('sends an empty snapshot without discovering when no root is set', async () => {
    const t = setup([entry()], []);
    await t.sync.start();
    expect(t.discover).not.toHaveBeenCalled();
    expect(t.sent[0]!.projects).toEqual([]);
    t.sync.stop();
  });

  it('survives a failing discovery and keeps the timer', async () => {
    const t = setup([entry()]);
    t.discover.mockRejectedValueOnce(new Error('boom'));
    await t.sync.start();
    expect(t.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.discover).toHaveBeenCalledTimes(2);
    t.sync.stop();
  });
});

describe('buildRegisterMessage projects capability', () => {
  const base = { machineId: 'm1', version: '0.1.0', maxSessions: 3, os: 'linux-x64' };
  it('advertises capabilities and roots', () => {
    const m = buildRegisterMessage({ ...base, projectRoots: ['/w'] });
    expect(m.capabilities).toEqual(expect.arrayContaining(['projects', 'history']));
    expect(m.projectRoots).toEqual(['/w']);
  });
  it('omits projectRoots when none', () => {
    expect('projectRoots' in buildRegisterMessage(base)).toBe(false);
  });
});
