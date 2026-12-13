<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { MachineRecord, SessionRecord } from '@chq/shared/browser';
import { buildAttachCommand, buildAttachUrl, defaultSshHost, isValidSshHost } from '../../utils/attachCommand';

interface Props {
  session: SessionRecord;
  machine: MachineRecord | undefined;
  touch: boolean;
}

const props = defineProps<Props>();
const emit = defineEmits<{ close: [] }>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function hostKey(): string {
  return `chq.sshHost.${props.session.machine_id}`;
}

function readHost(): string {
  let stored: string | null = null;
  try {
    stored = storage()?.getItem(hostKey()) ?? null;
  } catch {
    stored = null;
  }
  return stored ?? defaultSshHost(props.machine, props.session.machine_id);
}

const host = ref(readHost());
const hostValid = computed(() => isValidSshHost(host.value));

watch(host, (value) => {
  if (!isValidSshHost(value)) return;
  try {
    storage()?.setItem(hostKey(), value);
  } catch {
    /* storage unavailable: host stays for this panel only */
  }
});

const command = computed(() => buildAttachCommand(props.session, host.value));
const url = computed(() => buildAttachUrl(props.session));
const attachable = computed(() => buildAttachCommand(props.session, 'host') !== null);

const copied = ref(false);
const copyFailed = ref(false);

async function copy(): Promise<void> {
  const text = command.value;
  if (text === null) return;
  copied.value = false;
  copyFailed.value = false;
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(text);
    copied.value = true;
  } catch {
    copyFailed.value = true;
  }
}

watch(command, () => {
  copied.value = false;
  copyFailed.value = false;
});
</script>

<template>
  <section class="attach" aria-label="Attach from a terminal" @keydown.esc.stop.prevent="emit('close')">
    <p v-if="!attachable" class="attach__note" data-attach="unavailable">
      This session cannot be attached from a terminal
    </p>
    <template v-else>
      <label class="attach__label" for="attach-ssh-host">ssh host</label>
      <input
        id="attach-ssh-host"
        v-model="host"
        class="attach__input"
        type="text"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        :aria-invalid="!hostValid"
        aria-describedby="attach-host-error"
      />
      <p v-if="!hostValid" id="attach-host-error" class="attach__error" role="alert" data-attach="host-error">
        Invalid ssh host: use letters, digits, . _ @ - and do not start with -
      </p>

      <code v-if="command" class="attach__command" data-attach="command">{{ command }}</code>
      <div class="attach__actions">
        <button type="button" class="attach__btn" data-attach="copy" :disabled="!hostValid" @click="copy">
          {{ copied ? 'Copied' : 'Copy' }}
        </button>
        <a
          v-if="!touch && url"
          class="attach__btn attach__link"
          data-attach="open"
          :href="hostValid ? url : undefined"
          :aria-disabled="!hostValid"
          :class="{ 'attach__link--disabled': !hostValid }"
        >
          Open in terminal
        </a>
      </div>
      <p v-if="copyFailed" class="attach__error" role="status" data-attach="copy-failed">
        Could not copy automatically. Select the command above and copy it by hand.
      </p>

      <details class="attach__setup">
        <summary class="attach__summary">Set up one-click open on this laptop</summary>
        <p class="attach__note">
          Run <code>scripts/install-desktop-handler.sh</code> on this laptop to register the chq:// link.
        </p>
        <p class="attach__note">
          Map machine ids to ssh hosts in <code>~/.config/chq/hosts</code>.
        </p>
        <p class="attach__note">When Chrome asks to open the link, choose 'Always allow'.</p>
      </details>

      <p class="attach__note">
        Your terminal takes over the window size while you type in it; use Fit to this screen to take it back.
      </p>
    </template>

    <button type="button" class="attach__btn attach__close" data-attach="close" @click="emit('close')">Close</button>
  </section>
</template>

<style scoped>
.attach {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: rgb(var(--v-theme-surface));
  color: rgb(var(--v-theme-on-surface));
}
.attach__label {
  font-size: 14px;
}
.attach__input {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: inherit;
  font: inherit;
}
.attach__input[aria-invalid='true'] {
  border-color: rgb(var(--v-theme-error));
}
.attach__command {
  display: block;
  padding: 12px;
  border: 1px solid rgb(var(--v-border-color));
  font-family: monospace;
  font-size: 14px;
  overflow-x: auto;
  white-space: pre;
}
.attach__actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.attach__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  min-width: 44px;
  padding: 0 16px;
  border: 1px solid rgb(var(--v-border-color));
  background: transparent;
  color: rgb(var(--v-theme-on-surface));
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.attach__btn:focus-visible,
.attach__input:focus-visible,
.attach__summary:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
.attach__btn:disabled,
.attach__link--disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.attach__error {
  margin: 0;
  font-size: 14px;
  color: rgb(var(--v-theme-error));
}
.attach__note {
  margin: 0;
  font-size: 14px;
}
.attach__summary {
  min-height: 44px;
  display: flex;
  align-items: center;
  cursor: pointer;
}
.attach__close {
  align-self: flex-start;
}
</style>
