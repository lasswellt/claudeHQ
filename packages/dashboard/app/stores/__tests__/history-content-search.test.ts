import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { parseSnippet, useHistoryStore } from '../history';

const OPEN = '\u0002';
const CLOSE = '\u0003';

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function hit(id: string, snippet: string): Record<string, unknown> {
  return {
    id,
    machine_id: 'm1',
    prompt: id,
    status: 'completed',
    created_at: 1,
    score: 1,
    hit: { seq: 7, snippet },
  };
}

describe('parseSnippet', () => {
  it('splits highlight markers into matched and plain parts', () => {
    expect(parseSnippet(`fix the ${OPEN}login${CLOSE} bug`)).toEqual([
      { text: 'fix the ', match: false },
      { text: 'login', match: true },
      { text: ' bug', match: false },
    ]);
  });

  it('keeps markup-looking text as plain text', () => {
    const parts = parseSnippet(`<img src=x onerror=alert(1)> ${OPEN}x${CLOSE}`);
    expect(parts[0]).toEqual({ text: '<img src=x onerror=alert(1)> ', match: false });
    expect(parts[1]).toEqual({ text: 'x', match: true });
  });

  it('returns no parts for an empty snippet', () => {
    expect(parseSnippet('')).toEqual([]);
  });
});

describe('history store content search', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock = vi.fn(async () =>
      jsonRes(200, { sessions: [hit('a', `${OPEN}needle${CLOSE} here`)] }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('queries /api/history/search and stores the hits', async () => {
    const store = useHistoryStore();
    store.setFilters({ q: 'needle' });
    await store.searchContent();
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/api/history/search');
    expect(url).toContain('q=needle');
    expect(store.hits).toHaveLength(1);
    expect(store.searchError).toBeNull();
  });

  it('does not call the hub for an empty query', async () => {
    const store = useHistoryStore();
    store.setFilters({ q: '   ' });
    await store.searchContent();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.hits).toHaveLength(0);
  });

  it('surfaces a hub error', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(400, { error: 'Invalid search' }));
    const store = useHistoryStore();
    store.setFilters({ q: '"' });
    await store.searchContent();
    expect(store.searchError).toBeTruthy();
    expect(store.hits).toHaveLength(0);
  });
});
