<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { TranscriptMessage } from '@chq/shared/browser';
import ConsoleConversation from '../console/Conversation.vue';
import { useSessionsStore } from '../../stores/sessions';

const props = withDefaults(defineProps<{ sessionId: string; active?: boolean }>(), {
  active: true,
});

const sessionsStore = useSessionsStore();
const messages = ref<TranscriptMessage[]>([]);
const truncated = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const scrollRef = ref<HTMLElement | null>(null);
let timer: ReturnType<typeof setInterval> | null = null;
// Size of the scroll box and of its content when last looked at (see onScroll).
const seen = { width: 0, height: 0, content: 0 };

/** True when the box or its content has a different size than at the last check. */
function reflowed(el: HTMLElement): boolean {
  const same =
    seen.width === el.clientWidth &&
    seen.height === el.clientHeight &&
    seen.content === el.scrollHeight;
  seen.width = el.clientWidth;
  seen.height = el.clientHeight;
  seen.content = el.scrollHeight;
  return !same;
}

async function load(): Promise<void> {
  loading.value = true;
  const el = scrollRef.value;
  const wasAtBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  try {
    const res = await sessionsStore.fetchTranscript(props.sessionId);
    messages.value = res.messages;
    truncated.value = res.truncated;
    error.value = null;
    await nextTick();
    const box = scrollRef.value;
    if (box) {
      if (wasAtBottom) box.scrollTop = box.scrollHeight;
      // The new content is accounted for here, so the next scroll is read as the reader's.
      reflowed(box);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Failed to load the conversation';
  } finally {
    loading.value = false;
  }
}

function stopPolling(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

function startPolling(): void {
  if (timer) return;
  timer = setInterval(() => {
    const s = sessionsStore.sessionById.get(props.sessionId);
    const finished =
      s?.status === 'completed' || s?.status === 'failed' || s?.status === 'cancelled';
    if (document.visibilityState === 'visible' && !finished) void load();
  }, 10_000);
}

watch(
  () => props.active,
  (on) => {
    if (on) {
      void load();
      startPolling();
    } else {
      stopPolling();
    }
  },
  { immediate: true },
);

// The box is sized by the page (window height, window width, tab shown, on-screen keyboard). When it
// was showing the newest message, keep showing it after the box or its content changes size.
let pinned = true;
let boxObserver: ResizeObserver | null = null;

function onScroll(): void {
  const el = scrollRef.value;
  if (!el || el.clientHeight <= 0) return;
  // A scroll that comes with a new size is the browser keeping its place through a reflow (it can
  // arrive before the resize observer runs), not the reader moving away from the newest message.
  if (reflowed(el)) {
    if (pinned) el.scrollTop = el.scrollHeight;
    return;
  }
  pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
}

onMounted(() => {
  const el = scrollRef.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  boxObserver = new ResizeObserver(() => {
    if (el.clientHeight <= 0) return;
    reflowed(el);
    if (pinned) el.scrollTop = el.scrollHeight;
  });
  boxObserver.observe(el);
});

onBeforeUnmount(() => {
  stopPolling();
  boxObserver?.disconnect();
  boxObserver = null;
});

defineExpose({ refresh: load });
</script>

<template>
  <section class="conversation-panel" aria-label="Conversation">
    <div class="conversation-panel__head">
      <h2 class="conversation-panel__title">Conversation</h2>
      <button
        type="button"
        class="conversation-panel__btn"
        :disabled="loading"
        aria-label="Refresh conversation"
        @click="load"
      >
        Refresh
      </button>
    </div>
    <div ref="scrollRef" class="conversation-panel__scroll" @scroll.passive="onScroll">
      <ConsoleConversation
        :messages="messages"
        :loading="loading"
        :error="error"
        :truncated="truncated"
        @retry="load"
      />
    </div>
    <slot />
  </section>
</template>

<style scoped>
/* In a flex column the panel takes the spare height and never shrinks below its content; the
   message list is the only part that scrolls and sets the minimum. */
.conversation-panel {
  display: flex;
  flex-direction: column;
  flex: 1 0 auto;
  min-width: 0;
  padding: 12px 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: rgb(var(--v-theme-surface));
}
.conversation-panel__head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.conversation-panel__title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
}
.conversation-panel__btn {
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 16px;
  cursor: pointer;
}
.conversation-panel__btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.conversation-panel__scroll {
  flex: 1 1 0;
  min-height: 160px;
  margin: 12px 0;
  overflow-y: auto;
  overflow-x: hidden;
}
</style>
