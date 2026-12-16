<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import type { SessionRecord } from '@chq/shared/browser';
import { useProjectsStore } from '../../stores/projects';
import type { ProjectWithStats } from '../../stores/projects';
import { useSessionsStore } from '../../stores/sessions';
import { useHistoryStore } from '../../stores/history';
import { useMachinesStore } from '../../stores/machines';
import { isAgentOutdated } from '../../utils/agentVersion';
import { matchesScope, SCOPE_ALL } from '../../utils/projectScope';
import { useWebSocket } from '../../composables/useWebSocket';
import ConsoleRowList from '../../components/console/RowList.vue';
import ConsoleSessionRow from '../../components/console/SessionRow.vue';
import NewBgSessionDialog from '../../components/session/NewBgSessionDialog.vue';

definePageMeta({ layout: 'default' });

const router = useRouter();
const route = useRoute();
const projectsStore = useProjectsStore();
const sessionsStore = useSessionsStore();
const historyStore = useHistoryStore();
const machinesStore = useMachinesStore();
const { onMessage } = useWebSocket();

const now = ref(Math.floor(Date.now() / 1000));
const showNew = ref(false);
let tick: ReturnType<typeof setInterval> | null = null;
const unsubscribers: Array<() => void> = [];

const projectId = computed<string>(() => {
  const raw = route.params.id;
  return (Array.isArray(raw) ? raw[0] : raw) ?? '';
});

const project = computed<ProjectWithStats | null>(() =>
  projectsStore.detail?.id === projectId.value ? projectsStore.detail : null,
);

/** 'owner/repo' from an https, ssh or scp-style git remote; the raw value when it does not parse. */
function repoLabel(remoteUrl: string | undefined): string {
  if (!remoteUrl) return '';
  const match = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  return match?.[1] ?? remoteUrl;
}

function machineName(id: string): string {
  return machinesStore.machineById.get(id)?.display_name ?? id;
}

const onlineIds = computed<Set<string>>(
  () => new Set(machinesStore.onlineMachines.map((m) => m.id)),
);

interface CheckoutGroup {
  machineId: string;
  name: string;
  online: boolean;
  outdated: boolean;
  checkouts: ProjectWithStats['locations'];
}

const checkoutGroups = computed<CheckoutGroup[]>(() => {
  const byMachine = new Map<string, ProjectWithStats['locations']>();
  for (const l of project.value?.locations ?? []) {
    const list = byMachine.get(l.machineId) ?? [];
    list.push(l);
    byMachine.set(l.machineId, list);
  }
  return [...byMachine.entries()]
    .map(([machineId, list]) => ({
      machineId,
      name: machineName(machineId),
      online: onlineIds.value.has(machineId),
      outdated: isAgentOutdated(machinesStore.machineById.get(machineId)?.meta),
      checkouts: [...list].sort((a, b) => a.path.localeCompare(b.path)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
});

const canStartHere = computed<boolean>(() =>
  checkoutGroups.value.some((g) => g.online && g.checkouts.some((c) => !c.missing)),
);

const newSessionReason = computed<string>(() =>
  canStartHere.value
    ? ''
    : 'No machine with a checkout of this project is online. Bring one online to start a session here.',
);

const lastSessionId = computed<string | undefined>(() => project.value?.lastSessionId);

const liveSessions = computed<SessionRecord[]>(() => {
  const seen = new Set<string>();
  return [...sessionsStore.waitingSessions, ...sessionsStore.runningSessions].filter((s) => {
    if (seen.has(s.id) || !matchesScope(s.project_id, projectId.value)) return false;
    seen.add(s.id);
    return true;
  });
});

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

function goToSession(id: string): void {
  void router.push(`/sessions/${id}`);
}

// The session page owns the resume confirm strip; ?resume=1 opens it.
function resumeSession(id: string): void {
  void router.push(`/sessions/${id}?resume=1`);
}

function onStarted(payload: { sessionId?: string }): void {
  if (payload.sessionId) void router.push(`/sessions/${payload.sessionId}`);
  else void sessionsStore.fetchSessions();
}

async function load(): Promise<void> {
  const id = projectId.value;
  if (!id) return;
  historyStore.setFilters({
    q: '',
    machine: '',
    from: '',
    to: '',
    origin: 'cli',
    project: id,
  });
  await Promise.all([
    projectsStore.fetchProject(id),
    machinesStore.fetchMachines(),
    sessionsStore.fetchSessions(),
    historyStore.fetchPage(),
  ]);
}

watch(projectId, () => {
  void load();
});

onMounted(() => {
  void load();
  tick = setInterval(() => {
    now.value = Math.floor(Date.now() / 1000);
  }, 30_000);
  unsubscribers.push(
    onMessage('attention:upserted', () => sessionsStore.refetchSoon()),
    onMessage('attention:resolved', () => sessionsStore.refetchSoon()),
    onMessage('projects:updated', () => {
      void projectsStore.fetchProject(projectId.value);
      sessionsStore.refetchSoon();
    }),
  );
});

onUnmounted(() => {
  if (tick) clearInterval(tick);
  for (const off of unsubscribers.splice(0)) off();
  historyStore.setFilters({ project: SCOPE_ALL });
});
</script>

<template>
  <div class="project">
    <p
      v-if="projectsStore.detailLoading && !project"
      class="project__state"
      aria-busy="true"
      role="status"
    >
      Loading
    </p>

    <div v-else-if="projectsStore.detailNotFound" class="project__state" role="alert">
      <h1>Project not found</h1>
      <p>This project does not exist or was removed.</p>
      <NuxtLink to="/projects" class="project__btn">Back to projects</NuxtLink>
    </div>

    <div
      v-else-if="projectsStore.detailError"
      class="project__state project__state--error"
      role="alert"
    >
      <p>{{ projectsStore.detailError }}</p>
      <button type="button" class="project__btn" @click="load()">Retry</button>
    </div>

    <template v-else-if="project">
      <header class="project__head">
        <div class="project__title">
          <NuxtLink to="/projects" class="project__back">Projects</NuxtLink>
          <h1>{{ project.name }}</h1>
          <span v-if="repoLabel(project.remoteUrl)" class="project__repo">{{
            repoLabel(project.remoteUrl)
          }}</span>
        </div>
        <div class="project__actions">
          <button
            v-if="lastSessionId"
            type="button"
            class="project__btn"
            @click="resumeSession(lastSessionId)"
          >
            Resume last session
          </button>
          <button
            type="button"
            class="project__btn project__btn--primary"
            :disabled="!canStartHere"
            :aria-describedby="canStartHere ? undefined : 'project-new-reason'"
            @click="showNew = true"
          >
            New session here
          </button>
        </div>
      </header>
      <p v-if="!canStartHere" id="project-new-reason" class="project__reason">
        {{ newSessionReason }}
      </p>

      <section class="project__section" aria-labelledby="project-checkouts">
        <h2 id="project-checkouts">Checkouts</h2>
        <p v-if="checkoutGroups.length === 0" class="project__state">
          No checkouts yet. A checkout appears when an online agent finds this repository under its
          project roots.
        </p>
        <ul v-else class="project__machines">
          <li v-for="group in checkoutGroups" :key="group.machineId" class="machine">
            <div class="machine__head">
              <span class="machine__name">{{ group.name }}</span>
              <span class="chip" :class="{ 'chip--online': group.online }">{{
                group.online ? 'online' : 'offline'
              }}</span>
              <span v-if="group.outdated" class="machine__outdated">agent out of date</span>
            </div>
            <ul class="machine__checkouts">
              <li v-for="c in group.checkouts" :key="c.path" class="checkout">
                <span class="checkout__path">{{ c.path }}</span>
                <span class="checkout__meta">
                  <span v-if="c.branch">{{ c.branch }}</span>
                  <span>{{ c.kind }}</span>
                  <span v-if="c.missing" class="checkout__missing">missing</span>
                </span>
              </li>
            </ul>
          </li>
        </ul>
      </section>

      <section class="project__section" aria-labelledby="project-live">
        <h2 id="project-live">Live</h2>
        <ConsoleRowList
          :loading="sessionsStore.loading && sessionsStore.sessions.length === 0"
          :error="sessionsStore.error"
          :empty="liveSessions.length === 0"
          empty-text="No running or waiting sessions in this project."
          @retry="sessionsStore.fetchSessions()"
        >
          <ConsoleSessionRow
            v-for="s in liveSessions"
            :key="s.id"
            :session="s"
            :machine-name="machineName(s.machine_id)"
            :now="now"
            @open="goToSession"
            @resume="resumeSession"
          />
        </ConsoleRowList>
      </section>

      <section class="project__section" aria-labelledby="project-history">
        <h2 id="project-history">History</h2>
        <ConsoleRowList
          :loading="historyStore.loading && historyStore.items.length === 0"
          :error="
            historyStore.error && historyStore.items.length === 0
              ? `Failed to load history: ${historyStore.error}`
              : null
          "
          :empty="historyStore.items.length === 0"
          empty-text="No past sessions in this project yet."
          @retry="historyStore.fetchPage()"
        >
          <ConsoleSessionRow
            v-for="s in historyStore.items"
            :key="s.id"
            :session="historyRow(s)"
            :machine-name="historyMeta(s)"
            :now="now"
            @open="goToSession"
            @resume="resumeSession"
          />
        </ConsoleRowList>
        <p
          v-if="historyStore.error && historyStore.items.length > 0"
          class="project__note"
          role="alert"
        >
          {{ historyStore.error }}
        </p>
        <button
          v-if="historyStore.hasMore"
          type="button"
          class="project__btn"
          :disabled="historyStore.loadingMore"
          @click="historyStore.fetchMore()"
        >
          {{ historyStore.loadingMore ? 'Loading' : 'Load more' }}
        </button>
      </section>

      <NewBgSessionDialog v-model="showNew" :initialProjectId="project.id" @started="onStarted" />
    </template>
  </div>
</template>

<style scoped>
.project {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.project__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.project__title {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.project__title h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 300;
  overflow-wrap: anywhere;
}
.project__back {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: rgb(var(--v-theme-text-mid));
  text-decoration: none;
}
.project__repo {
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
  overflow-wrap: anywhere;
}
.project__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.project__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.project__btn--primary {
  color: rgb(var(--v-theme-primary));
  border-color: rgb(var(--v-theme-primary));
}
.project__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.project__btn:focus-visible,
.project__back:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
.project__reason,
.project__note {
  margin: 0;
  font-size: 14px;
  color: rgb(var(--v-theme-text-mid));
}
.project__note {
  color: rgb(var(--v-theme-error));
}
.project__state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
  margin: 0;
  color: rgb(var(--v-theme-text-mid));
}
.project__state--error {
  color: rgb(var(--v-theme-error));
}
.project__state h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 300;
  color: inherit;
}
.project__section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.project__section h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}
.project__machines,
.machine__checkouts {
  margin: 0;
  padding: 0;
  list-style: none;
}
.machine {
  padding: 8px 0;
  border-bottom: 1px solid rgb(var(--v-border-color));
}
.machine:last-child {
  border-bottom: 0;
}
.machine__head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.machine__name {
  font-weight: 700;
  overflow-wrap: anywhere;
}
.machine__outdated {
  font-size: 13px;
  color: rgb(var(--v-theme-primary));
}
.chip {
  padding: 2px 8px;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
  border: 1px solid rgb(var(--v-border-color));
}
.chip--online {
  color: rgb(var(--v-theme-primary));
  border-color: rgb(var(--v-theme-primary));
}
.checkout {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  padding: 6px 0;
}
.checkout__path {
  flex: 1 1 240px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.checkout__meta {
  display: flex;
  gap: 12px;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.checkout__missing {
  color: rgb(var(--v-theme-warning));
  font-weight: 700;
}
</style>
