<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useSessionsStore } from '../../stores/sessions';
import { useMachinesStore } from '../../stores/machines';

const props = defineProps<{
  modelValue: boolean;
  machineId?: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'started', payload: { sessionId?: string }): void;
}>();

const sessionsStore = useSessionsStore();
const machinesStore = useMachinesStore();

const newMachine = ref<string | null>(props.machineId ?? null);
const newCwd = ref('');
const newPrompt = ref('');
const starting = ref(false);
const startError = ref<string | null>(null);
const showPendingSnack = ref(false);

// Preselect the machine whenever the dialog opens or the preselection changes.
watch(
  () => [props.modelValue, props.machineId] as const,
  ([open, id]) => {
    if (open) {
      startError.value = null;
      if (id) newMachine.value = id;
    }
  },
);

const cwdRule = (v: string): boolean | string =>
  v.startsWith('/') || 'Must be an absolute path (start with /)';
const canStart = computed(
  () => !!newMachine.value && newCwd.value.startsWith('/') && newPrompt.value.trim().length > 0,
);
const machineItems = computed(() =>
  machinesStore.onlineMachines.map((m) => ({ title: m.display_name ?? m.id, value: m.id })),
);

async function startSession(): Promise<void> {
  if (!newMachine.value || !canStart.value) return;
  starting.value = true;
  startError.value = null;
  try {
    const result = await sessionsStore.startBgSession(newMachine.value, {
      prompt: newPrompt.value.trim(),
      cwd: newCwd.value,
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
        <v-select
          v-model="newMachine"
          :items="machineItems"
          label="Machine"
          variant="outlined"
          density="compact"
        />
        <v-text-field
          v-model="newCwd"
          label="Working directory"
          placeholder="/home/user/project"
          :rules="[cwdRule]"
          variant="outlined"
          density="compact"
        />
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
