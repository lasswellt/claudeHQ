import type { ComponentCustomProperties } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ConversationPanel from '../../session/ConversationPanel.vue';
import { useSessionsStore } from '../../../stores/sessions';
import type { TranscriptMessage } from '@chq/shared/browser';
import type { StoredMessage } from '../../../stores/conversation';
import Conversation from '../Conversation.vue';
import ToolCall from '../ToolCall.vue';

const messages: TranscriptMessage[] = [
  { role: 'user', text: 'Fix the bug' },
  { role: 'assistant', text: 'Looking\nat it' },
  { role: 'tool', toolName: 'Read', text: 'src/a.ts' },
];

describe('Conversation', () => {
  it('labels roles and renders a compact tool line', () => {
    const w = mount(Conversation, { props: { messages } });
    const items = w.findAll('li');
    expect(items).toHaveLength(3);
    expect(items[0]!.text()).toContain('You');
    expect(items[0]!.text()).toContain('Fix the bug');
    expect(items[1]!.text()).toContain('Claude');
    expect(items[2]!.text()).toBe('Read src/a.ts');
  });

  it('shows the truncated note only when truncated', () => {
    const on = mount(Conversation, { props: { messages, truncated: true } });
    expect(on.text()).toContain('Showing the most recent part of a long conversation');
    const off = mount(Conversation, { props: { messages } });
    expect(off.text()).not.toContain('Showing the most recent part');
  });

  it('renders loading, empty and error states', async () => {
    const loading = mount(Conversation, { props: { messages: [], loading: true } });
    expect(loading.text()).toContain('Loading');
    const empty = mount(Conversation, { props: { messages: [] } });
    expect(empty.text()).toContain('No messages yet');
    const err = mount(Conversation, { props: { messages: [], error: 'boom' } });
    expect(err.text()).toContain('boom');
    await err.find('button').trigger('click');
    expect(err.emitted('retry')).toHaveLength(1);
  });

  it('does not interpret text as HTML', () => {
    const w = mount(Conversation, {
      props: { messages: [{ role: 'assistant', text: '<img src=x onerror=alert(1)><b>hi</b>' }] },
    });
    expect(w.find('img').exists()).toBe(false);
    expect(w.find('b').exists()).toBe(false);
    expect(w.text()).toContain('<b>hi</b>');
  });
});

function stored(over: Partial<StoredMessage> & { id: number }): StoredMessage {
  return {
    sessionId: 's1',
    lineOffset: over.id * 10,
    block: 0,
    role: 'assistant',
    kind: 'text',
    text: '',
    truncated: false,
    ...over,
  };
}

describe('Conversation (stored content)', () => {
  it('shows tool calls collapsed and expands lazily', async () => {
    const rows = [
      stored({ id: 1, role: 'user', kind: 'prompt', text: 'Fix it' }),
      stored({ id: 2, kind: 'tool_use', toolName: 'Read', text: 'src/a.ts' }),
    ];
    const w = mount(Conversation, { props: { messages: [], stored: rows } });
    expect(w.findAll('li')).toHaveLength(2);
    expect(w.find('pre').exists()).toBe(false);
    await w.find('button[aria-expanded]').trigger('click');
    expect(w.emitted('expand')).toEqual([[2]]);
  });

  it('renders an Edit as removed and added lines, as text', async () => {
    const detail = JSON.stringify({
      file_path: 'src/a.ts',
      old_string: 'const a = 1;',
      new_string: '<b>x</b>\nconst a = 2;',
    });
    const call = stored({ id: 3, kind: 'tool_use', toolName: 'Edit', text: 'src/a.ts', detail });
    const w = mount(ToolCall, { props: { message: call } });
    await w.find('button').trigger('click');
    const lines = w.findAll('.tool-call__line');
    expect(lines.map((l) => l.text())).toEqual(['- const a = 1;', '+ <b>x</b>', '+ const a = 2;']);
    expect(lines[0]!.classes()).toContain('tool-call__line--del');
    expect(lines[1]!.classes()).toContain('tool-call__line--add');
    expect(w.find('b').exists()).toBe(false);
    expect(w.emitted('expand')).toBeUndefined();
  });

  it('shows a result error and the loading state of a fetch', async () => {
    const call = stored({ id: 4, role: 'user', kind: 'tool_result', text: 'error' });
    const w = mount(ToolCall, { props: { message: call, loading: true } });
    expect(w.text()).toContain('Error');
    await w.find('button').trigger('click');
    expect(w.text()).toContain('Loading');
    await w.setProps({ loading: false, error: 'HTTP 500' });
    expect(w.text()).toContain('HTTP 500');
  });

  it('marks the deep-linked message and offers more', async () => {
    const rows = [stored({ id: 5, text: 'one' }), stored({ id: 6, text: 'two' })];
    const w = mount(Conversation, {
      props: { messages: [], stored: rows, highlightId: 6, hasMore: true },
    });
    expect(w.find('[data-message-id="6"]').classes()).toContain('conversation__item--hit');
    expect(w.find('[data-message-id="5"]').classes()).not.toContain('conversation__item--hit');
    await w.find('.conversation__more').trigger('click');
    expect(w.emitted('more')).toHaveLength(1);
  });

  it('shows the empty state for an empty stored list', () => {
    const w = mount(Conversation, { props: { messages: [], stored: [] } });
    expect(w.text()).toContain('No messages yet');
  });
});

describe('ConversationPanel (stored content)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(body: unknown): Response {
    return { ok: true, status: 200, json: async () => body } as Response;
  }

  function setup(contentState: string, query: Record<string, string> = {}) {
    const pinia = createPinia();
    setActivePinia(pinia);
    useSessionsStore().sessions = [{ id: 's1', machine_id: 'm1' } as never];
    const first = [stored({ id: 1, text: 'first' })];
    const second = [stored({ id: 7, text: 'target' })];
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/transcript')) return jsonResponse({ messages: [], truncated: false });
      if (url.includes('after=1')) return jsonResponse({ messages: second, contentState });
      return jsonResponse({ messages: first, next: 1, contentState });
    });
    vi.stubGlobal('fetch', fetchMock);
    const w = mount(ConversationPanel, {
      props: { sessionId: 's1' },
      global: {
        plugins: [pinia],
        config: {
          globalProperties: { $route: { query } } as unknown as ComponentCustomProperties,
        },
      },
    });
    return { w, fetchMock };
  }

  it('reads stored messages and does not fetch the live tail', async () => {
    const { w, fetchMock } = setup('indexed');
    await flushPromises();
    expect(w.text()).toContain('first');
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.some((u) => u.includes('/transcript'))).toBe(false);
  });

  it('pages forward to a deep-linked message and marks it', async () => {
    const { w } = setup('indexed', { message: '7' });
    await flushPromises();
    expect(w.text()).toContain('target');
    expect(w.find('[data-message-id="7"]').classes()).toContain('conversation__item--hit');
  });

  it('falls back to the live tail when nothing is stored', async () => {
    const { w, fetchMock } = setup('none');
    await flushPromises();
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.some((u) => u.includes('/transcript'))).toBe(true);
    expect(w.text()).toContain('No messages yet');
  });
});
