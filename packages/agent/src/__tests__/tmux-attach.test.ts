import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planTmuxAttach, fitOwnClient, planSizeReconcile, reconcileSharedSize, checkPaneRoot, PaneRootCache } from '../tmux-attach.js';

const pane = { socket: 'chq', paneId: '%3' } as const;

describe('planTmuxAttach', () => {
  it('control with no other clients attaches plainly', () => {
    const p = planTmuxAttach(pane, 'control', 0);
    expect(p.override.args).toEqual(['-L', 'chq', 'attach-session', '-t', '%3']);
    expect(p.sharedSize).toBe(false);
    expect(p.readonly).toBe(false);
  });
  it('control with another client is size-neutral', () => {
    const p = planTmuxAttach(pane, 'control', 1);
    expect(p.override.args).toEqual(['-L', 'chq', 'attach-session', '-f', 'ignore-size', '-t', '%3']);
    expect(p.sharedSize).toBe(true);
  });
  it('readonly uses -r', () => {
    const p = planTmuxAttach(pane, 'readonly', 2);
    expect(p.override.args).toEqual(['-L', 'chq', 'attach-session', '-r', '-t', '%3']);
    expect(p.readonly).toBe(true);
    expect(p.sharedSize).toBe(true);
  });
});

describe('fitOwnClient', () => {
  const clients = [
    { tty: '/dev/pts/4', pid: 100 },
    { tty: '/dev/pts/9', pid: 200 },
  ];
  it('runs refresh-client on the client owning the pid', async () => {
    const ran: string[][] = [];
    const ok = await fitOwnClient(
      { listClients: async () => clients, run: async (c, a) => void ran.push([c, ...a]) },
      'chq',
      '%3',
      200,
    );
    expect(ok).toBe(true);
    expect(ran).toEqual([['tmux', '-L', 'chq', 'refresh-client', '-t', '/dev/pts/9', '-f', '!ignore-size']]);
  });
  it('returns false when the pid is absent', async () => {
    const ran: string[][] = [];
    const ok = await fitOwnClient(
      { listClients: async () => clients, run: async (c, a) => void ran.push([c, ...a]) },
      'chq',
      '%3',
      999,
    );
    expect(ok).toBe(false);
    expect(ran).toEqual([]);
  });
});

describe('planSizeReconcile', () => {
  const base = {
    readonly: false,
    fitRequested: false,
    autoShared: false,
    sharedSize: false,
    ownClientFound: true,
    foreignClients: 1,
  };
  it('ignores when a real terminal is present', () => {
    expect(planSizeReconcile(base)).toBe('ignore');
  });
  it.each([
    ['readonly', { readonly: true }],
    ['fit requested', { fitRequested: true }],
    ['own client missing', { ownClientFound: false }],
    ['already shared', { sharedSize: true }],
    ['no foreign clients', { foreignClients: 0 }],
  ])('does not ignore: %s', (_n, patch) => {
    expect(planSizeReconcile({ ...base, ...patch })).toBe('none');
  });
  it('restores when auto-shared and the last real terminal left', () => {
    expect(planSizeReconcile({ ...base, sharedSize: true, autoShared: true, foreignClients: 0 })).toBe('restore');
  });
  it('keeps auto-shared while a real terminal remains', () => {
    expect(planSizeReconcile({ ...base, sharedSize: true, autoShared: true, foreignClients: 2 })).toBe('none');
  });
  it('does not restore a plan-set shared size', () => {
    expect(planSizeReconcile({ ...base, sharedSize: true, foreignClients: 0 })).toBe('none');
  });
});

describe('reconcileSharedSize', () => {
  const state = { readonly: false, fitRequested: false, sharedSize: false, autoShared: false };
  const own = { tty: '/dev/pts/4', pid: 100 };
  const agentOther = { tty: '/dev/pts/5', pid: 101 };
  const real = { tty: '/dev/pts/9', pid: 900 };
  function setup(clients: { tty: string; pid: number }[]) {
    const ran: string[][] = [];
    return {
      ran,
      deps: { listClients: async () => clients, run: async (c: string, a: string[]) => void ran.push([c, ...a]) },
    };
  }
  const args = { socket: 'chq', paneId: '%3', ownPid: 100, agentPids: [100, 101], state };

  it('runs ignore-size when a real terminal is attached', async () => {
    const { deps, ran } = setup([own, real]);
    const r = await reconcileSharedSize(deps, args);
    expect(r).toEqual({ sharedSize: true, autoShared: true, foreignClients: 1 });
    expect(ran).toEqual([['tmux', '-L', 'chq', 'refresh-client', '-t', '/dev/pts/4', '-f', 'ignore-size']]);
  });
  it('ignores agent pids', async () => {
    const { deps, ran } = setup([own, agentOther]);
    expect(await reconcileSharedSize(deps, args)).toEqual({ sharedSize: false, autoShared: false, foreignClients: 0 });
    expect(ran).toEqual([]);
  });
  it('restores when the last real terminal left', async () => {
    const { deps, ran } = setup([own, agentOther]);
    const r = await reconcileSharedSize(deps, { ...args, state: { ...state, sharedSize: true, autoShared: true } });
    expect(r).toEqual({ sharedSize: false, autoShared: false, foreignClients: 0 });
    expect(ran).toEqual([['tmux', '-L', 'chq', 'refresh-client', '-t', '/dev/pts/4', '-f', '!ignore-size']]);
  });
  it('does nothing when readonly, after Fit, or own client missing', async () => {
    for (const [clients, st] of [
      [[own, real], { ...state, readonly: true }],
      [[own, real], { ...state, fitRequested: true }],
      [[real], state],
    ] as const) {
      const { deps, ran } = setup([...clients]);
      expect(await reconcileSharedSize(deps, { ...args, state: st })).toEqual({
        sharedSize: false,
        autoShared: false,
        foreignClients: 1,
      });
      expect(ran).toEqual([]);
    }
  });
  it('returns null when tmux fails', async () => {
    const deps = {
      listClients: async () => [own, real],
      run: async () => {
        throw new Error('boom');
      },
    };
    expect(await reconcileSharedSize(deps, args)).toBeNull();
  });
});

describe('checkPaneRoot', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chq-root-')));
  const inside = path.join(root, 'proj');
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chq-out-')));
  fs.mkdirSync(inside);
  const other = { socket: 'default', paneId: '%3' } as const;

  it('trusts the chq socket without reading the path', async () => {
    const readPanePath = vi.fn();
    expect(await checkPaneRoot({ readPanePath }, pane, undefined)).toEqual({ ok: true });
    expect(readPanePath).not.toHaveBeenCalled();
  });
  it('allows a non-chq pane inside the root', async () => {
    expect(await checkPaneRoot({ readPanePath: async () => inside }, other, root)).toEqual({ ok: true });
  });
  it('rejects a pane outside the root', async () => {
    const r = await checkPaneRoot({ readPanePath: async () => outside }, other, root);
    expect(r.ok).toBe(false);
  });
  it('fails closed when the path is unreadable', async () => {
    expect((await checkPaneRoot({ readPanePath: async () => null }, other, root)).ok).toBe(false);
    expect(
      (await checkPaneRoot({ readPanePath: async () => { throw new Error('gone'); } }, other, root)).ok,
    ).toBe(false);
  });
  it('fails closed when no root is configured', async () => {
    expect((await checkPaneRoot({ readPanePath: async () => inside }, other, undefined)).ok).toBe(false);
  });
});

describe('PaneRootCache', () => {
  afterEach(() => vi.useRealTimers());

  it('reuses a result inside the window and re-checks after it', async () => {
    vi.useFakeTimers();
    const cache = new PaneRootCache(2000);
    const check = vi.fn(async () => ({ ok: true }) as const);
    await cache.get('s1', check);
    await cache.get('s1', check);
    expect(check).toHaveBeenCalledTimes(1);
    expect(cache.peek('s1')).toEqual({ ok: true });
    vi.advanceTimersByTime(2001);
    expect(cache.peek('s1')).toBeUndefined();
    await cache.get('s1', check);
    expect(check).toHaveBeenCalledTimes(2);
  });
  it('shares one in-flight check between concurrent callers', async () => {
    const cache = new PaneRootCache(2000);
    const check = vi.fn(async () => ({ ok: true }) as const);
    await Promise.all([cache.get('s1', check), cache.get('s1', check)]);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it('reports a failure once per window', async () => {
    vi.useFakeTimers();
    const cache = new PaneRootCache(2000);
    await cache.get('s1', async () => ({ ok: false, reason: 'x' }));
    expect(cache.claimReport('s1')).toBe(true);
    expect(cache.claimReport('s1')).toBe(false);
    vi.advanceTimersByTime(2001);
    await cache.get('s1', async () => ({ ok: false, reason: 'x' }));
    expect(cache.claimReport('s1')).toBe(true);
  });
});
