<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useMachinesStore, type EnrollmentCode } from '../../stores/machines';

const props = defineProps<{
  modelValue: boolean;
  machineId: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'enrolled'): void;
}>();

const machinesStore = useMachinesStore();

const issued = ref<EnrollmentCode | null>(null);
const creating = ref(false);
const error = ref<string | null>(null);
const copied = ref(false);
const now = ref(Math.floor(Date.now() / 1000));
let timer: ReturnType<typeof setInterval> | null = null;

const remaining = computed(() => (issued.value ? Math.max(0, issued.value.expiresAt - now.value) : 0));
const expired = computed(() => issued.value !== null && remaining.value === 0);
const countdown = computed(() => {
  const m = Math.floor(remaining.value / 60);
  const s = remaining.value % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
});

const hubUrl = computed(() => {
  if (typeof window === 'undefined') return 'wss://<hub-host>';
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}`;
});
const installCommand = computed(
  () => `scripts/install-agent.sh --hub-url ${hubUrl.value} --machine-id ${props.machineId} --enroll`,
);

function stopTimer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

async function create(): Promise<void> {
  creating.value = true;
  error.value = null;
  copied.value = false;
  try {
    issued.value = await machinesStore.createEnrollmentCode(props.machineId);
    now.value = Math.floor(Date.now() / 1000);
    stopTimer();
    timer = setInterval(() => {
      now.value = Math.floor(Date.now() / 1000);
    }, 1000);
    emit('enrolled');
  } catch (e) {
    issued.value = null;
    error.value = e instanceof Error ? e.message : 'Failed to create enrolment code';
  } finally {
    creating.value = false;
  }
}

async function copy(): Promise<void> {
  if (!issued.value) return;
  try {
    await navigator.clipboard.writeText(issued.value.code);
    copied.value = true;
  } catch {
    error.value = 'Copy failed: select the code and copy it by hand';
  }
}

function close(): void {
  emit('update:modelValue', false);
}

// A code is shown once: every open mints a fresh one, closing drops it.
watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      void create();
    } else {
      stopTimer();
      issued.value = null;
      error.value = null;
    }
  },
  { immediate: true },
);

onBeforeUnmount(stopTimer);
</script>

<template>
  <v-dialog :model-value="modelValue" max-width="560" @update:model-value="emit('update:modelValue', $event)">
    <v-card>
      <v-card-title>Enrol {{ machineId }}</v-card-title>
      <v-card-text>
        <v-alert v-if="error" type="error" variant="tonal" class="mb-3">
          {{ error }}
          <v-btn size="small" variant="text" data-test="retry" @click="create">Retry</v-btn>
        </v-alert>
        <div v-if="creating" data-test="loading">Creating code...</div>
        <template v-else-if="issued">
          <p class="text-caption mb-1">One-time code. It is shown only now and cannot be recovered.</p>
          <div class="d-flex align-center ga-3 mb-2">
            <code data-test="code" class="text-h5">{{ issued.code }}</code>
            <v-btn size="small" data-test="copy" :disabled="expired" @click="copy">
              {{ copied ? 'Copied' : 'Copy' }}
            </v-btn>
          </div>
          <p v-if="expired" data-test="expired" class="text-error mb-3">
            Code expired. Create a new one.
          </p>
          <p v-else data-test="countdown" class="mb-3">Expires in {{ countdown }}</p>
          <p class="text-caption mb-1">On the machine, run:</p>
          <pre data-test="command" class="mb-2">{{ installCommand }}</pre>
          <p class="text-caption">
            Enter the code at the prompt, or set CHQ_ENROLL_CODE in the environment. Never pass it as an
            argument.
          </p>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-btn data-test="new-code" :disabled="creating" @click="create">New code</v-btn>
        <v-spacer />
        <v-btn data-test="close" @click="close">Close</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
