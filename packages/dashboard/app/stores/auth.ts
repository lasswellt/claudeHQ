import { ref } from 'vue';
import { defineStore } from 'pinia';

export interface DashboardSignIn {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  ip: string | null;
  current: boolean;
}

export interface SharedTokenSettings {
  sharedTokens: boolean;
  machinesOnShared: number;
  machineIdsOnShared: string[];
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string') return body.error;
  } catch {
    /* non-JSON body */
  }
  return `HTTP ${res.status}`;
}

function message(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}

export const useAuthStore = defineStore('auth', () => {
  const signIns = ref<DashboardSignIn[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref<string | null>(null);
  const busy = ref(false);
  const actionError = ref<string | null>(null);

  const settings = ref<SharedTokenSettings | null>(null);
  const settingsError = ref<string | null>(null);
  // Set when turning shared tokens off was refused because machines still use them.
  const blockedMachines = ref<string[] | null>(null);

  async function fetchSignIns(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const res = await fetch('/api/auth/sessions', { credentials: 'same-origin' });
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as { sessions: DashboardSignIn[] };
      signIns.value = body.sessions;
      loaded.value = true;
    } catch (e) {
      error.value = message(e, 'Failed to load sign-ins');
    } finally {
      loading.value = false;
    }
  }

  /** Runs a mutating call; returns the parsed body or null after setting actionError. */
  async function act(url: string, init: RequestInit, fallback: string): Promise<unknown> {
    busy.value = true;
    actionError.value = null;
    try {
      const res = await fetch(url, { credentials: 'same-origin', ...init });
      if (!res.ok) throw new Error(await readError(res));
      return await res.json();
    } catch (e) {
      actionError.value = message(e, fallback);
      return null;
    } finally {
      busy.value = false;
    }
  }

  async function revoke(id: string): Promise<boolean> {
    const ok = await act(
      `/api/auth/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      'Failed to revoke',
    );
    if (ok === null) return false;
    signIns.value = signIns.value.filter((s) => s.id !== id);
    return true;
  }

  async function logout(): Promise<boolean> {
    return (await act('/api/auth/logout', { method: 'POST' }, 'Failed to log out')) !== null;
  }

  async function logoutAll(keepCurrent: boolean): Promise<number | null> {
    const body = (await act(
      '/api/auth/logout-all',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keepCurrent }),
      },
      'Failed to log out everywhere',
    )) as { revoked: number } | null;
    if (body === null) return null;
    if (keepCurrent) signIns.value = signIns.value.filter((s) => s.current);
    else signIns.value = [];
    return body.revoked;
  }

  async function fetchSettings(): Promise<void> {
    settingsError.value = null;
    try {
      const res = await fetch('/api/settings/auth', { credentials: 'same-origin' });
      if (!res.ok) throw new Error(await readError(res));
      settings.value = (await res.json()) as SharedTokenSettings;
    } catch (e) {
      settingsError.value = message(e, 'Failed to load token settings');
    }
  }

  async function setSharedTokens(sharedTokens: boolean, force = false): Promise<boolean> {
    busy.value = true;
    settingsError.value = null;
    blockedMachines.value = null;
    try {
      const res = await fetch('/api/settings/auth', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sharedTokens, ...(force ? { force: true } : {}) }),
      });
      if (res.status === 409) {
        const body = (await res.json()) as { machineIdsOnShared?: string[] };
        blockedMachines.value = body.machineIdsOnShared ?? [];
        return false;
      }
      if (!res.ok) throw new Error(await readError(res));
      settings.value = (await res.json()) as SharedTokenSettings;
      return true;
    } catch (e) {
      settingsError.value = message(e, 'Failed to update token settings');
      return false;
    } finally {
      busy.value = false;
    }
  }

  return {
    signIns,
    loading,
    loaded,
    error,
    busy,
    actionError,
    settings,
    settingsError,
    blockedMachines,
    fetchSignIns,
    revoke,
    logout,
    logoutAll,
    fetchSettings,
    setSharedTokens,
  };
});
