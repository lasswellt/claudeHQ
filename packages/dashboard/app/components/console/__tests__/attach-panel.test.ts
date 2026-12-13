import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { MachineRecord, SessionRecord } from '@chq/shared/browser';
import AttachPanel from '../AttachPanel.vue';

function makeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  };
}

const tmuxSession = {
  id: 'abc-123',
  machine_id: 'devbox',
  status: 'running',
  source: 'agent',
  kind: 'interactive',
  tmux_target: { socket: 'chq', session: 'chq-0123abcd', pane: '%1' },
} as unknown as SessionRecord;

const bgSession = {
  id: 'def45678-aaaa-4bbb-8ccc-123456789abc',
  machine_id: 'devbox',
  status: 'running',
  source: 'agent_view',
  kind: 'background',
  tmux_target: null,
} as unknown as SessionRecord;

const machine = { id: 'devbox', ssh_host: 'dev.example' } as unknown as MachineRecord;

function panel(session: SessionRecord, touch = false, m: MachineRecord | null = machine) {
  return mount(AttachPanel, { props: { session, machine: m ?? undefined, touch } });
}

describe('AttachPanel', () => {
  let store: Storage;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    store = makeStorage();
    writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('localStorage', store);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the tmux command', () => {
    const w = panel(tmuxSession);
    expect(w.get('[data-attach="command"]').text()).toBe(`ssh -t dev.example tmux -L chq attach -t '=chq-0123abcd'`);
  });

  it('shows the bg command', () => {
    const w = panel(bgSession);
    expect(w.get('[data-attach="command"]').text()).toBe('ssh -t dev.example claude attach def45678');
  });

  it('copies the exact command and shows Copied', async () => {
    const w = panel(bgSession);
    await w.get('[data-attach="copy"]').trigger('click');
    await w.vm.$nextTick();
    expect(writeText).toHaveBeenCalledWith('ssh -t dev.example claude attach def45678');
    expect(w.get('[data-attach="copy"]').text()).toBe('Copied');
  });

  it('shows a fallback message when the clipboard rejects', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    const w = panel(bgSession);
    await w.get('[data-attach="copy"]').trigger('click');
    await w.vm.$nextTick();
    expect(w.find('[data-attach="copy-failed"]').exists()).toBe(true);
  });

  it('shows a fallback message when the clipboard api is missing', async () => {
    vi.stubGlobal('navigator', {});
    const w = panel(bgSession);
    await w.get('[data-attach="copy"]').trigger('click');
    await w.vm.$nextTick();
    expect(w.find('[data-attach="copy-failed"]').exists()).toBe(true);
  });

  it('persists a host edit per machine and updates the command', async () => {
    const w = panel(bgSession);
    await w.get('input').setValue('me@box');
    expect(store.getItem('chq.sshHost.devbox')).toBe('me@box');
    expect(w.get('[data-attach="command"]').text()).toBe('ssh -t me@box claude attach def45678');
  });

  it('starts from the stored host', () => {
    vi.stubGlobal('localStorage', makeStorage({ 'chq.sshHost.devbox': 'saved' }));
    const w = panel(bgSession);
    expect((w.get('input').element as HTMLInputElement).value).toBe('saved');
  });

  it('falls back to the machine id without a machine record', () => {
    const w = panel(bgSession, false, null);
    expect((w.get('input').element as HTMLInputElement).value).toBe('devbox');
  });

  it('disables copy and the link for an invalid host', async () => {
    const w = panel(bgSession);
    await w.get('input').setValue('-oProxyCommand=x');
    expect(w.find('[data-attach="host-error"]').exists()).toBe(true);
    expect(w.get('[data-attach="copy"]').attributes('disabled')).toBeDefined();
    expect(w.get('[data-attach="open"]').attributes('href')).toBeUndefined();
    expect(w.get('[data-attach="open"]').attributes('aria-disabled')).toBe('true');
    expect(store.getItem('chq.sshHost.devbox')).toBeNull();
  });

  it('hides the link on touch', () => {
    expect(panel(bgSession, true).find('[data-attach="open"]').exists()).toBe(false);
  });

  it('link href has no host', () => {
    const href = panel(tmuxSession).get('[data-attach="open"]').attributes('href');
    expect(href).toBe('chq://attach?machine=devbox&kind=tmux&socket=chq&target=chq-0123abcd');
    expect(href).not.toContain('dev.example');
  });

  it('says so when the session cannot be attached', () => {
    const w = panel({ ...bgSession, status: 'completed' } as unknown as SessionRecord);
    expect(w.text()).toContain('This session cannot be attached from a terminal');
    expect(w.find('[data-attach="command"]').exists()).toBe(false);
  });

  it('emits close', async () => {
    const w = panel(bgSession);
    await w.get('[data-attach="close"]').trigger('click');
    expect(w.emitted('close')).toHaveLength(1);
  });
});
