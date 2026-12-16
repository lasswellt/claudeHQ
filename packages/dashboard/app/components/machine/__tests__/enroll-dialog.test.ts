import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import EnrollDialog from '../EnrollDialog.vue';

const box = (tag: string) =>
  defineComponent({ setup: (_p, { slots }) => () => h(tag, slots.default?.()) });
const stubs = {
  'v-dialog': box('div'),
  'v-card': box('div'),
  'v-card-title': box('h2'),
  'v-card-text': box('div'),
  'v-card-actions': box('div'),
  'v-alert': box('div'),
  'v-btn': box('button'),
  'v-spacer': box('span'),
};

function codeResponse(code: string, expiresAt: number): Response {
  return { ok: true, status: 201, json: async () => ({ code, expiresAt }) } as Response;
}

function mountOpen(): ReturnType<typeof mount> {
  return mount(EnrollDialog, {
    props: { modelValue: true, machineId: 'box-1' },
    global: { stubs },
  });
}

describe('EnrollDialog', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const nowSec = (): number => Math.floor(Date.now() / 1000);

  it('requests a code for the machine and shows it with the install command', async () => {
    const fetchMock = vi.fn().mockResolvedValue(codeResponse('K7QD-M2XP-9H', nowSec() + 600));
    vi.stubGlobal('fetch', fetchMock);
    const w = mountOpen();
    await flushPromises();

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/enrollment-codes');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({ machineId: 'box-1' });
    expect(w.get('[data-test=code]').text()).toBe('K7QD-M2XP-9H');
    const cmd = w.get('[data-test=command]').text();
    expect(cmd).toContain('scripts/install-agent.sh --hub-url');
    expect(cmd).toContain('--machine-id box-1 --enroll');
    expect(cmd).not.toContain('K7QD');
    w.unmount();
  });

  it('counts down and flags expiry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(codeResponse('AAAA-BBBB-CC', nowSec() + 90)));
    const w = mountOpen();
    await flushPromises();
    expect(w.get('[data-test=countdown]').text()).toContain('1:30');

    vi.advanceTimersByTime(30_000);
    await flushPromises();
    expect(w.get('[data-test=countdown]').text()).toContain('1:00');

    vi.advanceTimersByTime(61_000);
    await flushPromises();
    expect(w.find('[data-test=expired]').exists()).toBe(true);
    w.unmount();
  });

  it('copies the code to the clipboard', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(codeResponse('K7QD-M2XP-9H', nowSec() + 600)));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const w = mountOpen();
    await flushPromises();

    await w.get('[data-test=copy]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('K7QD-M2XP-9H');
    expect(w.get('[data-test=copy]').text()).toBe('Copied');
    w.unmount();
  });

  it('shows the error and retries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Invalid machineId' }) } as Response)
      .mockResolvedValueOnce(codeResponse('RETRY-CODE', nowSec() + 600));
    vi.stubGlobal('fetch', fetchMock);
    const w = mountOpen();
    await flushPromises();
    expect(w.text()).toContain('Invalid machineId');

    await w.get('[data-test=retry]').trigger('click');
    await flushPromises();
    expect(w.get('[data-test=code]').text()).toBe('RETRY-CODE');
    w.unmount();
  });
});
