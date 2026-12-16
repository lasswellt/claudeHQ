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

export type HistoryMode = 'titles' | 'content';

export interface ContentHit extends SessionRecord {
  score: number;
  hit: { seq: number; snippet: string };
}

export interface SnippetPart {
  text: string;
  match: boolean;
}

interface SearchResponse {
  sessions: ContentHit[];
}

/** Hub search page size; a shorter page means no further results. */
const SEARCH_PAGE_SIZE = 20;
const MARK_OPEN = '\u0002';
const MARK_CLOSE = '\u0003';

/** Splits an FTS snippet on its highlight markers so the caller renders matches without v-html. */
export function parseSnippet(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let match = false;
  let buf = '';
  const flush = (): void => {
    if (buf) parts.push({ text: buf, match });
    buf = '';
  };
  for (const ch of snippet) {
    if (ch === MARK_OPEN) {
      flush();
      match = true;
    } else if (ch === MARK_CLOSE) {
      flush();
      match = false;
    } else {
      buf += ch;
    }
  }
  flush();
  return parts;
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

  const mode = ref<HistoryMode>('titles');
  const hits = ref<ContentHit[]>([]);
  const searchPage = ref(0);
  const searchHasMore = ref(false);
  const searching = ref(false);
  const searchError = ref<string | null>(null);
  const searched = ref(false);
  let searchGeneration = 0;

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

  function setFilters(next: Partial<HistoryFilters> & { mode?: HistoryMode }): void {
    if (next.mode !== undefined) mode.value = next.mode;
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

  function searchQueryString(page: number): string {
    const p = new URLSearchParams();
    p.set('q', q.value.trim());
    if (machine.value) p.set('machine', machine.value);
    // The hub filters by project id only; 'no project' has no content-search equivalent.
    if (project.value && project.value !== 'none') p.set('project', project.value);
    const fromTs = dateToEpoch(from.value, false);
    const toTs = dateToEpoch(to.value, true);
    if (fromTs !== undefined) p.set('from', String(fromTs));
    if (toTs !== undefined) p.set('to', String(toTs));
    if (page > 0) p.set('page', String(page));
    return p.toString();
  }

  /** Search stored conversation content for the current filters; `append` loads the next page. */
  async function searchContent(append = false): Promise<void> {
    const gen = ++searchGeneration;
    if (!q.value.trim()) {
      hits.value = [];
      searchPage.value = 0;
      searchHasMore.value = false;
      searchError.value = null;
      searching.value = false;
      searched.value = false;
      return;
    }
    const page = append ? searchPage.value + 1 : 0;
    searching.value = true;
    searchError.value = null;
    try {
      const res = await fetch(`/api/history/search?${searchQueryString(page)}`);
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
      const data = (await res.json()) as SearchResponse;
      if (gen !== searchGeneration) return;
      const seen = new Set(append ? hits.value.map((h) => h.id) : []);
      const fresh = data.sessions.filter((h) => !seen.has(h.id));
      hits.value = append ? [...hits.value, ...fresh] : fresh;
      searchPage.value = page;
      searchHasMore.value = data.sessions.length >= SEARCH_PAGE_SIZE;
      searched.value = true;
    } catch (e) {
      if (gen !== searchGeneration) return;
      searchError.value = e instanceof Error ? e.message : 'Failed to search conversations';
    } finally {
      if (gen === searchGeneration) searching.value = false;
    }
  }

  return {
    mode,
    hits,
    searchHasMore,
    searching,
    searchError,
    searched,
    searchContent,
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
