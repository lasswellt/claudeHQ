<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ConversationPanel from '../../components/session/ConversationPanel.vue';
import type { StatusTone } from '../../components/console/StatusWord.vue';
import type { ReadoutItem } from '../../components/console/Readout.vue';
import { useRoute, useRouter } from 'vue-router';
import { useSessionsStore } from '../../stores/sessions';
import TerminalView from '../../components/terminal/TerminalView.vue';
import TerminalInput from '../../components/terminal/TerminalInput.vue';
import TerminalKeyBar from '../../components/terminal/TerminalKeyBar.vue';
import { stopMode } from '../../utils/stopMode';
import { displayState, isDormant } from '../../utils/sessionState';
import ApprovalBanner from '../../components/approval/ApprovalBanner.vue';
import { useApprovalsStore } from '../../stores/approvals';
import { formatElapsed } from '../../utils/elapsed';
import { attachKind } from '../../utils/attachCommand';
import { useMachinesStore } from '../../stores/machines';
import { useFillViewport } from '../../composables/useFillViewport';

definePageMeta({ layout: 'default' });

// The page root fills the visible window: one pane takes the spare height, the rest keep theirs.
// When the pane would get less than PANE_COMFORT_PX above its minimum, the secondary rows become
// compact, then tight, instead of the pane being crushed. useFillViewport measures what the rows
// need at the current width and sets these classes on the root itself (they are not bound in the
// template).
const pageRef = ref<HTMLElement | null>(null);
const DENSITY_CLASSES = ['session-page--compact', 'session-page--tight'] as const;
const PANE_COMFORT_PX = 80;
const { level: density } = useFillViewport(pageRef, {
  compactClasses: DENSITY_CLASSES,
  comfort: PANE_COMFORT_PX,
});
const tight = computed(() => density.value >= DENSITY_CLASSES.length);

const route = useRoute();
const router = useRouter();
const sessionsStore = useSessionsStore();
const machinesStore = useMachinesStore();
const sessionId = computed(() => route.params.id as string);
const session = computed(() => sessionsStore.sessionById.get(sessionId.value));
type Panel = 'stop' | 'resume' | 'fork' | 'terminal' | null;
// Only one confirm strip or panel is open at a time.
const openPanel = ref<Panel>(null);
const RESUME_DEFAULT_PROMPT = 'Continue where you left off.';
const resumePrompt = ref(RESUME_DEFAULT_PROMPT);
const resumeBlock = ref<string | null>(null);
const resuming = ref(false);
const actionError = ref<string | null>(null);
// Conversation / terminal tab selector (conversation only for Claude agent_view sessions).
const activeTab = ref<'conversation' | 'terminal'>('terminal');
let tabChosen = false;

const isCompleted = computed(
  () =>
    session.value?.status === 'completed' ||
    session.value?.status === 'failed' ||
    session.value?.status === 'cancelled',
);

const machine = computed(() =>
  session.value ? machinesStore.machineById.get(session.value.machine_id) : undefined,
);
const touch = computed(() => window.matchMedia('(pointer: coarse)').matches);
const canAttachFromTerminal = computed(
  () => !!session.value && attachKind(session.value) !== null && !isCompleted.value,
);

const isAgentView = computed(() => session.value?.source === 'agent_view');
const viewOnly = computed(() => isAgentView.value && session.value?.attachable === false);
const dormant = computed(() => !!session.value && isDormant(session.value));
const waking = ref(false);
const hasConversationTab = computed(() => isAgentView.value && session.value?.kind !== 'terminal');
const conversationRef = ref<InstanceType<typeof ConversationPanel> | null>(null);

// Phones and coarse pointers open on the conversation; one tap reaches the terminal.
watch(
  hasConversationTab,
  (has) => {
    if (!has || tabChosen) return;
    tabChosen = true;
    const phone =
      window.matchMedia('(pointer: coarse)').matches ||
      window.matchMedia('(max-width: 600px)').matches;
    if (phone) activeTab.value = 'conversation';
  },
  { immediate: true },
);
const stopping = ref(false);
let attached = false;
const sharedSize = ref<boolean | null>(null);
const attachMode = ref<'control' | 'readonly'>('control');
const fitting = ref(false);
const fitError = ref<string | null>(null);
// Shown on every confirmed control-mode attach: Fit takes the size from another viewer (tmux client
// or another dashboard). sharedSize === null means the attach result is not known yet.
const showFit = computed(() => sharedSize.value !== null && attachMode.value === 'control');
// Fitted terminal size (from TerminalView); attach waits for it so the PTY gets the real size.
const termSize = ref<{ cols: number; rows: number } | null>(null);

const terminalRef = ref<InstanceType<typeof TerminalView> | null>(null);

function onKeyBar(sequence: string): void {
  terminalRef.value?.sendInput(sequence);
}

function onTerminalFit(size: { cols: number; rows: number }): void {
  termSize.value = size;
  void maybeAttach();
}

async function maybeAttach(): Promise<void> {
  if (attached || !isAgentView.value || viewOnly.value || !termSize.value) return;
  // A dormant session has no live process; attaching restarts it, so only the button does that.
  if (dormant.value) return;
  attached = true;
  try {
    const res = await sessionsStore.attachSession(
      sessionId.value,
      termSize.value,
      attachMode.value,
    );
    sharedSize.value = res.sharedSize;
    // The hub reports the live attach's mode (a second viewer joins it), so adopt it over the requested one.
    attachMode.value = res.mode;
    // No size claim here: a second viewer opening the page must not take the size; only Fit claims.
  } catch (e) {
    attached = false;
    actionError.value = e instanceof Error ? e.message : 'Failed to attach';
  }
}

async function wakeAndAttach(): Promise<void> {
  if (waking.value || !termSize.value) return;
  waking.value = true;
  actionError.value = null;
  try {
    const res = await sessionsStore.attachSession(
      sessionId.value,
      termSize.value,
      attachMode.value,
    );
    attached = true;
    sharedSize.value = res.sharedSize;
    attachMode.value = res.mode;
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Failed to wake the session';
  } finally {
    waking.value = false;
  }
}

async function fitToScreen(): Promise<void> {
  if (fitting.value) return;
  fitting.value = true;
  fitError.value = null;
  try {
    await sessionsStore.fitSession(sessionId.value);
    sharedSize.value = false;
    terminalRef.value?.claimSize();
  } catch (e) {
    fitError.value = e instanceof Error ? e.message : 'Failed to fit the terminal';
  } finally {
    fitting.value = false;
  }
}

// Client-side only: this viewer stops sending keystrokes/resizes. The agent's shared attach
// PTY is not re-attached (attach is a no-op when already attached).
function toggleReadOnly(): void {
  attachMode.value = attachMode.value === 'readonly' ? 'control' : 'readonly';
}

// Approvals: the oldest pending one for this session, live via the store's handlers.
const approvalsStore = useApprovalsStore();
const approvalBusy = ref(false);
const approvalError = ref<string | null>(null);
const pendingApproval = computed(
  () =>
    approvalsStore.pending
      .filter((a) => a.session_id === sessionId.value)
      .sort((a, b) => a.created_at - b.created_at)[0],
);

async function decideApproval(decision: 'approve' | 'deny', remember = false): Promise<void> {
  const approval = pendingApproval.value;
  if (!approval) return;
  approvalBusy.value = true;
  approvalError.value = null;
  try {
    await approvalsStore.respond(approval.id, decision, undefined, remember);
  } catch (e) {
    approvalError.value = e instanceof Error ? e.message : 'Failed to send decision';
  } finally {
    approvalBusy.value = false;
  }
}

// Readout: state, elapsed (ticks every 10s while running), machine.
const nowSec = ref(Date.now() / 1000);
let tick: ReturnType<typeof setInterval> | null = null;

function sentenceCase(value: string): string {
  const text = value.replace(/[_-]+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const readoutItems = computed<ReadoutItem[]>(() => {
  const s = session.value;
  if (!s) return [];
  const state = isDormant(s) ? 'dormant' : displayState(s);
  const tone: StatusTone | undefined =
    s.status === 'failed' ? 'fault' : s.status === 'running' ? 'accent' : undefined;
  const start = s.started_at ?? s.created_at;
  const branch = s.branch ?? (s.head_sha ? `detached ${s.head_sha.slice(0, 7)}` : undefined);
  return [
    { label: 'State', value: sentenceCase(state), tone },
    { label: 'Elapsed', value: formatElapsed(start, s.ended_at, nowSec.value) },
    { label: 'Machine', value: s.machine_id },
    ...(branch ? [{ label: 'Branch', value: branch }] : []),
  ];
});

// View-only sessions: read the conversation instead of mounting a terminal.
const continueText = ref('');
const continuing = ref(false);
const continueError = ref<string | null>(null);
const rehostStep = ref<'idle' | 'confirm' | 'interrupt'>('idle');
const rehosting = ref(false);
const rehostError = ref<string | null>(null);

async function continueAsCopy(): Promise<void> {
  const text = continueText.value.trim();
  if (!text || continuing.value) return;
  continuing.value = true;
  continueError.value = null;
  try {
    const res = await sessionsStore.continueSession(sessionId.value, text);
    continueText.value = '';
    if (res.forkedSessionId) {
      await router.push(`/sessions/${res.forkedSessionId}`);
    } else {
      await Promise.all([sessionsStore.fetchSessions(), conversationRef.value?.refresh()]);
    }
  } catch (e) {
    continueError.value = e instanceof Error ? e.message : 'Failed to continue the session';
  } finally {
    continuing.value = false;
  }
}

async function performRehost(interrupt: boolean): Promise<void> {
  if (rehosting.value) return;
  rehosting.value = true;
  rehostError.value = null;
  try {
    const res = await sessionsStore.rehostSession(
      sessionId.value,
      interrupt ? { interrupt: true } : undefined,
    );
    if (res.kind === 'working') {
      rehostStep.value = 'interrupt';
      return;
    }
    rehostStep.value = 'idle';
    await sessionsStore.fetchSessions();
  } catch (e) {
    rehostStep.value = 'idle';
    rehostError.value = e instanceof Error ? e.message : 'Failed to restart the session';
  } finally {
    rehosting.value = false;
  }
}

onMounted(async () => {
  tick = setInterval(() => {
    if (isRunning.value) nowSec.value = Date.now() / 1000;
  }, 10_000);
  void approvalsStore.fetchApprovals('pending');
  if (!session.value) {
    await sessionsStore.fetchSessions();
  }
  await maybeAttach();
});

onBeforeUnmount(() => {
  if (tick) clearInterval(tick);
});

function closePanel(): void {
  if (stopping.value || resuming.value) return;
  openPanel.value = null;
}

async function deleteSession(): Promise<void> {
  const res = await fetch(`/api/sessions/${sessionId.value}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Kill failed: HTTP ${res.status}`);
}

async function performStop(): Promise<void> {
  if (!session.value) return;
  stopping.value = true;
  actionError.value = null;
  try {
    if (stopMode(session.value).method === 'POST') {
      await sessionsStore.stopBgSession(sessionId.value);
    } else {
      await deleteSession();
    }
    openPanel.value = null;
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Failed to stop session';
  } finally {
    stopping.value = false;
  }
}

function requestStop(): void {
  if (!session.value) return;
  if (stopMode(session.value).confirm) {
    openPanel.value = 'stop';
  } else {
    openPanel.value = null;
    void performStop();
  }
}

const isRunning = computed(() => session.value?.status === 'running');

const statusColor: Record<string, string> = {
  running: 'success',
  completed: 'default',
  failed: 'error',
  queued: 'info',
};

async function openResumePanel(kind: 'resume' | 'fork'): Promise<void> {
  actionError.value = null;
  resumePrompt.value = RESUME_DEFAULT_PROMPT;
  resumeBlock.value = null;
  openPanel.value = kind;
  try {
    const check = await sessionsStore.resumeCheck(sessionId.value);
    resumeBlock.value = check.canResume ? null : (check.reason ?? 'This session cannot be resumed.');
  } catch (e) {
    resumeBlock.value = e instanceof Error ? e.message : 'Could not check whether this session can be resumed';
  }
}

async function resumeSession(): Promise<void> {
  const prompt = resumePrompt.value.trim();
  if (!prompt || resumeBlock.value) return;
  resuming.value = true;
  actionError.value = null;
  try {
    const res = await sessionsStore.resumeSession(sessionId.value, {
      fork: openPanel.value === 'fork',
      prompt,
    });
    openPanel.value = null;
    resumePrompt.value = RESUME_DEFAULT_PROMPT;
    if (res.sessionId !== sessionId.value) void router.push(`/sessions/${res.sessionId}`);
    else void sessionsStore.fetchSessions();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Failed to resume session';
  } finally {
    resuming.value = false;
  }
}

onMounted(() => {
  if (route.query.resume === '1') void openResumePanel('resume');
});
</script>

<template>
  <div ref="pageRef" data-fill-viewport class="session-page">
    <div class="d-flex flex-wrap align-center ga-2 ga-sm-3">
      <v-btn icon="mdi-arrow-left" variant="text" aria-label="Back" @click="router.back()" />
      <h1 class="session-page__title">Session</h1>
      <v-chip v-if="session" :color="statusColor[session.status] ?? 'default'" size="small">
        {{ session.status }}
      </v-chip>
      <v-spacer />
      <div class="d-flex flex-wrap ga-2">
        <v-btn
          v-if="isCompleted"
          color="primary"
          variant="tonal"
          prepend-icon="mdi-message-reply"
          @click="openResumePanel('resume')"
        >
          Resume
        </v-btn>
        <v-btn
          v-if="session"
          variant="tonal"
          prepend-icon="mdi-source-fork"
          @click="openResumePanel('fork')"
        >
          Fork
        </v-btn>
        <v-btn
          v-if="canAttachFromTerminal"
          variant="tonal"
          prepend-icon="mdi-laptop"
          @click="openPanel = 'terminal'"
        >
          Attach locally
        </v-btn>
        <v-btn
          v-if="!viewOnly && (isAgentView || isRunning)"
          :disabled="stopping"
          color="error"
          variant="tonal"
          prepend-icon="mdi-stop"
          @click="requestStop"
        >
          Stop
        </v-btn>
      </div>
    </div>

    <!-- State readout and prompt/machine/directory. On short windows the details become one
         truncated line (focus the prompt to read it all) and, when wide enough, share the row. -->
    <div v-if="session" class="session-facts">
      <ConsoleReadout :items="readoutItems" class="session-readout" />
      <section class="session-meta" aria-label="Session details">
        <div class="session-meta__item session-meta__item--prompt">
          <div class="session-meta__label">Prompt</div>
          <div
            class="session-meta__value session-meta__value--prompt"
            tabindex="0"
            :title="session.prompt"
          >
            {{ session.prompt }}
          </div>
        </div>
        <div class="session-meta__item session-meta__item--machine">
          <div class="session-meta__label">Machine</div>
          <div class="session-meta__value">{{ session.machine_id }}</div>
        </div>
        <div class="session-meta__item session-meta__item--cwd">
          <div class="session-meta__label">Directory</div>
          <div class="session-meta__value" :title="session.cwd">{{ session.cwd }}</div>
        </div>
      </section>
    </div>

    <div v-if="openPanel" @keydown.esc="closePanel">
      <ConsoleConfirmStrip
        v-if="openPanel === 'stop'"
        message="Stop this session? The process is ended and cannot be resumed."
        cancel-label="Keep running"
        confirm-label="Stop session"
        :busy="stopping"
        @cancel="closePanel"
        @confirm="performStop"
      />
      <section
        v-else-if="openPanel === 'resume' || openPanel === 'fork'"
        class="resume-panel"
        :aria-label="openPanel === 'fork' ? 'Fork session' : 'Resume session'"
      >
        <v-alert v-if="resumeBlock" type="warning" variant="tonal" class="mb-3">
          {{ resumeBlock }}
        </v-alert>
        <v-textarea
          v-model="resumePrompt"
          label="Prompt"
          rows="2"
          autofocus
          :disabled="resuming"
        />
        <v-btn v-if="resumeBlock" variant="text" @click="closePanel">Close</v-btn>
        <ConsoleConfirmStrip
          v-else
          :message="
            (openPanel === 'fork'
              ? 'Fork this session into a new one with the same history. '
              : 'Continue this session on its machine. ') +
            'Every permission will be asked: the resumed session starts in manual permission mode, whatever mode it used before. ' +
            'Not restored: MCP server flags and extra directories added with --add-dir.'
          "
          cancel-label="Cancel"
          :confirm-label="openPanel === 'fork' ? 'Fork session' : 'Resume session'"
          :busy="resuming"
          @cancel="closePanel"
          @confirm="resumeSession"
        />
      </section>
      <ConsoleAttachPanel
        v-else-if="openPanel === 'terminal' && session"
        :session="session"
        :machine="machine"
        :touch="touch"
        @close="closePanel"
      />
    </div>

    <v-alert
      v-if="actionError"
      type="error"
      variant="tonal"
      closable
      @click:close="actionError = null"
    >
      {{ actionError }}
    </v-alert>

    <v-alert v-if="!session && !sessionsStore.loading" type="warning" variant="tonal">
      Session not found.
    </v-alert>

    <template v-else-if="session">
      <div v-if="viewOnly" :class="['view-banner', { 'view-banner--open': rehostStep !== 'idle' }]">
        <p class="view-notice view-banner__text" :tabindex="tight ? 0 : undefined">
          This session is running in a terminal on {{ session.machine_id }}. You can read it here.
          To control it from claudeHQ, type /bg in that terminal, or continue it below as a
          background copy.
        </p>
        <div :class="['rehost-block', { 'rehost-block--open': rehostStep !== 'idle' }]">
          <ConsoleConfirmStrip
            v-if="rehostStep === 'confirm'"
            message="Restart this session in claudeHQ? The conversation is kept. A running tool call and background shells are not."
            cancel-label="Cancel"
            confirm-label="Restart in claudeHQ"
            :busy="rehosting"
            @cancel="rehostStep = 'idle'"
            @confirm="performRehost(false)"
          />
          <ConsoleConfirmStrip
            v-else-if="rehostStep === 'interrupt'"
            message="This session is working. Restarting interrupts the running turn."
            cancel-label="Cancel"
            confirm-label="Interrupt the running turn"
            :busy="rehosting"
            @cancel="rehostStep = 'idle'"
            @confirm="performRehost(true)"
          />
          <v-btn v-else :disabled="rehosting" @click="rehostStep = 'confirm'">
            {{ rehosting ? 'Restarting…' : 'Restart in claudeHQ' }}
          </v-btn>
          <p v-if="rehosting" class="view-notice rehost-block__status" role="status">Restarting…</p>
          <p v-if="rehostError" class="continue-form__error rehost-block__status" role="alert">
            {{ rehostError }}
          </p>
        </div>
      </div>

      <ConversationPanel
        v-if="viewOnly"
        ref="conversationRef"
        :session-id="sessionId"
        class="session-fill"
      >
        <form class="continue-form" @submit.prevent="continueAsCopy">
          <label class="continue-form__label" for="continue-text"
            >Continue as a background copy</label
          >
          <textarea
            id="continue-text"
            v-model="continueText"
            class="continue-form__input"
            rows="2"
          />
          <button
            type="submit"
            class="continue-form__submit"
            :disabled="!continueText.trim() || continuing"
          >
            Send and continue
          </button>
          <p v-if="continueError" class="continue-form__error" role="alert">{{ continueError }}</p>
          <p class="continue-form__hint" :tabindex="tight ? 0 : undefined">
            The terminal session is not changed. The copy continues from the same conversation in
            the same directory.
          </p>
        </form>
      </ConversationPanel>

      <!-- Terminal / Events tabs -->
      <v-card v-if="!viewOnly" class="session-fill session-card">
        <!-- 44px: a tab is a v-btn and takes the app-wide 44px button height, so a shorter bar
             would cut off its bottom edge and the selected-tab marker with it. -->
        <v-tabs v-model="activeTab" :height="44" class="session-tabs">
          <v-tab v-if="hasConversationTab" value="conversation">
            <v-icon start>mdi-message-text</v-icon>
            Conversation
          </v-tab>
          <v-tab value="terminal">
            <v-icon start>mdi-console</v-icon>
            Terminal
          </v-tab>
        </v-tabs>
        <v-divider />
        <v-window v-model="activeTab" class="session-window">
          <v-window-item v-if="hasConversationTab" value="conversation" eager class="session-item">
            <ConversationPanel :session-id="sessionId" :active="activeTab === 'conversation'" />
          </v-window-item>
          <!-- Not eager: xterm measures its cells at open, and a hidden (display:none) container gives
               0x0. v-window mounts this item on first show and keeps it, so tab switches never
               re-attach; a phone that opens on Conversation attaches only when it opens the terminal. -->
          <v-window-item value="terminal" class="session-item">
            <div class="terminal-wrapper">
              <TerminalView
                ref="terminalRef"
                :session-id="sessionId"
                :readonly="viewOnly || !isRunning || attachMode === 'readonly'"
                @fit="onTerminalFit"
              />
            </div>
            <div v-if="isAgentView" class="attach-bar">
              <button
                v-if="dormant"
                type="button"
                class="attach-bar__btn"
                :disabled="waking || !termSize"
                @click="wakeAndAttach"
              >
                {{ waking ? 'Waking…' : 'Wake and attach' }}
              </button>
              <button
                type="button"
                class="attach-bar__btn"
                :aria-pressed="attachMode === 'readonly'"
                @click="toggleReadOnly"
              >
                Read only: {{ attachMode === 'readonly' ? 'on' : 'off' }}
              </button>
              <button
                v-if="showFit"
                type="button"
                class="attach-bar__btn"
                :disabled="fitting"
                @click="fitToScreen"
              >
                {{ fitting ? 'Fitting…' : 'Fit to this screen' }}
              </button>
              <p v-if="fitError" class="continue-form__error" role="alert">{{ fitError }}</p>
            </div>
            <TerminalKeyBar v-if="!viewOnly && attachMode !== 'readonly'" @key="onKeyBar" />
          </v-window-item>
        </v-window>
      </v-card>

      <ApprovalBanner
        v-if="pendingApproval"
        :approval="pendingApproval"
        :busy="approvalBusy"
        :error="approvalError"
        @approve="(remember: boolean) => decideApproval('approve', remember)"
        @deny="decideApproval('deny')"
      />

      <!-- Input -->
      <TerminalInput
        v-if="!viewOnly && attachMode !== 'readonly'"
        :session-id="sessionId"
        :disabled="!isRunning"
      />
    </template>
  </div>
</template>

<style scoped>
/* Page column. useFillViewport measures the height left in the visible window and writes
   --fill-height; the column is at least that tall and one pane (.session-fill) takes the spare
   height. Nothing in the column shrinks below its content, so a window too short for the minimum
   scrolls the page instead of clipping. 100dvh only covers the frame before the first measure. */
.session-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: var(--fill-height, 100dvh);
  margin-bottom: var(--fill-inset, 0px);
}
/* The session-page--compact and session-page--tight classes are added to the root by
   useFillViewport: compact once the pane would get under 80px above its minimum, tight when compact
   is not enough either. Tight implies compact. */
.session-page--compact {
  gap: 12px;
}
.session-page--tight {
  gap: 6px;
}
.session-page > * {
  flex: 0 0 auto;
  min-width: 0;
}
.session-page > .session-fill {
  flex: 1 0 auto;
}
.session-facts {
  display: flex;
  flex-direction: column;
  gap: inherit;
}
.session-facts > * {
  flex: 0 0 auto;
  min-width: 0;
}
/* Explicit size and no margin: the browser's default h1 margins made this row twice as tall. */
.session-page__title {
  margin: 0;
  font-size: 24px;
  font-weight: 500;
  line-height: 1.2;
}

/* Tab card: .v-card and .v-window are overflow:hidden, so their automatic flex minimum is 0. Every
   level grows but never shrinks (flex: 1 0 auto); the content-based minimum comes from the innermost
   pane (flex: 1 1 0 with a min-height), which is the only box whose content scrolls. */
.session-card {
  display: flex;
  flex-direction: column;
}
.session-card > * {
  flex: 0 0 auto;
}
.session-card > .session-window {
  flex: 1 0 auto;
  display: flex;
  flex-direction: column;
}
.session-window :deep(.v-window__container) {
  flex: 1 0 auto;
}
/* While useFillViewport measures what the page needs, every tab counts the same (the tallest
   minimum: terminal, attach bar and key bar) and a height pinned for a tab transition is ignored,
   so the compact level does not depend on which tab is open. The window is a plain block meanwhile
   so its content does not grow into that minimum: a pane must never be taller while measured than
   it is on screen, or a scrolled pane would lose its position. (Not done through the container's
   flex: v-window gives it a transition on every property.) */
.session-page[data-fill-measure] .session-card > .session-window {
  display: block;
  min-height: 280px;
}
.session-page[data-fill-measure] .session-window :deep(.v-window__container) {
  height: auto !important;
}
/* height: 100% only resolves while v-window pins the container height for a tab transition; it
   keeps the leaving (absolutely positioned) item, and the terminal in it, at full size. */
.session-item {
  flex: 1 0 auto;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.terminal-wrapper {
  position: relative;
  flex: 1 1 0;
  min-height: 160px;
  max-width: 100%;
}
/* Absolute fill, not percentages: a percentage height would not resolve against a flexed,
   auto-height parent, and while the tab is hidden (display: none) xterm's fit addon reads a
   computed "100%" as 100px and shrinks the terminal to a few rows. With auto it skips the fit. */
.terminal-wrapper :deep(.terminal-wrap),
.terminal-wrapper :deep(.terminal-container) {
  position: absolute;
  inset: 0;
  width: auto;
  height: auto;
}
.terminal-wrapper :deep(.terminal-container) {
  min-height: 0;
}
.attach-bar,
.session-item > .terminal-keybar {
  flex: 0 0 auto;
}
.attach-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
}
.session-page--tight .attach-bar {
  padding-top: 4px;
  padding-bottom: 4px;
}
.attach-bar__btn {
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 16px;
  cursor: pointer;
}
.attach-bar__btn[aria-pressed='true'] {
  border-color: rgb(var(--v-theme-primary));
}
.attach-bar__btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* View-only notice and its restart action share a row when there is room. */
.view-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}
.view-notice {
  margin: 0;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
  overflow-wrap: anywhere;
}
.view-banner__text {
  flex: 1 1 320px;
  min-width: 0;
}
.rehost-block {
  flex: 0 1 auto;
  min-width: 0;
}
.rehost-block--open {
  flex: 1 1 100%;
}
.rehost-block__status {
  margin-top: 8px;
}

/* Prompt / machine / directory */
.session-meta {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px 16px;
  padding: 12px 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: rgb(var(--v-theme-surface));
}
.session-meta__item {
  min-width: 0;
}
.session-meta__label {
  font-size: 12px;
  color: rgb(var(--v-theme-text-mid));
}
.session-meta__value {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-meta__value--prompt {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  white-space: normal;
  overflow-wrap: anywhere;
}
.session-meta__value--prompt:focus {
  display: block;
}
.session-page--compact .session-meta {
  display: flex;
  align-items: baseline;
  padding: 6px 12px;
}
.session-page--compact .session-meta__label {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.session-page--compact .session-meta__item--prompt {
  flex: 1 1 0;
}
.session-page--compact .session-meta__item--cwd {
  flex: 0 1 auto;
  max-width: 40%;
}
/* The readout above already shows the machine. */
.session-page--compact .session-meta__item--machine {
  display: none;
}
.session-page--compact .session-meta__value--prompt:not(:focus) {
  display: block;
  white-space: nowrap;
}

/* Readout: label and value on one line on short windows; a single scrolling line when tight. */
.session-page--compact .session-readout {
  gap: 4px 24px;
}
.session-page--compact .session-readout :deep(.readout__item) {
  flex-direction: row;
  align-items: baseline;
  gap: 6px;
}
.session-page--compact .session-readout :deep(.readout__value) {
  font-size: 14px;
  font-weight: 400;
}
.session-page--tight .session-readout {
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: thin;
}
.session-page--tight .session-readout :deep(.readout__item) {
  flex: 0 0 auto;
  white-space: nowrap;
}

/* Tight windows: explanatory text is cut short until it is focused (tap or Tab), the notice sits
   beside its button, and the conversation panel loses some padding. */
.session-page--tight .view-banner:not(.view-banner--open) {
  flex-wrap: nowrap;
}
.session-page--tight .view-banner__text {
  flex-basis: 0;
}
.session-page--tight .view-banner:has(.view-banner__text:focus) {
  flex-wrap: wrap;
}
.session-page--tight .view-banner__text:focus {
  flex-basis: 100%;
}
.session-page--tight .view-banner__text:not(:focus) {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.session-page--tight .continue-form__hint:not(:focus) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Only the vertical padding: a different width would re-wrap every message on each measurement. */
.session-page--tight :deep(.conversation-panel) {
  padding-top: 8px;
  padding-bottom: 8px;
}
.session-page--tight :deep(.conversation-panel__scroll) {
  margin: 6px 0;
}

/* Continue form: the send button sits beside the text box when there is room. */
.continue-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid rgb(var(--v-border-color));
}
.continue-form__label,
.continue-form__error,
.continue-form__hint {
  grid-column: 1 / -1;
  min-width: 0;
}
.continue-form__label {
  font-size: 14px;
}
.continue-form__input {
  width: 100%;
  min-width: 0;
  padding: 8px 12px;
  border: 1px solid rgb(var(--v-border-color));
  background: rgb(var(--v-theme-background));
  color: inherit;
  font-family: inherit;
  font-size: 16px;
  resize: vertical;
}
.continue-form__submit {
  min-height: 44px;
  padding: 0 16px;
  font-family: inherit;
  font-size: 14px;
  cursor: pointer;
  align-self: end;
  border-color: rgb(var(--v-theme-primary));
  background: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-on-primary));
}
.continue-form__submit:disabled {
  opacity: 0.5;
  cursor: default;
}
.continue-form__error {
  margin: 0;
  color: rgb(var(--v-theme-error));
  overflow-wrap: anywhere;
}
.continue-form__hint {
  margin: 0;
  font-size: 13px;
  color: rgb(var(--v-theme-text-mid));
}
.session-page--tight .continue-form {
  gap: 6px;
  padding-top: 8px;
}
.session-page--tight .continue-form__input {
  height: 44px;
}

.resume-panel {
  padding: 12px 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: rgb(var(--v-theme-surface));
}

/* Tight and wide: readout and details share one row. */
@media (min-width: 960px) {
  .session-page--tight .session-facts {
    flex-direction: row;
    align-items: center;
    gap: 24px;
  }
  .session-page--tight .session-facts > .session-readout {
    flex: 0 1 auto;
  }
  .session-page--tight .session-facts > .session-meta {
    flex: 1 1 0;
    min-width: 35%;
  }
}

@media (max-width: 599px) {
  .session-meta {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .session-meta__item--prompt {
    grid-column: 1 / -1;
  }
  .continue-form {
    grid-template-columns: minmax(0, 1fr);
  }
  .continue-form__submit {
    justify-self: start;
  }
  /* Tight: the one-line hint sits beside the send button instead of under it. */
  .session-page--tight .continue-form {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .session-page--tight .continue-form__input {
    grid-column: 1 / -1;
  }
  .session-page--tight .continue-form__hint:not(:focus) {
    grid-column: 2;
    align-self: center;
  }
  /* Both tabs fit the bar at phone width without their icons. */
  .session-tabs :deep(.v-tab .v-icon) {
    display: none;
  }
  /* Both attach buttons on one row at phone width. */
  .attach-bar {
    padding: 8px;
  }
  .attach-bar__btn {
    padding: 0 10px;
    font-size: 14px;
  }
}
</style>
