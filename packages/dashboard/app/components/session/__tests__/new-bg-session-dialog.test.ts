import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import type { MachineRecord } from '@chq/shared/browser';
import NewBgSessionDialog from '../NewBgSessionDialog.vue';
import ProjectPicker from '../../project/ProjectPicker.vue';
import { useProjectsStore } from '../../../stores/projects';
import { useMachinesStore } from '../../../stores/machines';

// Vuetify is not installed in the test app: plain stand-ins that render their default slot.
const box = (tag: string) =>
  defineComponent({ setup: (_p, { slots }) => () => h(tag, slots.default?.()) });
const vuetifyStubs = {
  'v-dialog': box('div'),
  'v-card': box('div'),
  'v-card-title': box('h2'),
  'v-card-text': box('div'),
  'v-card-actions': box('div'),
  'v-alert': box('div'),
  'v-select': box('div'),
  'v-text-field': box('div'),
  'v-textarea': box('div'),
  'v-btn': box('button'),
  'v-spacer': box('span'),
  'v-snackbar': box('div'),
};

const projects = [
  {
    id: 'p-alpha',
    name: 'alpha',
    locations: [{ machineId: 'm1', path: '/code/alpha', kind: 'main', isGit: true, missing: false }],
    stats: { liveCount: 0, waitingCount: 0, sessionCount: 0 },
  },
  {
    id: 'p-beta',
    name: 'beta',
    locations: [{ machineId: 'm1', path: '/code/beta', kind: 'main', isGit: true, missing: false }],
    stats: { liveCount: 0, waitingCount: 0, sessionCount: 0 },
  },
];

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function mountDialog(props: { initialProjectId?: string }) {
  return mount(NewBgSessionDialog, {
    props: { modelValue: true, ...props },
    global: { components: vuetifyStubs },
  });
}

describe('NewBgSessionDialog initialProjectId', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/projects' ? jsonResponse({ projects, machines: [] }) : jsonResponse({}),
      ),
    );
    useMachinesStore().machines = [
      { id: 'm1', display_name: 'one', status: 'online' },
    ] as unknown as MachineRecord[];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preselects the project once the list has loaded', async () => {
    const w = mountDialog({ initialProjectId: 'p-beta' });
    await flushPromises();
    expect(w.findComponent(ProjectPicker).props('modelValue')).toBe('p-beta');
    expect(w.find('.picker-item.selected').text()).toContain('beta');
  });

  it('preselects immediately when the project is already loaded', async () => {
    useProjectsStore().projects = projects;
    const w = mountDialog({ initialProjectId: 'p-alpha' });
    expect(w.findComponent(ProjectPicker).props('modelValue')).toBe('p-alpha');
  });

  it('leaves the picker empty when the project does not exist', async () => {
    const w = mountDialog({ initialProjectId: 'p-missing' });
    await flushPromises();
    expect(w.findComponent(ProjectPicker).props('modelValue')).toBeNull();
    expect(w.find('.picker-item.selected').exists()).toBe(false);
  });

  it('leaves the picker empty without initialProjectId', async () => {
    const w = mountDialog({});
    await flushPromises();
    expect(w.findComponent(ProjectPicker).props('modelValue')).toBeNull();
  });
});
