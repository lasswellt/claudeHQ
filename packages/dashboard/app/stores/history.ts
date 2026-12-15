import { ref, computed } from 'vue';
import { defineStore } from 'pinia';
import type { SessionRecord } from '@chq/shared/browser';
import type { ProjectScope } from '../utils/projectScope';

export type HistoryOrigin = 'cli' | 'all';

export interface HistoryFilters {
  q: string;
  machine: string;
  from: string;
  to: string;
  origin: HistoryOrigin;
  project: ProjectScope;
}

interface HistoryResponse {
  sessions: SessionRecord[];
  nextCursor?: string;
}

const PAGE_SIZE = 50;

export const useHistoryStore = defineStore('history', () => {
  const q = ref('');
  const machine = ref('');
  const from = ref('');
  const to = ref('');
  const origin = ref<HistoryOrigin>('cli');
  const project = ref<ProjectScope>('');

  const items = ref<SessionRecord[]>([]);
  const nextCursor = ref<string | null>(null);
  const loading = ref(false);
  const loadingMore = ref(false);
  const error = ref<string | null>(null);
  const loaded = ref(false);
  // Guards against an older response overwriting a newer query's result.
  let generation = 0;

  const hasMore = computed(() => nextCursor.value !== null);
  const empty = computed(
    () => loaded.value && !loading.value && !error.value && items.value.length === 0,
  );

  function setFilters(next: Partial<HistoryFilters>): void {
    if (next.q !== undefined) q.value = next.q;
    if (next.machine !== undefined) machine.value = next.machine;
    if (next.from !== undefined) from.value = next.from;
    if (next.to !== undefined) to.value = next.to;
    if (next.origin !== undefined) origin.value = next.origin;
    if (next.project !== undefined) project.value = next.project;
  }

  function buildQuery(cursor?: string): string {
    const p = new URLSearchParams();
    if (q.value.trim()) p.set('q', q.value.trim());
    if (machine.value) p.set('machine', machine.value);
    if (project.value) p.set('project', project.value);
    const fromTs = dateToEpoch(from.value, false);
    const toTs = dateToEpoch(to.value, true);
    if (fromTs !== undefined) p.set('from', String(fromTs));
    if (toTs !== undefined) p.set('to', String(toTs));
    p.set('origin', origin.value);
    p.set('limit', String(PAGE_SIZE));
    if (cursor) p.set('cursor', cursor);
    return p.toString();
  }

  /** `YYYY-MM-DD` to epoch seconds, local time; end-of-day when `endOfDay`. */
  function dateToEpoch(value: string, endOfDay: boolean): number | undefined {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
    const d = new Date(`${value}T${endOfDay ? '23:59:59' : '00:00:00'}`);
    const t = Math.floor(d.getTime() / 1000);
    return Number.isFinite(t) && t >= 0 ? t : undefined;
  }

  async function request(cursor?: string): Promise<HistoryResponse> {
    const res = await fetch(`/api/history?${buildQuery(cursor)}`);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) msg = data.error;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(msg);
    }
    return (await res.json()) as HistoryResponse;
  }

  /** Load the first page for the current filters, replacing any loaded rows. */
  async function fetchPage(): Promise<void> {
    const gen = ++generation;
    loading.value = true;
    loadingMore.value = false;
    error.value = null;
    try {
      const data = await request();
      if (gen !== generation) return;
      items.value = data.sessions;
      nextCursor.value = data.nextCursor ?? null;
      loaded.value = true;
    } catch (e) {
      if (gen !== generation) return;
      error.value = e instanceof Error ? e.message : 'Failed to fetch history';
    } finally {
      if (gen === generation) loading.value = false;
    }
  }

  /** Append the next page; no-op without a cursor or while a load is running. */
  async function fetchMore(): Promise<void> {
    const cursor = nextCursor.value;
    if (!cursor || loading.value || loadingMore.value) return;
    const gen = generation;
    loadingMore.value = true;
    error.value = null;
    try {
      const data = await request(cursor);
      if (gen !== generation) return;
      const seen = new Set(items.value.map((s) => s.id));
      items.value = [...items.value, ...data.sessions.filter((s) => !seen.has(s.id))];
      nextCursor.value = data.nextCursor ?? null;
    } catch (e) {
      if (gen !== generation) return;
      error.value = e instanceof Error ? e.message : 'Failed to fetch history';
    } finally {
      if (gen === generation) loadingMore.value = false;
    }
  }

  return {
    q,
    machine,
    from,
    to,
    origin,
    project,
    items,
    nextCursor,
    loading,
    loadingMore,
    error,
    loaded,
    hasMore,
    empty,
    setFilters,
    fetchPage,
    fetchMore,
  };
});
