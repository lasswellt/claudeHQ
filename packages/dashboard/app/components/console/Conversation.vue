<script setup lang="ts">
import { computed } from 'vue';
import type { TranscriptMessage } from '@chq/shared/browser';
import type { StoredMessage } from '../../stores/conversation';
import ConsoleToolCall from './ToolCall.vue';

interface Props {
  messages: TranscriptMessage[];
  /** Stored messages; when given they replace `messages` (the live tail). */
  stored?: StoredMessage[] | undefined;
  loading?: boolean;
  error?: string | null;
  truncated?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  highlightId?: number | null;
  detailLoadingId?: number | null;
  detailError?: string | null;
}

const props = withDefaults(defineProps<Props>(), {
  stored: undefined,
  loading: false,
  error: null,
  truncated: false,
  hasMore: false,
  loadingMore: false,
  highlightId: null,
  detailLoadingId: null,
  detailError: null,
});

const emit = defineEmits<{ retry: []; more: []; expand: [id: number] }>();

const count = computed(() => (props.stored ?? props.messages).length);

function isTool(m: StoredMessage): boolean {
  return m.kind === 'tool_use' || m.kind === 'tool_result';
}

function label(m: StoredMessage): string {
  if (m.kind === 'compact') return 'Summary';
  return m.role === 'user' ? 'You' : 'Claude';
}
</script>

<template>
  <div class="conversation">
    <p v-if="truncated" class="conversation__note">
      Showing the most recent part of a long conversation
    </p>
    <p v-if="error" class="conversation__error" role="alert">
      {{ error }}
      <button type="button" class="conversation__retry" @click="emit('retry')">Retry</button>
    </p>
    <p v-else-if="loading && count === 0" class="conversation__note" role="status">
      Loading conversation...
    </p>
    <p v-else-if="count === 0" class="conversation__note">No messages yet</p>
    <ol v-if="stored && stored.length > 0" class="conversation__list">
      <li
        v-for="m in stored"
        :id="`message-${m.id}`"
        :key="m.id"
        class="conversation__item"
        :class="{ 'conversation__item--hit': m.id === highlightId }"
        :data-role="m.role"
        :data-message-id="m.id"
      >
        <template v-if="m.kind === 'skipped'">
          <span class="conversation__tool">A very large entry was left out</span>
        </template>
        <ConsoleToolCall
          v-else-if="isTool(m)"
          :message="m"
          :loading="detailLoadingId === m.id"
          :error="detailLoadingId === null ? detailError : null"
          @expand="(id: number) => emit('expand', id)"
        />
        <template v-else>
          <div class="conversation__label">{{ label(m) }}</div>
          <div class="conversation__text">{{ m.text }}</div>
          <div v-if="m.truncated" class="conversation__note">Shortened when stored</div>
        </template>
      </li>
    </ol>
    <button
      v-if="stored && hasMore"
      type="button"
      class="conversation__more"
      :disabled="loadingMore"
      @click="emit('more')"
    >
      {{ loadingMore ? 'Loading...' : 'Load more' }}
    </button>
    <ol v-if="!stored && messages.length > 0" class="conversation__list">
      <li v-for="(m, i) in messages" :key="i" class="conversation__item" :data-role="m.role">
        <template v-if="m.role === 'tool'">
          <span class="conversation__tool">{{ m.toolName ?? 'tool' }} {{ m.text }}</span>
        </template>
        <template v-else>
          <div class="conversation__label">{{ m.role === 'user' ? 'You' : 'Claude' }}</div>
          <div class="conversation__text">{{ m.text }}</div>
        </template>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.conversation {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}
.conversation__list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.conversation__item {
  min-width: 0;
}
.conversation__item--hit {
  outline: 1px solid rgb(var(--v-theme-primary));
  outline-offset: 4px;
}
.conversation__more {
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 16px;
  cursor: pointer;
}
.conversation__more:disabled {
  opacity: 0.5;
  cursor: default;
}
.conversation__label {
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.conversation__item[data-role='user'] .conversation__label {
  color: rgb(var(--v-theme-primary));
}
.conversation__text,
.conversation__tool {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.conversation__tool {
  display: block;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.conversation__note {
  margin: 0;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.conversation__error {
  margin: 0;
  color: rgb(var(--v-theme-error));
  overflow-wrap: anywhere;
}
.conversation__retry {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-decoration: underline;
  cursor: pointer;
}
</style>
