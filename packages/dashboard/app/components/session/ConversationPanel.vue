<script setup lang="ts">
import {
  computed,
  getCurrentInstance,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import type { TranscriptMessage } from '@chq/shared/browser';
import ConsoleConversation from '../console/Conversation.vue';
import ConsoleConfirmStrip from '../console/ConfirmStrip.vue';
import { useConversationStore } from '../../stores/conversation';
import { useMachinesStore } from '../../stores/machines';
import { useSessionsStore } from '../../stores/sessions';

const props = withDefaults(defineProps<{ sessionId: string; active?: boolean }>(), {
  active: true,
});

const sessionsStore = useSessionsStore();
const conv = useConversationStore();
const machinesStore = useMachinesStore();
// `$route` comes from the router plugin; it is absent when the panel is mounted without one.
const router = getCurrentInstance()?.appContext.config.globalProperties as
  | { $route?: { query: Record<string, unknown> } }
  | undefined;
const messages = ref<TranscriptMessage[]>([]);
const truncated = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const scrollRef = ref<HTMLElement | null>(null);
let timer: ReturnType<typeof setInterval> | null = null;
const highlightId = ref<number | null>(null);
// True while the newest message is in view (live tail only).
let pinned = true;
// Session id the stored content was last requested for, so a re-run does not fetch it twice.
let startedFor: string | null = null;

const session = computed(() => sessionsStore.sessionById.get(props.sessionId));
/** Stored content is read once the session is known; without a session record only the live tail is tried. */
const sessionKnown = computed(() => session.value !== undefined);
/** The live tail needs a running agent: allowed when the machine is online or not known. */
const canTail = computed(() => {
  const s = session.value;
  if (!s) return true;
  const m = machinesStore.machineById.get(s.machine_id);
  return m === undefined || m.status === 'online';
});
const storedMode = computed(
  () => conv.sessionId === props.sessionId && conv.loaded && conv.contentState !== 'none',
);
/** Stored content can be deleted from the hub; offered only while some is stored. */
const canForget = computed(() => storedMode.value && conv.contentState !== 'pruned');
const confirmingForget = ref(false);
const forgetting = ref(false);
async function forget(): Promise<void> {
  forgetting.value = true;
  const ok = await conv.forgetContent();
  forgetting.value = false;
  if (ok) confirmingForget.value = false;
}
const offlineEmpty = computed(
  () =>
    conv.sessionId === props.sessionId &&
    conv.loaded &&
    conv.contentState === 'none' &&
    !canTail.value,
);
const shownError = computed(() => {
  if (conv.sessionId !== props.sessionId) return error.value;
  if (storedMode.value) return conv.error;
  return conv.error && !conv.loaded ? conv.error : error.value;
});
const shownLoading = computed(
  () => loading.value || (conv.sessionId === props.sessionId && conv.loading),
);

/** Message id from the `?message=` deep link, or null. */
const targetId = computed<number | null>(() => {
  const raw = router?.$route?.query.message;
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
});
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

/** Page forward until the deep-linked message is loaded, then scroll it into view and mark it. */
async function revealTarget(): Promise<void> {
  const id = targetId.value;
  if (id === null || !storedMode.value) return;
  const lastId = (): number => conv.messages[conv.messages.length - 1]?.id ?? 0;
  while (conv.hasMore && lastId() < id && !conv.error) await conv.fetchMore();
  if (!conv.messages.some((m) => m.id === id)) return;
  highlightId.value = id;
  await nextTick();
  const box = scrollRef.value;
  const el = box?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (box && el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center' });
    reflowed(box);
  }
}

async function start(force = false): Promise<void> {
  if (!sessionKnown.value) {
    await load();
    startPolling();
    return;
  }
  if (!force && startedFor === props.sessionId) return;
  startedFor = props.sessionId;
  await conv.fetchMessages(props.sessionId);
  if (conv.error) return;
  if (storedMode.value) {
    pinned = false;
    stopPolling();
    await revealTarget();
  } else if (canTail.value) {
    await load();
    startPolling();
  }
}

function retry(): void {
  if (storedMode.value) void conv.fetchMore();
  else void start(true);
}

async function refresh(): Promise<void> {
  if (storedMode.value) {
    await start(true);
  } else {
    await load();
  }
}

function onMore(): void {
  void conv.fetchMore();
}

function onExpand(id: number): void {
  void conv.fetchDetail(id);
}

watch(
  [() => props.active, sessionKnown, () => props.sessionId],
  ([on]) => {
    if (on) {
      void start();
    } else {
      stopPolling();
    }
  },
  { immediate: true },
);

watch(targetId, () => {
  void revealTarget();
});

// The box is sized by the page (window height, window width, tab shown, on-screen keyboard). When it
// was showing the newest message, keep showing it after the box or its content changes size.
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
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  if (storedMode.value) {
    // Stored rows start at the top; reaching the end of what is loaded pages in the next batch.
    if (nearBottom && conv.hasMore) void conv.fetchMore();
    return;
  }
  pinned = nearBottom;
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

defineExpose({ refresh });
</script>

<template>
  <section class="conversation-panel" aria-label="Conversation">
    <div class="conversation-panel__head">
      <h2 class="conversation-panel__title">Conversation</h2>
      <button
        type="button"
        class="conversation-panel__btn"
        :disabled="shownLoading"
        aria-label="Refresh conversation"
        @click="refresh"
      >
        Refresh
      </button>
      <button
        v-if="canForget && !confirmingForget"
        type="button"
        class="conversation-panel__btn"
        aria-label="Forget stored conversation"
        @click="confirmingForget = true"
      >
        Forget
      </button>
    </div>
    <ConsoleConfirmStrip
      v-if="confirmingForget"
      message="Delete this session's stored conversation from the hub? The transcript on the machine is not touched, and it will not be pulled again."
      cancel-label="Keep"
      confirm-label="Forget"
      :busy="forgetting"
      @cancel="confirmingForget = false"
      @confirm="forget"
    />
    <div ref="scrollRef" class="conversation-panel__scroll" @scroll.passive="onScroll">
      <ConsoleConversation
        :messages="messages"
        :stored="storedMode ? conv.messages : undefined"
        :loading="shownLoading"
        :error="shownError"
        :truncated="truncated"
        :has-more="conv.hasMore"
        :loading-more="conv.loadingMore"
        :highlight-id="highlightId"
        :detail-loading-id="conv.detailLoadingId"
        :detail-error="conv.detailError"
        @retry="retry"
        @more="onMore"
        @expand="onExpand"
      />
      <p v-if="offlineEmpty" class="conversation-panel__note">
        No stored conversation, and this machine is offline.
      </p>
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
.conversation-panel__note {
  margin: 8px 0 0;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.conversation-panel__scroll {
  flex: 1 1 0;
  min-height: 160px;
  margin: 12px 0;
  overflow-y: auto;
  overflow-x: hidden;
}
</style>
