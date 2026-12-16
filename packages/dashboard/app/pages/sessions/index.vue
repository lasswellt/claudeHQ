<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import type { SessionRecord } from '@chq/shared/browser';
import type { ContentHit } from '../../stores/history';
import { useHistoryStore, parseSnippet } from '../../stores/history';
import { useSessionsStore } from '../../stores/sessions';
import { useMachinesStore } from '../../stores/machines';
import { useProjectsStore } from '../../stores/projects';
import { matchesScope, parseScope, SCOPE_NONE } from '../../utils/projectScope';
import { useWebSocket } from '../../composables/useWebSocket';
import NewBgSessionDialog from '../../components/session/NewBgSessionDialog.vue';

definePageMeta({ layout: 'default' });

const router = useRouter();
const route = useRoute();
const historyStore = useHistoryStore();
const sessionsStore = useSessionsStore();
const machinesStore = useMachinesStore();
const projectsStore = useProjectsStore();
const search = ref('');
// Open on what needs watching: waiting and running together.
const tab = ref(route.query.tab === 'history' ? 'history' : 'active');
const machineFilter = ref<string>('');
// Project scope ('' all, 'none' no project, else a project id) is shared by both tabs and kept in the URL.
const projectScope = ref(parseScope(route.query.project));
historyStore.setFilters({ project: projectScope.value });
const now = ref(Math.floor(Date.now() / 1000));
const { onMessage } = useWebSocket();
let tick: ReturnType<typeof setInterval> | null = null;
const unsubscribers: Array<() => void> = [];

function queryString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// History filters live in the URL so a filtered view can be shared or reloaded.
function syncUrl(): void {
  const query: Record<string, string> = {};
  if (projectScope.value) query.project = projectScope.value;
  if (tab.value === 'history') {
    query.tab = 'history';
    if (historyStore.q) query.q = historyStore.q;
    if (historyStore.machine) query.machine = historyStore.machine;
    if (historyStore.from) query.from = historyStore.from;
    if (historyStore.to) query.to = historyStore.to;
    if (historyStore.origin === 'all') query.origin = 'all';
    if (historyStore.mode === 'content') query.mode = 'content';
  }
  void router.replace({ query });
}

let historyTimer: ReturnType<typeof setTimeout> | null = null;
function historyChanged(): void {
  if (tab.value !== 'history') return;
  if (historyTimer) clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    historyTimer = null;
    syncUrl();
    runHistory();
  }, 300);
}

function runHistory(): void {
  if (historyStore.mode === 'content') void historyStore.searchContent();
  else void historyStore.fetchPage();
}

watch(
  () => [
    historyStore.q,
    historyStore.machine,
    historyStore.from,
    historyStore.to,
    historyStore.origin,
    historyStore.project,
    historyStore.mode,
  ],
  historyChanged,
);

watch(projectScope, (v) => {
  historyStore.setFilters({ project: v });
  if (tab.value !== 'history') syncUrl();
});

watch(tab, (t) => {
  syncUrl();
  if (t === 'history') runHistory();
});

const showProgrammatic = computed({
  get: () => historyStore.origin === 'all',
  set: (v: boolean) => historyStore.setFilters({ origin: v ? 'all' : 'cli' }),
});

const projectOptions = computed(() => {
  const list = [...projectsStore.projects].sort((a, b) => a.name.localeCompare(b.name));
  const scope = projectScope.value;
  if (scope && scope !== SCOPE_NONE && !list.some((p) => p.id === scope)) {
    // Linked from a URL before the project list has loaded (or for a project that is gone).
    return [...list, { id: scope, name: projectsStore.projectName(scope) ?? 'Unknown project' }];
  }
  return list;
});

const scopeLabel = computed<string>(() =>
  projectScope.value === SCOPE_NONE
    ? 'No project'
    : (projectsStore.projectName(projectScope.value) ?? 'this project'),
);

function emptyText(fallback: string): string {
  if (!projectScope.value) return fallback;
  return projectScope.value === SCOPE_NONE
    ? 'No sessions without a project.'
    : `No sessions in ${scopeLabel.value}.`;
}

function projectOf(s: SessionRecord): string | undefined {
  return projectsStore.projectName(s.project_id);
}

function historyRow(s: SessionRecord): SessionRecord {
  const title = (s as SessionRecord & { title?: string }).title;
  return title ? { ...s, display_name: title } : s;
}

function historyMeta(s: SessionRecord): string {
  const parts = [machineName(s.machine_id)];
  if (s.cwd) parts.push(s.cwd);
  const last =
    (s as SessionRecord & { last_message_at?: number }).last_message_at ?? s.last_activity_at;
  if (last) parts.push(new Date(last * 1000).toLocaleString());
  const turns = (s as SessionRecord & { turn_count?: number }).turn_count;
  if (turns !== undefined) parts.push(`${turns} ${turns === 1 ? 'turn' : 'turns'}`);
  return parts.join(' · ');
}

onMounted(() => {
  if (route.query.tab === 'history') {
    historyStore.setFilters({
      q: queryString(route.query.q),
      machine: queryString(route.query.machine),
      from: queryString(route.query.from),
      to: queryString(route.query.to),
      origin: route.query.origin === 'all' ? 'all' : 'cli',
      mode: route.query.mode === 'content' ? 'content' : 'titles',
    });
    runHistory();
  }
  sessionsStore.fetchSessions();
  machinesStore.fetchMachines();
  void projectsStore.fetchProjects();
  tick = setInterval(() => {
    now.value = Math.floor(Date.now() / 1000);
  }, 30_000);
  unsubscribers.push(
    onMessage('attention:upserted', () => sessionsStore.refetchSoon()),
    onMessage('attention:resolved', () => sessionsStore.refetchSoon()),
    // The hub relinks sessions to projects on a projects update, so session rows are stale too.
    onMessage('projects:updated', () => {
      projectsStore.handleUpdated();
      sessionsStore.refetchSoon();
    }),
  );
});

onUnmounted(() => {
  if (tick) clearInterval(tick);
  if (historyTimer) clearTimeout(historyTimer);
  for (const off of unsubscribers.splice(0)) off();
});

// Waiting first; a session in both groups is listed once.
const activeSessions = computed(() => {
  const seen = new Set<string>();
  return [...sessionsStore.waitingSessions, ...sessionsStore.runningSessions].filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
});

const tabItems = computed(() => [
  { key: 'active', label: 'Active', count: activeSessions.value.length },
  { key: 'waiting', label: 'Waiting', count: sessionsStore.groupCounts.waiting },
  { key: 'running', label: 'Running', count: sessionsStore.groupCounts.running },
  { key: 'finished', label: 'Finished', count: sessionsStore.groupCounts.finished },
  { key: 'all', label: 'All', count: sessionsStore.groupCounts.all },
  { key: 'history', label: 'History' },
]);

function machineName(id: string): string {
  return machinesStore.machineById.get(id)?.display_name ?? id;
}

const showNew = ref(false);

function onStarted(payload: { sessionId?: string }): void {
  if (payload.sessionId) void router.push(`/sessions/${payload.sessionId}`);
  else void sessionsStore.fetchSessions();
}

// CAP-010: start from the tab's group, narrow by the store's selected tags,
// then layer machine and search filters on top.
const filteredSessions = computed(() => {
  const groups: Record<string, typeof sessionsStore.sessions> = {
    active: activeSessions.value,
    waiting: sessionsStore.waitingSessions,
    running: sessionsStore.runningSessions,
    finished: sessionsStore.finishedSessions,
  };
  const group = groups[tab.value] ?? sessionsStore.sessions;
  const tagged = new Set(sessionsStore.filteredSessions.map((s) => s.id));
  let result = group.filter(
    (s) => tagged.has(s.id) && matchesScope(s.project_id, projectScope.value),
  );

  if (machineFilter.value) {
    result = result.filter((s) => s.machine_id === machineFilter.value);
  }
  if (search.value) {
    const q = search.value.toLowerCase();
    result = result.filter(
      (s) =>
        s.prompt.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.machine_id.toLowerCase().includes(q) ||
        (s.display_name ?? '').toLowerCase().includes(q),
    );
  }
  return result;
});

const uniqueMachines = computed(() => [
  ...new Set(sessionsStore.sessions.map((s) => s.machine_id)),
]);

function hitMeta(s: ContentHit): string {
  return historyMeta(s);
}

function openHit(s: ContentHit): void {
  void router.push({ path: `/sessions/${s.id}`, query: { message: String(s.hit.seq) } });
}

const contentEmptyText = computed<string>(() =>
  historyStore.q.trim()
    ? emptyText('No conversations match this search.')
    : 'Type to search the text of past conversations.',
);

function goToSession(id: string): void {
  void router.push(`/sessions/${id}`);
}

// The session page owns the resume confirm strip; ?resume=1 opens it.
function resumeFromRow(id: string): void {
  void router.push({ path: `/sessions/${id}`, query: { resume: '1' } });
}
</script>

<template>
  <div class="sessions">
    <header class="sessions__header">
      <h1 class="sessions__title">Sessions</h1>
      <button type="button" class="sessions__btn" @click="showNew = true">New session</button>
      <NuxtLink to="/sessions/grid" class="sessions__btn">Grid</NuxtLink>
    </header>

    <div class="sessions__filters">
      <label class="sessions__field">
        <span>Project</span>
        <select v-model="projectScope">
          <option value="">All projects</option>
          <option :value="SCOPE_NONE">No project</option>
          <option v-for="p in projectOptions" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
      </label>
    </div>

    <ConsoleUnderlineTabs v-model="tab" :items="tabItems" label="Session filter" />

    <div v-if="tab === 'history'" class="sessions__filters">
      <label class="sessions__field">
        <span>Search in</span>
        <select v-model="historyStore.mode">
          <option value="titles">Titles and prompts</option>
          <option value="content">Conversation text</option>
        </select>
      </label>
      <label class="sessions__field">
        <span>Search</span>
        <input
          v-model="historyStore.q"
          type="search"
          :placeholder="
            historyStore.mode === 'content' ? 'Words in the conversation' : 'Title, prompt, folder'
          "
        />
      </label>
      <label class="sessions__field">
        <span>Machine</span>
        <select v-model="historyStore.machine">
          <option value="">All machines</option>
          <option v-for="m in machinesStore.machines" :key="m.id" :value="m.id">
            {{ m.display_name ?? m.id }}
          </option>
        </select>
      </label>
      <label class="sessions__field">
        <span>From</span>
        <input v-model="historyStore.from" type="date" />
      </label>
      <label class="sessions__field">
        <span>To</span>
        <input v-model="historyStore.to" type="date" />
      </label>
      <label class="sessions__check">
        <input v-model="showProgrammatic" type="checkbox" />
        <span>Show programmatic runs</span>
      </label>
    </div>

    <ConsoleRowList
      v-if="tab === 'history' && historyStore.mode === 'content'"
      :loading="historyStore.searching && historyStore.hits.length === 0"
      :error="
        historyStore.searchError && historyStore.hits.length === 0
          ? `Search failed: ${historyStore.searchError}`
          : null
      "
      :empty="historyStore.hits.length === 0"
      :empty-text="contentEmptyText"
      @retry="historyStore.searchContent()"
    >
      <template v-for="s in historyStore.hits" :key="s.id">
        <ConsoleSessionRow
          :session="historyRow(s)"
          :machine-name="hitMeta(s)"
          :project-name="projectOf(s)"
          :now="now"
          @open="openHit(s)"
          @resume="resumeFromRow"
        />
        <li class="sessions__snippet" data-test="content-snippet">
          <template v-for="(part, i) in parseSnippet(s.hit.snippet)" :key="i">
            <mark v-if="part.match">{{ part.text }}</mark>
            <template v-else>{{ part.text }}</template>
          </template>
        </li>
      </template>
    </ConsoleRowList>
    <p
      v-if="
        tab === 'history' &&
        historyStore.mode === 'content' &&
        historyStore.searchError &&
        historyStore.hits.length > 0
      "
      class="sessions__note"
      role="alert"
    >
      {{ historyStore.searchError }}
    </p>
    <button
      v-if="tab === 'history' && historyStore.mode === 'content' && historyStore.searchHasMore"
      type="button"
      class="sessions__btn"
      :disabled="historyStore.searching"
      @click="historyStore.searchContent(true)"
    >
      {{ historyStore.searching ? 'Loading' : 'More results' }}
    </button>

    <ConsoleRowList
      v-if="tab === 'history' && historyStore.mode === 'titles'"
      :loading="historyStore.loading && historyStore.items.length === 0"
      :error="
        historyStore.error && historyStore.items.length === 0
          ? `Failed to load history: ${historyStore.error}`
          : null
      "
      :empty="historyStore.items.length === 0"
      :empty-text="emptyText('No past sessions match these filters.')"
      @retry="historyStore.fetchPage()"
    >
      <ConsoleSessionRow
        v-for="s in historyStore.items"
        :key="s.id"
        :session="historyRow(s)"
        :machine-name="historyMeta(s)"
        :project-name="projectOf(s)"
        :now="now"
        @open="goToSession"
        @resume="resumeFromRow"
      />
    </ConsoleRowList>
    <p
      v-if="
        tab === 'history' &&
        historyStore.mode === 'titles' &&
        historyStore.error &&
        historyStore.items.length > 0
      "
      class="sessions__note"
      role="alert"
    >
      {{ historyStore.error }}
    </p>
    <button
      v-if="tab === 'history' && historyStore.mode === 'titles' && historyStore.hasMore"
      type="button"
      class="sessions__btn"
      :disabled="historyStore.loadingMore"
      @click="historyStore.fetchMore()"
    >
      {{ historyStore.loadingMore ? 'Loading' : 'Load more' }}
    </button>

    <div v-if="tab !== 'history'" class="sessions__filters">
      <label class="sessions__field">
        <span>Search</span>
        <input v-model="search" type="search" placeholder="Prompts, IDs, machines" />
      </label>
      <label class="sessions__field">
        <span>Machine</span>
        <select v-model="machineFilter">
          <option value="">All machines</option>
          <option v-for="m in uniqueMachines" :key="m" :value="m">{{ machineName(m) }}</option>
        </select>
      </label>
    </div>

    <div
      v-if="tab !== 'history' && sessionsStore.allTags.length > 0"
      class="sessions__tags"
      role="group"
      aria-label="Tags"
    >
      <button
        type="button"
        class="sessions__tag"
        :aria-pressed="sessionsStore.selectedTags.length === 0"
        @click="sessionsStore.clearTagFilter()"
      >
        All tags
      </button>
      <button
        v-for="t in sessionsStore.allTags"
        :key="t"
        type="button"
        class="sessions__tag"
        :aria-pressed="sessionsStore.selectedTags.includes(t)"
        @click="sessionsStore.toggleTag(t)"
      >
        {{ t }}
      </button>
    </div>

    <ConsoleRowList
      v-if="tab !== 'history'"
      :loading="sessionsStore.loading && sessionsStore.sessions.length === 0"
      :error="sessionsStore.error ? `Failed to load sessions: ${sessionsStore.error}` : null"
      :empty="filteredSessions.length === 0"
      :empty-text="emptyText('No sessions here. Start one with New session.')"
      @retry="sessionsStore.fetchSessions()"
    >
      <ConsoleSessionRow
        v-for="s in filteredSessions"
        :key="s.id"
        :session="s"
        :machine-name="machineName(s.machine_id)"
        :project-name="projectOf(s)"
        :now="now"
        @open="goToSession"
        @resume="resumeFromRow"
      />
    </ConsoleRowList>

    <NewBgSessionDialog v-model="showNew" @started="onStarted" />
  </div>
</template>

<style scoped>
.sessions {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 960px;
  min-width: 0;
  margin: 0 auto;
  overflow-x: hidden;
}
.sessions__header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sessions__title {
  flex-grow: 1;
  margin: 0;
  font-size: 24px;
  font-weight: 500;
  line-height: 1.2;
}
.sessions__btn,
.sessions__tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.sessions__tag[aria-pressed='true'] {
  border-color: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-primary));
}
.sessions__filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}
.sessions__field {
  display: flex;
  flex: 1 1 200px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  font-size: 13px;
}
.sessions__field input,
.sessions__field select {
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 16px;
}
.sessions__check {
  display: flex;
  flex: 1 1 100%;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}
.sessions__check input {
  width: 24px;
  height: 24px;
}
.sessions__note {
  margin: 0;
  color: rgb(var(--v-theme-error));
}
.sessions__snippet {
  min-height: 0;
  margin: 0;
  padding: 0 12px 8px;
  list-style: none;
  font-size: 14px;
  overflow-wrap: anywhere;
  color: rgb(var(--v-theme-text-mid));
}
.sessions__snippet mark {
  background: transparent;
  color: rgb(var(--v-theme-primary));
  font-weight: 700;
}
.sessions__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.sessions__btn:focus-visible,
.sessions__tag:focus-visible,
.sessions__field input:focus-visible,
.sessions__field select:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
</style>
