<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useSessionsStore } from '../../stores/sessions';
import { useMachinesStore } from '../../stores/machines';
import { useProjectsStore } from '../../stores/projects';
import { machineOptions, checkoutOptions } from '../../utils/projectChoices';
import ProjectPicker from '../project/ProjectPicker.vue';

const props = defineProps<{
  modelValue: boolean;
  machineId?: string;
  /** Project to preselect when the dialog opens; ignored if it is not in the project list. */
  initialProjectId?: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'started', payload: { sessionId?: string }): void;
}>();

const sessionsStore = useSessionsStore();
const machinesStore = useMachinesStore();
const projectsStore = useProjectsStore();

const projectId = ref<string | null>(null);
const newMachine = ref<string | null>(props.machineId ?? null);
const checkoutPath = ref<string | null>(null);
const otherFolder = ref(false);
const newCwd = ref('');
const newPrompt = ref('');
const starting = ref(false);
const startError = ref<string | null>(null);
const showPendingSnack = ref(false);

const onlineIds = computed(() => machinesStore.onlineMachines.map((m) => m.id));
const project = computed(() => projectsStore.projects.find((p) => p.id === projectId.value) ?? null);
const machineChoices = computed(() => (project.value ? machineOptions(project.value, onlineIds.value) : []));
const checkouts = computed(() =>
  project.value && newMachine.value ? checkoutOptions(project.value, newMachine.value) : [],
);
const machineItems = computed(() =>
  machineChoices.value.map((o) => ({
    title: machinesStore.machineById.get(o.machineId)?.display_name ?? o.machineId,
    value: o.machineId,
    props: o.online ? {} : { disabled: true, subtitle: 'Offline' },
  })),
);
const otherMachineItems = computed(() =>
  machinesStore.onlineMachines.map((m) => ({ title: m.display_name ?? m.id, value: m.id })),
);

function reset(): void {
  startError.value = null;
  projectId.value = null;
  checkoutPath.value = null;
  otherFolder.value = false;
  newCwd.value = '';
  newMachine.value = props.machineId ?? null;
}

// Preselect initialProjectId once the project exists, unless the user already picked one.
function applyInitialProject(): void {
  const id = props.initialProjectId;
  if (!props.modelValue || !id || projectId.value) return;
  if (projectsStore.projects.some((p) => p.id === id)) projectId.value = id;
}

// Refresh the project list whenever the dialog opens; preselect the machine if given.
watch(
  () => [props.modelValue, props.machineId, props.initialProjectId] as const,
  ([open, id]) => {
    if (open) {
      reset();
      if (id) newMachine.value = id;
      applyInitialProject();
      void projectsStore.fetchProjects().then(applyInitialProject);
      void projectsStore.refresh();
    }
  },
  { immediate: true },
);

// Choosing a project preselects its only online machine and its main checkout.
watch(projectId, () => {
  checkoutPath.value = null;
  const choices = machineChoices.value;
  const keep = choices.find((o) => o.machineId === newMachine.value && o.online);
  newMachine.value = keep?.machineId ?? choices.find((o) => o.preselected)?.machineId ?? null;
});
watch([project, newMachine], () => {
  checkoutPath.value = checkouts.value[0]?.path ?? null;
});

const cwdRule = (v: string): boolean | string =>
  v.startsWith('/') || 'Must be an absolute path (start with /)';
const projectPath = computed(() => {
  if (!project.value || !newMachine.value) return null;
  if (checkoutPath.value) return checkoutPath.value;
  return (
    project.value.locations.find((l) => l.machineId === newMachine.value && !l.missing)?.path ?? null
  );
});
const canStart = computed(() => {
  if (!newMachine.value || newPrompt.value.trim().length === 0) return false;
  return otherFolder.value ? newCwd.value.startsWith('/') : !!projectId.value && !!projectPath.value;
});

async function startSession(): Promise<void> {
  if (!newMachine.value || !canStart.value) return;
  starting.value = true;
  startError.value = null;
  try {
    const result = await sessionsStore.startBgSession(newMachine.value, {
      prompt: newPrompt.value.trim(),
      ...(otherFolder.value
        ? { cwd: newCwd.value }
        : { projectId: projectId.value!, path: projectPath.value! }),
    });
    emit('update:modelValue', false);
    newPrompt.value = '';
    if (result.status === 201 && result.sessionId) {
      emit('started', { sessionId: result.sessionId });
    } else {
      showPendingSnack.value = true;
      emit('started', {});
    }
  } catch (e) {
    startError.value = e instanceof Error ? e.message : 'Failed to start session';
  } finally {
    starting.value = false;
  }
}
</script>

<template>
  <v-dialog :model-value="modelValue" max-width="560" @update:model-value="emit('update:modelValue', $event)">
    <v-card>
      <v-card-title>New background session</v-card-title>
      <v-card-text>
        <v-alert v-if="startError" type="error" variant="tonal" class="mb-3">{{ startError }}</v-alert>
        <v-alert v-if="machineItems.length === 0" type="warning" variant="tonal" class="mb-3">
          No machines are online.
        </v-alert>
        <template v-if="!otherFolder">
          <ProjectPicker v-model="projectId" :online-machine-ids="onlineIds" />
          <v-select
            v-if="project && machineItems.length > 1"
            v-model="newMachine"
            :items="machineItems"
            label="Machine"
            variant="outlined"
            density="compact"
            class="mt-3"
          />
          <v-select
            v-if="checkouts.length > 1"
            v-model="checkoutPath"
            :items="checkouts.map((c) => ({ title: c.branch ? `${c.path} (${c.branch})` : c.path, value: c.path }))"
            label="Checkout"
            variant="outlined"
            density="compact"
          />
          <v-btn variant="text" size="small" class="mb-2" @click="otherFolder = true">Other folder...</v-btn>
        </template>
        <template v-else>
          <v-select
            v-model="newMachine"
            :items="otherMachineItems"
            label="Machine"
            variant="outlined"
            density="compact"
          />
          <v-text-field
            v-model="newCwd"
            label="Working directory (absolute path)"
            :rules="[cwdRule]"
            variant="outlined"
            density="compact"
          />
          <v-btn variant="text" size="small" class="mb-2" @click="otherFolder = false">Pick a project instead</v-btn>
        </template>
        <v-textarea v-model="newPrompt" label="Prompt" rows="4" variant="outlined" />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="emit('update:modelValue', false)">Cancel</v-btn>
        <v-btn color="primary" variant="flat" :loading="starting" :disabled="!canStart" @click="startSession">
          Start
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
  <v-snackbar v-model="showPendingSnack" timeout="5000">
    Started — it will appear in the list shortly
  </v-snackbar>
</template>
