<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useProjectsStore } from '../../stores/projects';
import { useWebSocket } from '../../composables/useWebSocket';
import { projectOptions } from '../../utils/projectChoices';

const props = defineProps<{
  modelValue: string | null;
  onlineMachineIds: string[];
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string | null): void;
}>();

const projects = useProjectsStore();
const { onMessage } = useWebSocket();
const query = ref('');
const searchEl = ref<HTMLInputElement | null>(null);

const options = computed(() => projectOptions(projects.projects, props.onlineMachineIds, query.value));
const unconfiguredMachines = computed(() =>
  projects.machines.filter((m) => m.projectRoots.length === 0 && props.onlineMachineIds.includes(m.machineId)),
);

let unsubscribe: (() => void) | null = null;
onMounted(() => {
  unsubscribe = onMessage('projects:updated', () => projects.handleUpdated());
  searchEl.value?.focus();
});
onUnmounted(() => {
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <div class="project-picker">
    <label class="picker-label" for="project-search">Project</label>
    <input
      id="project-search"
      ref="searchEl"
      v-model="query"
      class="picker-search"
      type="search"
      placeholder="Search projects"
      autocomplete="off"
    />
    <div v-if="projects.loading && projects.projects.length === 0" class="picker-note" role="status">
      Loading projects...
    </div>
    <div v-else-if="projects.error" class="picker-note" role="alert">
      {{ projects.error }}
      <button type="button" class="picker-retry" @click="projects.fetchProjects()">Retry</button>
    </div>
    <div v-else-if="options.length === 0" class="picker-note">
      <template v-if="projects.projects.length === 0">
        No projects found.
        <template v-if="unconfiguredMachines.length > 0">
          No project root is configured on
          {{ unconfiguredMachines.map((m) => m.machineId).join(', ') }}; set one in the agent config so
          projects can be discovered.
        </template>
      </template>
      <template v-else>No project matches "{{ query }}".</template>
    </div>
    <ul v-else class="picker-list" role="listbox" aria-label="Projects">
      <li
        v-for="o in options"
        :key="o.project.id"
        role="option"
        :aria-selected="o.project.id === modelValue"
      >
        <button
          type="button"
          class="picker-item"
          :class="{ selected: o.project.id === modelValue }"
          @click="emit('update:modelValue', o.project.id)"
        >
          <span class="picker-name">{{ o.project.name }}</span>
          <span class="picker-meta">{{ o.online ? 'online' : 'offline' }}</span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.picker-label {
  display: block;
  margin-bottom: 4px;
  font-size: 0.875rem;
}
.picker-search {
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  color: inherit;
  background: transparent;
  border: 1px solid rgb(var(--v-border-color));
}
.picker-list {
  max-height: 220px;
  margin: 8px 0 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
  border: 1px solid rgb(var(--v-border-color));
}
.picker-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  color: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.picker-item.selected {
  color: rgb(var(--v-theme-primary));
  font-weight: 700;
}
.picker-meta {
  font-size: 0.875rem;
  opacity: 0.7;
}
.picker-note {
  margin-top: 8px;
  font-size: 0.9375rem;
}
.picker-retry {
  min-height: 44px;
  margin-left: 8px;
  padding: 0 12px;
  color: rgb(var(--v-theme-primary));
  background: transparent;
  border: 1px solid currentColor;
  cursor: pointer;
}
</style>
