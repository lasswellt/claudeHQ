<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { parseSnippet } from '../../stores/history';
import type { ContentHit, SnippetPart } from '../../stores/history';

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  to: string;
  snippet?: SnippetPart[];
}

// A leading "?" searches conversation text instead of filtering pages.
const SEARCH_PREFIX = '?';
const SEARCH_DEBOUNCE_MS = 250;

const MAX_RESULTS = 8;

const props = defineProps<{ open: boolean; items: CommandItem[] }>();
const emit = defineEmits<{
  'update:open': [value: boolean];
  navigate: [to: string];
}>();

const query = ref('');
const activeIndex = ref(0);
const input = ref<HTMLInputElement | null>(null);
let previous: HTMLElement | null = null;

const contentMode = computed<boolean>(() => query.value.startsWith(SEARCH_PREFIX));
const contentTerm = computed<string>(() => query.value.slice(SEARCH_PREFIX.length).trim());
const contentItems = ref<CommandItem[]>([]);
const contentLoading = ref(false);
const contentError = ref<string | null>(null);
let contentTimer: ReturnType<typeof setTimeout> | null = null;
let contentGen = 0;

function hitLabel(h: ContentHit): string {
  const title = (h as ContentHit & { title?: string }).title;
  return title || h.display_name || h.prompt || h.id;
}

async function searchContent(term: string, gen: number): Promise<void> {
  try {
    const res = await fetch(`/api/history/search?${new URLSearchParams({ q: term }).toString()}`);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) msg = data.error;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(msg);
    }
    const data = (await res.json()) as { sessions: ContentHit[] };
    if (gen !== contentGen) return;
    contentItems.value = data.sessions.slice(0, MAX_RESULTS).map((h) => ({
      id: `hit-${h.id}`,
      label: hitLabel(h),
      to: `/sessions/${h.id}?message=${h.hit.seq}`,
      snippet: parseSnippet(h.hit.snippet),
    }));
  } catch (e) {
    if (gen !== contentGen) return;
    contentItems.value = [];
    contentError.value = e instanceof Error ? e.message : 'Search failed';
  } finally {
    if (gen === contentGen) contentLoading.value = false;
  }
}

watch(contentTerm, (term) => {
  if (contentTimer) clearTimeout(contentTimer);
  const gen = ++contentGen;
  contentItems.value = [];
  contentError.value = null;
  if (!contentMode.value || !term) {
    contentLoading.value = false;
    return;
  }
  contentLoading.value = true;
  contentTimer = setTimeout(() => {
    contentTimer = null;
    void searchContent(term, gen);
  }, SEARCH_DEBOUNCE_MS);
});

watch(contentMode, (on) => {
  if (!on) {
    ++contentGen;
    contentItems.value = [];
    contentError.value = null;
    contentLoading.value = false;
  }
});

onUnmounted(() => {
  if (contentTimer) clearTimeout(contentTimer);
});

const emptyText = computed<string>(() => {
  if (!contentMode.value) return 'No matches';
  if (!contentTerm.value) return 'Type to search conversation text';
  if (contentLoading.value) return 'Searching';
  return contentError.value ? `Search failed: ${contentError.value}` : 'No conversations match';
});

const results = computed<CommandItem[]>(() => {
  if (contentMode.value) return contentItems.value;
  const q = query.value.trim().toLowerCase();
  const list = q
    ? props.items.filter(
        (i) => i.label.toLowerCase().includes(q) || (i.hint ?? '').toLowerCase().includes(q),
      )
    : props.items;
  return list.slice(0, MAX_RESULTS);
});

const activeId = computed(() => {
  const item = results.value[activeIndex.value];
  return item ? `cmd-opt-${item.id}` : undefined;
});

watch(query, () => {
  activeIndex.value = 0;
});

watch(
  () => props.open,
  async (isOpen, wasOpen) => {
    if (isOpen) {
      previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      query.value = '';
      activeIndex.value = 0;
      await nextTick();
      input.value?.focus();
    } else if (wasOpen) {
      previous?.focus();
      previous = null;
    }
  },
);

function close(): void {
  emit('update:open', false);
}

function choose(item: CommandItem): void {
  emit('navigate', item.to);
  close();
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    close();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (results.value.length) activeIndex.value = (activeIndex.value + 1) % results.value.length;
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (results.value.length) {
      activeIndex.value = (activeIndex.value - 1 + results.value.length) % results.value.length;
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const item = results.value[activeIndex.value];
    if (item) choose(item);
  }
}
</script>

<template>
  <div v-if="open" class="cmd" data-shortcuts="off">
    <div class="cmd__scrim" data-test="command-scrim" @click="close" />
    <div class="cmd__panel" role="dialog" aria-modal="true" aria-label="Command bar">
      <input
        ref="input"
        v-model="query"
        class="cmd__input"
        type="text"
        role="combobox"
        aria-label="Search pages and sessions"
        aria-expanded="true"
        aria-controls="cmd-listbox"
        :aria-activedescendant="activeId"
        autocomplete="off"
        placeholder="Go to... (? searches conversations)"
        @keydown="onKeydown"
      />
      <ul
        v-if="results.length"
        id="cmd-listbox"
        class="cmd__list"
        role="listbox"
        aria-label="Results"
      >
        <li
          v-for="(item, i) in results"
          :id="`cmd-opt-${item.id}`"
          :key="item.id"
          class="cmd__opt"
          role="option"
          :aria-selected="i === activeIndex"
          :data-active="i === activeIndex"
          @click="choose(item)"
          @mousemove="activeIndex = i"
        >
          <span class="cmd__label">{{ item.label }}</span>
          <span v-if="item.snippet" class="cmd__hint">
            <template v-for="(part, i) in item.snippet" :key="i">
              <mark v-if="part.match" class="cmd__mark">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </span>
          <span v-else-if="item.hint" class="cmd__hint">{{ item.hint }}</span>
        </li>
      </ul>
      <p v-else class="cmd__empty" role="status">{{ emptyText }}</p>
    </div>
  </div>
</template>

<style scoped>
.cmd__scrim {
  position: fixed;
  inset: 0;
  z-index: 2000;
  background: rgba(0, 0, 0, 0.6);
}
.cmd__panel {
  position: fixed;
  top: 12vh;
  left: 50%;
  z-index: 2001;
  width: min(560px, calc(100vw - 24px));
  transform: translateX(-50%);
  background: rgb(var(--v-theme-surface));
  color: rgb(var(--v-theme-on-surface));
  border: 1px solid rgb(var(--v-border-color));
}
.cmd__input {
  box-sizing: border-box;
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  border-bottom: 1px solid rgb(var(--v-border-color));
  outline: none;
}
.cmd__input:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: -2px;
}
.cmd__list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 60vh;
  overflow-y: auto;
}
.cmd__opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 0 12px;
  cursor: pointer;
  border-left: 2px solid transparent;
}
.cmd__opt[data-active='true'] {
  border-left-color: rgb(var(--v-theme-primary));
  font-weight: 700;
}
.cmd__label,
.cmd__hint {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cmd__hint {
  font-size: 12px;
  opacity: 0.7;
}
.cmd__mark {
  background: transparent;
  color: rgb(var(--v-theme-primary));
  font-weight: 700;
}
.cmd__empty {
  margin: 0;
  padding: 16px 12px;
  opacity: 0.7;
}
</style>
