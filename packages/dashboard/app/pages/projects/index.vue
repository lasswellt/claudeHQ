<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useProjectsStore } from '../../stores/projects';
import type { ProjectWithStats } from '../../stores/projects';
import { useMachinesStore } from '../../stores/machines';
import ConsoleRowList from '../../components/console/RowList.vue';

definePageMeta({ layout: 'default' });

const projectsStore = useProjectsStore();
const machinesStore = useMachinesStore();
const query = ref('');

const onlineIds = computed<Set<string>>(
  () => new Set(machinesStore.onlineMachines.map((m) => m.id)),
);

/** 'owner/repo' from an https, ssh or scp-style git remote; the raw value when it does not parse. */
function repoLabel(remoteUrl: string | undefined): string {
  if (!remoteUrl) return '';
  const match = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  return match?.[1] ?? remoteUrl;
}

interface MachineChip {
  machineId: string;
  online: boolean;
}

function machineChips(project: ProjectWithStats): MachineChip[] {
  const ids = new Set<string>();
  for (const l of project.locations) if (!l.missing) ids.add(l.machineId);
  return [...ids]
    .sort((a, b) => a.localeCompare(b))
    .map((machineId) => ({ machineId, online: onlineIds.value.has(machineId) }));
}

const rows = computed(() => {
  const q = query.value.trim().toLowerCase();
  return projectsStore.projects
    .filter(
      (p) =>
        q === '' ||
        p.name.toLowerCase().includes(q) ||
        (p.remoteUrl ?? '').toLowerCase().includes(q),
    )
    .map((project) => ({
      project,
      repo: repoLabel(project.remoteUrl),
      machines: machineChips(project),
    }))
    .sort(
      (a, b) =>
        b.project.stats.waitingCount - a.project.stats.waitingCount ||
        (b.project.stats.lastActivityAt ?? 0) - (a.project.stats.lastActivityAt ?? 0) ||
        a.project.name.localeCompare(b.project.name),
    );
});

const emptyText = computed<string>(() =>
  projectsStore.projects.length === 0
    ? 'No projects yet. A project appears when an online agent finds a git repository under its project roots.'
    : 'No projects match this search.',
);

async function load(): Promise<void> {
  await Promise.all([projectsStore.fetchProjects(), machinesStore.fetchMachines()]);
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="projects">
    <header class="projects__head">
      <h1>Projects</h1>
      <button type="button" class="projects__btn" @click="projectsStore.refresh()">Refresh</button>
    </header>

    <div class="projects__search">
      <label for="projects-search" class="projects__label">Search projects</label>
      <input
        id="projects-search"
        v-model="query"
        class="projects__input"
        type="search"
        placeholder="Name or repository"
        autocomplete="off"
      />
    </div>

    <ConsoleRowList
      :loading="projectsStore.loading && projectsStore.projects.length === 0"
      :error="projectsStore.error"
      :empty="rows.length === 0"
      :empty-text="emptyText"
      @retry="load()"
    >
      <li v-for="row in rows" :key="row.project.id">
        <NuxtLink :to="`/projects/${row.project.id}`" class="project-row">
          <span class="project-row__main">
            <span class="project-row__name">{{ row.project.name }}</span>
            <span v-if="row.repo" class="project-row__repo">{{ row.repo }}</span>
          </span>
          <ul v-if="row.machines.length > 0" class="project-row__machines" aria-label="Machines">
            <li
              v-for="chip in row.machines"
              :key="chip.machineId"
              class="chip"
              :class="{ 'chip--online': chip.online }"
            >
              {{ chip.machineId }}
              <span class="chip__state">{{ chip.online ? 'online' : 'offline' }}</span>
            </li>
          </ul>
          <span class="project-row__counts">
            <span class="count" :class="{ 'count--waiting': row.project.stats.waitingCount > 0 }">
              {{ row.project.stats.waitingCount }} waiting
            </span>
            <span class="count">{{ row.project.stats.liveCount }} live</span>
          </span>
        </NuxtLink>
      </li>
    </ConsoleRowList>
  </div>
</template>

<style scoped>
.projects__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.projects__head h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 300;
}
.projects__btn {
  min-height: 44px;
  min-width: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.projects__search {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 16px;
}
.projects__label {
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.projects__input {
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid rgb(var(--v-border-color));
}
.projects__btn:focus-visible,
.projects__input:focus-visible,
.project-row:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
.project-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  min-height: 56px;
  padding: 8px 16px;
  color: inherit;
  text-decoration: none;
}
.project-row__main {
  display: flex;
  flex-direction: column;
  flex: 1 1 200px;
  min-width: 0;
}
.project-row__name {
  font-weight: 700;
  overflow-wrap: anywhere;
}
.project-row__repo {
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
  overflow-wrap: anywhere;
}
.project-row__machines {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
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
.project-row__counts {
  display: flex;
  gap: 12px;
  font-size: 14px;
  white-space: nowrap;
}
.count {
  color: rgb(var(--v-theme-text-mid));
}
.count--waiting {
  color: rgb(var(--v-theme-warning));
  font-weight: 700;
}
</style>
