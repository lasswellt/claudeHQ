import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useConversationStore } from '../conversation';
import type { StoredMessage } from '../conversation';

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function msg(id: number, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id,
    sessionId: 's1',
    lineOffset: id,
    block: 0,
    role: 'user',
    kind: 'text',
    text: `m${id}`,
    truncated: false,
    ...over,
  };
}

describe('conversation store', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock = vi.fn(async () =>
      jsonRes(200, { messages: [msg(1), msg(2)], next: 2, contentState: 'partial' }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads the first page with limit and kinds', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s 1', ['text', 'tool_use']);
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/api/sessions/s%201/messages?');
    expect(url).toContain('limit=100');
    expect(url).toContain('kinds=text%2Ctool_use');
    expect(url).not.toContain('after=');
    expect(store.messages).toHaveLength(2);
    expect(store.hasMore).toBe(true);
    expect(store.contentState).toBe('partial');
  });

  it('fetchMore passes after=next, appends without duplicates, and ends', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s1');
    fetchMock.mockResolvedValueOnce(
      jsonRes(200, { messages: [msg(2), msg(3)], contentState: 'indexed' }),
    );
    await store.fetchMore();
    expect(String(fetchMock.mock.calls[1]![0])).toContain('after=2');
    expect(store.messages.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(store.hasMore).toBe(false);
    expect(store.contentState).toBe('indexed');
    await store.fetchMore();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports empty when a session has no stored messages', async () => {
    fetchMock.mockResolvedValue(jsonRes(200, { messages: [], contentState: 'none' }));
    const store = useConversationStore();
    await store.fetchMessages('s1');
    expect(store.empty).toBe(true);
  });

  it('surfaces the server error and clears it on retry', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(404, { error: 'Session not found' }));
    const store = useConversationStore();
    await store.fetchMessages('nope');
    expect(store.error).toBe('Session not found');
    expect(store.empty).toBe(false);
    await store.fetchMessages('s1');
    expect(store.error).toBeNull();
    expect(store.messages).toHaveLength(2);
  });

  it('ignores a stale response after switching session', async () => {
    let release: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = resolve)),
    );
    const store = useConversationStore();
    const first = store.fetchMessages('old');
    await store.fetchMessages('new');
    release(jsonRes(200, { messages: [msg(99)], contentState: 'indexed' }));
    await first;
    expect(store.sessionId).toBe('new');
    expect(store.messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it('fetchDetail merges the detailed message into the list', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s1');
    fetchMock.mockResolvedValueOnce(jsonRes(200, { message: msg(2, { detail: 'full body' }) }));
    const got = await store.fetchDetail(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe('/api/sessions/s1/messages/2');
    expect(got?.detail).toBe('full body');
    expect(store.messages[1]?.detail).toBe('full body');
    expect(store.detailLoadingId).toBeNull();
  });

  it('fetchDetail records an error and returns null', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s1');
    fetchMock.mockResolvedValueOnce(jsonRes(404, { error: 'Message not found' }));
    expect(await store.fetchDetail(7)).toBeNull();
    expect(store.detailError).toBe('Message not found');
    expect(store.messages).toHaveLength(2);
  });

  it('forgetContent sends DELETE and clears the list as pruned', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s1');
    fetchMock.mockResolvedValueOnce(jsonRes(200, { removed: 2, contentState: 'pruned' }));
    expect(await store.forgetContent()).toBe(true);
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toBe('/api/sessions/s1/messages');
    expect((init as RequestInit).method).toBe('DELETE');
    expect(store.messages).toEqual([]);
    expect(store.contentState).toBe('pruned');
  });

  it('forgetContent keeps messages and sets error on failure', async () => {
    const store = useConversationStore();
    await store.fetchMessages('s1');
    fetchMock.mockResolvedValueOnce(jsonRes(500, { error: 'boom' }));
    expect(await store.forgetContent()).toBe(false);
    expect(store.error).toBe('boom');
    expect(store.messages).toHaveLength(2);
  });
});
