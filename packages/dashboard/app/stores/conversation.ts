import { ref, computed } from 'vue';
import { defineStore } from 'pinia';

export type ContentState = 'none' | 'partial' | 'indexed' | 'pruned';

/** A stored transcript message as the hub returns it; `detail` only comes from the single-message route. */
export interface StoredMessage {
  id: number;
  sessionId: string;
  lineOffset: number;
  block: number;
  ts?: number;
  role: string;
  kind: string;
  toolName?: string;
  text: string;
  detail?: string;
  truncated: boolean;
  origBytes?: number;
}

interface MessagesResponse {
  messages: StoredMessage[];
  next?: number;
  contentState: ContentState;
}

const PAGE_SIZE = 100;

async function readJson<T>(res: Response): Promise<T> {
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
  return (await res.json()) as T;
}

export const useConversationStore = defineStore('conversation', () => {
  const sessionId = ref<string | null>(null);
  const kinds = ref<string[]>([]);
  const messages = ref<StoredMessage[]>([]);
  const next = ref<number | null>(null);
  const contentState = ref<ContentState>('none');
  const loading = ref(false);
  const loadingMore = ref(false);
  const error = ref<string | null>(null);
  const loaded = ref(false);
  const detailLoadingId = ref<number | null>(null);
  const detailError = ref<string | null>(null);
  // Guards against an older response overwriting a newer session's result.
  let generation = 0;

  const hasMore = computed(() => next.value !== null);
  const empty = computed(
    () => loaded.value && !loading.value && !error.value && messages.value.length === 0,
  );

  function messagesUrl(id: string, after?: number): string {
    const p = new URLSearchParams();
    p.set('limit', String(PAGE_SIZE));
    if (after !== undefined) p.set('after', String(after));
    if (kinds.value.length > 0) p.set('kinds', kinds.value.join(','));
    return `/api/sessions/${encodeURIComponent(id)}/messages?${p.toString()}`;
  }

  /** Load the first page for a session (optionally filtered by kind), replacing loaded rows. */
  async function fetchMessages(id: string, filterKinds: string[] = []): Promise<void> {
    const gen = ++generation;
    sessionId.value = id;
    kinds.value = filterKinds;
    messages.value = [];
    next.value = null;
    loaded.value = false;
    loading.value = true;
    loadingMore.value = false;
    error.value = null;
    try {
      const data = await readJson<MessagesResponse>(await fetch(messagesUrl(id)));
      if (gen !== generation) return;
      messages.value = data.messages;
      next.value = data.next ?? null;
      contentState.value = data.contentState;
      loaded.value = true;
    } catch (e) {
      if (gen !== generation) return;
      error.value = e instanceof Error ? e.message : 'Failed to fetch messages';
    } finally {
      if (gen === generation) loading.value = false;
    }
  }

  /** Append the next page; no-op without a cursor or while a load is running. */
  async function fetchMore(): Promise<void> {
    const id = sessionId.value;
    const after = next.value;
    if (id === null || after === null || loading.value || loadingMore.value) return;
    const gen = generation;
    loadingMore.value = true;
    error.value = null;
    try {
      const data = await readJson<MessagesResponse>(await fetch(messagesUrl(id, after)));
      if (gen !== generation) return;
      const seen = new Set(messages.value.map((m) => m.id));
      messages.value = [...messages.value, ...data.messages.filter((m) => !seen.has(m.id))];
      next.value = data.next ?? null;
      contentState.value = data.contentState;
    } catch (e) {
      if (gen !== generation) return;
      error.value = e instanceof Error ? e.message : 'Failed to fetch messages';
    } finally {
      if (gen === generation) loadingMore.value = false;
    }
  }

  /** Fetch one message with its `detail` and merge it into the loaded list; null on failure. */
  async function fetchDetail(messageId: number): Promise<StoredMessage | null> {
    const id = sessionId.value;
    if (id === null) return null;
    const gen = generation;
    detailLoadingId.value = messageId;
    detailError.value = null;
    try {
      const url = `/api/sessions/${encodeURIComponent(id)}/messages/${messageId}`;
      const data = await readJson<{ message: StoredMessage }>(await fetch(url));
      if (gen !== generation) return null;
      messages.value = messages.value.map((m) => (m.id === messageId ? data.message : m));
      return data.message;
    } catch (e) {
      if (gen === generation) {
        detailError.value = e instanceof Error ? e.message : 'Failed to fetch message';
      }
      return null;
    } finally {
      if (gen === generation) detailLoadingId.value = null;
    }
  }

  /** Delete the stored content for the current session; true when the hub confirmed. */
  async function forgetContent(): Promise<boolean> {
    const id = sessionId.value;
    if (id === null) return false;
    error.value = null;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/messages`, {
        method: 'DELETE',
      });
      const data = await readJson<{ removed: number; contentState: ContentState }>(res);
      ++generation;
      messages.value = [];
      next.value = null;
      contentState.value = data.contentState;
      return true;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to delete content';
      return false;
    }
  }

  return {
    sessionId,
    kinds,
    messages,
    next,
    contentState,
    loading,
    loadingMore,
    error,
    loaded,
    detailLoadingId,
    detailError,
    hasMore,
    empty,
    fetchMessages,
    fetchMore,
    fetchDetail,
    forgetContent,
  };
});
