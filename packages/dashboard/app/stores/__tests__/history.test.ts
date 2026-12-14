import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useHistoryStore } from '../history';

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function sess(id: string): Record<string, unknown> {
  return { id, machine_id: 'm1', prompt: id, status: 'completed', created_at: 1 };
}

describe('history store', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock = vi.fn(async () => jsonRes(200, { sessions: [sess('a')], nextCursor: 'c1' }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds the query from filters and defaults origin to cli', async () => {
    const store = useHistoryStore();
    store.setFilters({ q: ' foo ', machine: 'm 1' });
    await store.fetchPage();
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/api/history?');
    expect(url).toContain('q=foo');
    expect(url).toContain('machine=m+1');
    expect(url).toContain('origin=cli');
    expect(url).not.toContain('cursor=');
    expect(store.items).toHaveLength(1);
    expect(store.hasMore).toBe(true);
  });

  it('sends origin=all when programmatic runs are shown', async () => {
    const store = useHistoryStore();
    store.setFilters({ origin: 'all' });
    await store.fetchPage();
    expect(String(fetchMock.mock.calls[0]![0])).toContain('origin=all');
  });

  it('fetchMore appends with the cursor and drops duplicates', async () => {
    const store = useHistoryStore();
    await store.fetchPage();
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [sess('a'), sess('b')] }));
    await store.fetchMore();
    expect(String(fetchMock.mock.calls[1]![0])).toContain('cursor=c1');
    expect(store.items.map((s) => s.id)).toEqual(['a', 'b']);
    expect(store.hasMore).toBe(false);
  });

  it('reports empty after an empty page', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(200, { sessions: [] }));
    const store = useHistoryStore();
    await store.fetchPage();
    expect(store.empty).toBe(true);
    expect(store.error).toBeNull();
  });

  it('surfaces the server error and recovers on retry', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(400, { error: 'Invalid cursor' }));
    const store = useHistoryStore();
    await store.fetchPage();
    expect(store.error).toBe('Invalid cursor');
    expect(store.empty).toBe(false);
    await store.fetchPage();
    expect(store.error).toBeNull();
    expect(store.items).toHaveLength(1);
  });
});
