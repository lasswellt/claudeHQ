<script setup lang="ts">
import { computed, ref } from 'vue';
import type { StoredMessage } from '../../stores/conversation';

interface Props {
  message: StoredMessage;
  loading?: boolean;
  error?: string | null;
}

interface DiffLine {
  sign: '-' | '+';
  text: string;
}

const props = withDefaults(defineProps<Props>(), { loading: false, error: null });
const emit = defineEmits<{ expand: [id: number] }>();

const open = ref(false);

const isResult = computed(() => props.message.kind === 'tool_result');
const isError = computed(() => isResult.value && props.message.text === 'error');
const label = computed(() => {
  if (isResult.value) return isError.value ? 'Error' : 'Result';
  return props.message.toolName ?? 'tool';
});

function parseInput(detail: string | undefined): Record<string, unknown> | null {
  if (detail === undefined) return null;
  try {
    const v: unknown = JSON.parse(detail);
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function lines(s: string): string[] {
  return s === '' ? [] : s.split('\n');
}

const input = computed(() => (isResult.value ? null : parseInput(props.message.detail)));

/** Edit input as removed then added lines; null for any other tool or an unreadable input. */
const diff = computed<DiffLine[] | null>(() => {
  if (props.message.toolName !== 'Edit' || input.value === null) return null;
  const { old_string: before, new_string: after } = input.value;
  if (typeof before !== 'string' || typeof after !== 'string') return null;
  return [
    ...lines(before).map((text): DiffLine => ({ sign: '-', text })),
    ...lines(after).map((text): DiffLine => ({ sign: '+', text })),
  ];
});

const filePath = computed(() => {
  const p = input.value?.file_path;
  return typeof p === 'string' ? p : null;
});

/** Plain-text body when there is no diff: formatted input for a call, raw output for a result. */
const body = computed(() => {
  const d = props.message.detail;
  if (d === undefined) return '';
  if (input.value !== null) return JSON.stringify(input.value, null, 2);
  return d;
});

function toggle(): void {
  open.value = !open.value;
  if (open.value && props.message.detail === undefined) emit('expand', props.message.id);
}
</script>

<template>
  <div class="tool-call" :class="{ 'tool-call--error': isError }">
    <button
      type="button"
      class="tool-call__head"
      :aria-expanded="open"
      :aria-label="`${open ? 'Hide' : 'Show'} ${label} details`"
      @click="toggle"
    >
      <span class="tool-call__mark" aria-hidden="true">{{ open ? '-' : '+' }}</span>
      <span class="tool-call__name">{{ label }}</span>
      <span v-if="message.text && !isError" class="tool-call__summary">{{ message.text }}</span>
    </button>
    <div v-if="open" class="tool-call__body">
      <p v-if="loading" class="tool-call__note" role="status">Loading...</p>
      <p v-else-if="error" class="tool-call__note tool-call__note--error" role="alert">
        {{ error }}
      </p>
      <template v-else-if="message.detail !== undefined">
        <p v-if="filePath" class="tool-call__note">{{ filePath }}</p>
        <pre v-if="diff" class="tool-call__pre"><span
          v-for="(l, i) in diff"
          :key="i"
          class="tool-call__line"
          :class="l.sign === '+' ? 'tool-call__line--add' : 'tool-call__line--del'"
          >{{ l.sign }} {{ l.text }}</span></pre>
        <pre v-else class="tool-call__pre">{{ body }}</pre>
        <p v-if="message.truncated" class="tool-call__note">Shortened when stored</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tool-call {
  min-width: 0;
  border-left: 1px solid rgb(var(--v-border-color));
  padding-left: 8px;
}
.tool-call--error .tool-call__name {
  color: rgb(var(--v-theme-error));
}
.tool-call__head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 44px;
  padding: 0;
  border: 0;
  background: transparent;
  color: rgb(var(--v-theme-text-mid));
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.tool-call__mark {
  flex: 0 0 auto;
  width: 1ch;
}
.tool-call__name {
  flex: 0 0 auto;
  font-weight: 700;
}
.tool-call__summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tool-call__body {
  min-width: 0;
  padding-bottom: 8px;
}
.tool-call__pre {
  margin: 0;
  max-height: 320px;
  overflow: auto;
  font-size: 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.tool-call__line {
  display: block;
}
.tool-call__line--add {
  color: rgb(var(--v-theme-success));
}
.tool-call__line--del {
  color: rgb(var(--v-theme-error));
}
.tool-call__note {
  margin: 0 0 4px;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
  overflow-wrap: anywhere;
}
.tool-call__note--error {
  color: rgb(var(--v-theme-error));
}
</style>
