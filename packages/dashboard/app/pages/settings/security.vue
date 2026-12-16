<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import ConsoleConfirmStrip from '../../components/console/ConfirmStrip.vue';
import { useAuthStore } from '../../stores/auth';

definePageMeta({ layout: 'default' });

const auth = useAuthStore();

type Pending = { kind: 'revoke'; id: string } | { kind: 'all' } | { kind: 'shared-off' } | null;
const pending = ref<Pending>(null);

const confirmMessage = computed(() => {
  const p = pending.value;
  if (!p) return '';
  if (p.kind === 'revoke') return 'Sign this device out?';
  if (p.kind === 'all') return 'Sign out every device, including this one?';
  return `Turn off the shared token? ${auth.blockedMachines?.length ?? 0} machine(s) seen in the last 7 days still use it and will be refused.`;
});

function fmt(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

function reload(): void {
  void auth.fetchSignIns();
  void auth.fetchSettings();
}

function goToLogin(): void {
  // Hard navigation resets the cached auth state in the route middleware.
  window.location.assign('/login');
}

async function onLogout(): Promise<void> {
  if (await auth.logout()) goToLogin();
}

async function confirmPending(): Promise<void> {
  const p = pending.value;
  if (!p) return;
  if (p.kind === 'revoke') {
    await auth.revoke(p.id);
  } else if (p.kind === 'all') {
    if ((await auth.logoutAll(false)) !== null) return goToLogin();
  } else if (await auth.setSharedTokens(false, true)) {
    auth.blockedMachines = null;
  }
  pending.value = null;
}

async function onToggleShared(): Promise<void> {
  const s = auth.settings;
  if (!s) return;
  if (!s.sharedTokens) {
    await auth.setSharedTokens(true);
    return;
  }
  const ok = await auth.setSharedTokens(false);
  if (!ok && auth.blockedMachines) pending.value = { kind: 'shared-off' };
}

async function onLogoutOthers(): Promise<void> {
  await auth.logoutAll(true);
}

onMounted(reload);
</script>

<template>
  <div class="security">
    <h1 class="security__title">Security</h1>

    <section aria-labelledby="signins-h">
      <h2 id="signins-h">Your sign-ins</h2>
      <p v-if="auth.loading && !auth.loaded" role="status">Loading sign-ins</p>
      <div v-else-if="auth.error" role="alert">
        <p>{{ auth.error }}</p>
        <button type="button" class="btn" @click="auth.fetchSignIns()">Retry</button>
      </div>
      <p v-else-if="auth.signIns.length === 0" role="status">No active sign-ins</p>
      <ul v-else class="rows">
        <li v-for="s in auth.signIns" :key="s.id" class="row">
          <div class="row__main">
            <strong>{{ s.userAgent ?? 'Unknown device' }}</strong>
            <span v-if="s.current" class="row__current">this device</span>
            <div class="row__meta">
              {{ s.ip ?? 'unknown ip' }} · signed in {{ fmt(s.createdAt) }} · last seen
              {{ fmt(s.lastSeenAt) }} · expires {{ fmt(s.expiresAt) }}
            </div>
          </div>
          <button
            v-if="!s.current"
            type="button"
            class="btn"
            :disabled="auth.busy"
            @click="pending = { kind: 'revoke', id: s.id }"
          >
            Revoke
          </button>
        </li>
      </ul>

      <p v-if="auth.actionError" role="alert">{{ auth.actionError }}</p>

      <div class="actions">
        <button type="button" class="btn" :disabled="auth.busy" @click="onLogout">Log out</button>
        <button type="button" class="btn" :disabled="auth.busy" @click="onLogoutOthers">
          Log out other devices
        </button>
        <button type="button" class="btn" :disabled="auth.busy" @click="pending = { kind: 'all' }">
          Log out everywhere
        </button>
      </div>
    </section>

    <section aria-labelledby="shared-h">
      <h2 id="shared-h">Shared machine token</h2>
      <div v-if="auth.settingsError" role="alert">
        <p>{{ auth.settingsError }}</p>
        <button type="button" class="btn" @click="auth.fetchSettings()">Retry</button>
      </div>
      <p v-else-if="!auth.settings" role="status">Loading token settings</p>
      <template v-else>
        <p>
          The shared token is {{ auth.settings.sharedTokens ? 'accepted' : 'refused' }} from
          machines.
          <span v-if="auth.settings.machinesOnShared > 0">
            {{ auth.settings.machinesOnShared }} machine(s) seen in the last 7 days still use it:
          </span>
          <span v-else>No machines still use it.</span>
        </p>
        <ul v-if="auth.settings.machineIdsOnShared.length" class="rows">
          <li v-for="id in auth.settings.machineIdsOnShared" :key="id" class="row">
            <NuxtLink :to="`/machines/${id}`">{{ id }}</NuxtLink>
          </li>
        </ul>
        <button type="button" class="btn" :disabled="auth.busy" @click="onToggleShared">
          {{ auth.settings.sharedTokens ? 'Turn off shared token' : 'Turn on shared token' }}
        </button>
      </template>
    </section>

    <ConsoleConfirmStrip
      v-if="pending"
      :message="confirmMessage"
      cancel-label="Cancel"
      confirm-label="Confirm"
      :busy="auth.busy"
      @cancel="pending = null"
      @confirm="confirmPending"
    />
  </div>
</template>

<style scoped>
.security {
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.security__title {
  margin: 0;
  font-size: 18px;
}
.rows {
  list-style: none;
  margin: 0 0 12px;
  padding: 0;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 8px 0;
  border-bottom: 1px solid rgb(var(--v-border-color));
}
.row__current {
  margin-left: 8px;
  color: rgb(var(--v-theme-primary));
}
.row__meta {
  font-size: 12px;
  opacity: 0.7;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.btn {
  min-height: 44px;
  min-width: 44px;
  padding: 0 14px;
  font: inherit;
  font-size: 13px;
  color: rgb(var(--v-theme-on-surface));
  background: transparent;
  border: 1px solid rgb(var(--v-border-color));
  cursor: pointer;
}
.btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
