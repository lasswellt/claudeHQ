import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAuthStore } from '../auth';
import type { DashboardSignIn } from '../auth';

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function signIn(id: string, current = false): DashboardSignIn {
  return {
    id,
    createdAt: 1,
    lastSeenAt: 2,
    expiresAt: 3,
    userAgent: 'UA',
    ip: '10.0.0.1',
    current,
  };
}

describe('auth store', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads sign-ins', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [signIn('a', true), signIn('b')] }));
    const store = useAuthStore();
    await store.fetchSignIns();
    expect(store.signIns.map((s) => s.id)).toEqual(['a', 'b']);
    expect(store.loaded).toBe(true);
    expect(store.error).toBeNull();
  });

  it('surfaces a load failure and recovers on retry', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(500, { error: 'boom' }));
    const store = useAuthStore();
    await store.fetchSignIns();
    expect(store.error).toBe('boom');
    expect(store.loading).toBe(false);
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [] }));
    await store.fetchSignIns();
    expect(store.error).toBeNull();
    expect(store.loaded).toBe(true);
  });

  it('revoke removes the row on success and keeps it on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [signIn('a', true), signIn('b')] }));
    const store = useAuthStore();
    await store.fetchSignIns();
    fetchMock.mockResolvedValueOnce(jsonRes(404, { error: 'Session not found' }));
    expect(await store.revoke('b')).toBe(false);
    expect(store.actionError).toBe('Session not found');
    expect(store.signIns).toHaveLength(2);
    fetchMock.mockResolvedValueOnce(jsonRes(200, { revoked: true }));
    expect(await store.revoke('b')).toBe(true);
    expect(String(fetchMock.mock.calls[2]![0])).toBe('/api/auth/sessions/b');
    expect(fetchMock.mock.calls[2]![1]).toMatchObject({ method: 'DELETE' });
    expect(store.signIns.map((s) => s.id)).toEqual(['a']);
    expect(store.actionError).toBeNull();
  });

  it('logoutAll with keepCurrent keeps only the current sign-in', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [signIn('a', true), signIn('b')] }));
    const store = useAuthStore();
    await store.fetchSignIns();
    fetchMock.mockResolvedValueOnce(jsonRes(200, { revoked: 1 }));
    expect(await store.logoutAll(true)).toBe(1);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))).toEqual({ keepCurrent: true });
    expect(store.signIns.map((s) => s.id)).toEqual(['a']);
  });

  it('logoutAll without keepCurrent clears the list; failure returns null', async () => {
    const store = useAuthStore();
    store.signIns = [signIn('a', true)];
    fetchMock.mockResolvedValueOnce(jsonRes(500, { error: 'x' }));
    expect(await store.logoutAll(false)).toBeNull();
    expect(store.signIns).toHaveLength(1);
    fetchMock.mockResolvedValueOnce(jsonRes(200, { revoked: 1 }));
    expect(await store.logoutAll(false)).toBe(1);
    expect(store.signIns).toEqual([]);
  });

  it('logout posts to /api/auth/logout', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(200, { authenticated: false }));
    const store = useAuthStore();
    expect(await store.logout()).toBe(true);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/auth/logout');
  });

  it('shared-token switch: 409 lists machines, force retries', async () => {
    const store = useAuthStore();
    fetchMock.mockResolvedValueOnce(
      jsonRes(409, { error: 'still used', machinesOnShared: 2, machineIdsOnShared: ['m1', 'm2'] }),
    );
    expect(await store.setSharedTokens(false)).toBe(false);
    expect(store.blockedMachines).toEqual(['m1', 'm2']);
    expect(store.settingsError).toBeNull();

    const next = { sharedTokens: false, machinesOnShared: 2, machineIdsOnShared: ['m1', 'm2'] };
    fetchMock.mockResolvedValueOnce(jsonRes(200, next));
    expect(await store.setSharedTokens(false, true)).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))).toEqual({
      sharedTokens: false,
      force: true,
    });
    expect(store.blockedMachines).toBeNull();
    expect(store.settings).toEqual(next);
  });

  it('fetchSettings records an error on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(500, { error: 'nope' }));
    const store = useAuthStore();
    await store.fetchSettings();
    expect(store.settingsError).toBe('nope');
    expect(store.settings).toBeNull();
  });
});
