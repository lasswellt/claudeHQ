<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useMachinesStore } from '../../stores/machines';
import { useSessionsStore } from '../../stores/sessions';
import NewBgSessionDialog from '../../components/session/NewBgSessionDialog.vue';
import { isAgentOutdated, agentVersionLabel } from '../../utils/agentVersion';
import EnrollDialog from '../../components/machine/EnrollDialog.vue';
import ConfirmStrip from '../../components/console/ConfirmStrip.vue';
import type { MachineCredential } from '../../stores/machines';
import MachineHealth from '../../components/machine/MachineHealth.vue';

definePageMeta({ layout: 'default' });

const route = useRoute();
const router = useRouter();
const machinesStore = useMachinesStore();
const sessionsStore = useSessionsStore();
const machineId = computed(() => route.params.id as string);
const machine = computed(() => machinesStore.machineById.get(machineId.value));
const showNewSession = ref(false);
const outdated = computed(() => isAgentOutdated(machine.value?.meta));

const machineSessions = computed(() =>
  sessionsStore.sessions.filter((s) => s.machine_id === machineId.value),
);

const activeSessions = computed(() =>
  machineSessions.value.filter((s) => s.status === 'running' || s.status === 'queued'),
);

const completedSessions = computed(() =>
  machineSessions.value.filter((s) => s.status === 'completed' || s.status === 'failed'),
);

const showEnroll = ref(false);
const credentials = ref<MachineCredential[]>([]);
const credsLoading = ref(false);
const credsError = ref<string | null>(null);
const confirmRevoke = ref(false);
const revoking = ref(false);
const activeCredentials = computed(() => credentials.value.filter((c) => c.revokedAt === null));

async function loadCredentials(): Promise<void> {
  credsLoading.value = true;
  credsError.value = null;
  try {
    credentials.value = await machinesStore.fetchCredentials(machineId.value);
  } catch (e) {
    credsError.value = e instanceof Error ? e.message : 'Failed to load credentials';
  } finally {
    credsLoading.value = false;
  }
}

async function revoke(): Promise<void> {
  revoking.value = true;
  credsError.value = null;
  try {
    await machinesStore.revokeCredentials(machineId.value);
    confirmRevoke.value = false;
    await loadCredentials();
  } catch (e) {
    credsError.value = e instanceof Error ? e.message : 'Failed to revoke credentials';
  } finally {
    revoking.value = false;
  }
}

function fmtDate(epoch: number | null): string {
  return epoch === null ? 'never' : new Date(epoch * 1000).toLocaleString();
}

onMounted(() => {
  machinesStore.fetchMachines();
  sessionsStore.fetchSessions();
  void loadCredentials();
});

const statusColor: Record<string, string> = {
  running: 'success',
  completed: 'default',
  failed: 'error',
  queued: 'info',
};
</script>

<template>
  <div>
    <div class="d-flex align-center ga-3 mb-4">
      <v-btn icon="mdi-arrow-left" variant="text" @click="router.back()" />
      <h1 class="text-h5 font-weight-bold">{{ machine?.display_name || machineId }}</h1>
      <v-chip v-if="machine" :color="machine.status === 'online' ? 'success' : 'error'" size="small">
        {{ machine.status }}
      </v-chip>
      <v-spacer />
      <v-btn variant="outlined" @click="showEnroll = true">Enrol</v-btn>
      <v-btn color="primary" prepend-icon="mdi-plus" @click="showNewSession = true">
        New Session
      </v-btn>
    </div>

    <v-alert v-if="!machine && !machinesStore.loading" type="warning" variant="tonal">
      Machine not found.
    </v-alert>

    <template v-else-if="machine">
      <!-- Machine info -->
      <v-card class="mb-6">
        <v-card-text>
          <v-row dense>
            <v-col cols="6" sm="3">
              <div class="text-caption text-medium-emphasis">Status</div>
              <v-chip :color="machine.status === 'online' ? 'success' : 'error'" size="small">
                {{ machine.status }}
              </v-chip>
            </v-col>
            <v-col cols="6" sm="3">
              <div class="text-caption text-medium-emphasis">Max Sessions</div>
              <div>{{ machine.max_sessions }}</div>
            </v-col>
            <v-col cols="6" sm="3">
              <div class="text-caption text-medium-emphasis">OS</div>
              <div>{{ machine.meta?.os ?? 'Unknown' }}</div>
            </v-col>
            <v-col cols="6" sm="3">
              <div class="text-caption text-medium-emphasis">Agent</div>
              <div>
                {{ agentVersionLabel(machine.meta) }}
                <span v-if="outdated" class="text-warning">agent out of date</span>
              </div>
            </v-col>
            <v-col cols="6" sm="3">
              <div class="text-caption text-medium-emphasis">Last Seen</div>
              <div>{{ new Date(machine.last_seen * 1000).toLocaleTimeString() }}</div>
            </v-col>
          </v-row>
        </v-card-text>
      </v-card>

      <!-- Health charts -->
      <MachineHealth :machine-id="machineId" class="mb-6" />

      <!-- Credentials -->
      <h2 class="text-h6 mb-3">Credentials</h2>
      <v-alert v-if="credsError" type="error" variant="tonal" class="mb-3">
        {{ credsError }}
        <v-btn size="small" variant="text" @click="loadCredentials">Retry</v-btn>
      </v-alert>
      <div v-else-if="credsLoading && credentials.length === 0" class="mb-6">Loading credentials...</div>
      <v-alert v-else-if="credentials.length === 0" type="info" variant="tonal" class="mb-6">
        No credentials. This machine uses the shared token; enrol it to issue its own.
      </v-alert>
      <v-list v-if="credentials.length > 0" class="mb-3">
        <v-list-item v-for="c in credentials" :key="c.id">
          <v-list-item-title>{{ c.kind }} {{ c.prefix }}...</v-list-item-title>
          <v-list-item-subtitle>
            created {{ fmtDate(c.createdAt) }}, last used {{ fmtDate(c.lastUsedAt) }}
            <span v-if="c.revokedAt !== null">, revoked {{ fmtDate(c.revokedAt) }}</span>
          </v-list-item-subtitle>
        </v-list-item>
      </v-list>
      <div v-if="activeCredentials.length > 0" class="mb-6">
        <ConfirmStrip
          v-if="confirmRevoke"
          :message="`Revoke all credentials for ${machineId}? The agent will be disconnected until it is enrolled again.`"
          cancel-label="Keep"
          confirm-label="Revoke"
          :busy="revoking"
          @cancel="confirmRevoke = false"
          @confirm="revoke"
        />
        <v-btn v-else color="error" variant="outlined" @click="confirmRevoke = true">
          Revoke credentials
        </v-btn>
      </div>

      <!-- Active sessions -->
      <h2 class="text-h6 mb-3">Active Sessions ({{ activeSessions.length }})</h2>
      <v-alert v-if="activeSessions.length === 0" type="info" variant="tonal" class="mb-6">
        No active sessions.
      </v-alert>
      <v-list v-else class="mb-6">
        <v-list-item
          v-for="session in activeSessions"
          :key="session.id"
          :to="`/sessions/${session.id}`"
        >
          <template #prepend>
            <v-chip :color="statusColor[session.status]" size="x-small" class="mr-2">
              {{ session.status }}
            </v-chip>
          </template>
          <v-list-item-title>{{ session.prompt }}</v-list-item-title>
        </v-list-item>
      </v-list>

      <!-- Completed sessions -->
      <h2 class="text-h6 mb-3">Recent Completed ({{ completedSessions.length }})</h2>
      <v-list v-if="completedSessions.length > 0">
        <v-list-item
          v-for="session in completedSessions.slice(0, 10)"
          :key="session.id"
          :to="`/sessions/${session.id}`"
        >
          <template #prepend>
            <v-chip :color="statusColor[session.status]" size="x-small" class="mr-2">
              {{ session.status }}
            </v-chip>
          </template>
          <v-list-item-title>{{ session.prompt }}</v-list-item-title>
        </v-list-item>
      </v-list>
    </template>

    <EnrollDialog v-model="showEnroll" :machine-id="machineId" @enrolled="loadCredentials" />

    <NewBgSessionDialog
      v-model="showNewSession"
      :machine-id="machineId"
      @started="(p: { sessionId?: string }) => p.sessionId && router.push(`/sessions/${p.sessionId}`)"
    />
  </div>
</template>
