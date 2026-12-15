import { ref, onScopeDispose } from 'vue';
import { defineStore } from 'pinia';
import type { ProjectView, MachineProjectInfo } from '../utils/projectChoices';

const REFRESH_FALLBACK_MS = 3000;

/** Mirrors the hub's per-project counters (GET /api/projects). */
export interface ProjectStats {
  liveCount: number;
  waitingCount: number;
  sessionCount: number;
  lastActivityAt?: number;
}

/** ProjectView as the hub returns it today: with stats, and on the detail route the last resumable session. */
export interface ProjectWithStats extends ProjectView {
  stats: ProjectStats;
  lastSessionId?: string;
}

export const useProjectsStore = defineStore('projects', () => {
  const projects = ref<ProjectWithStats[]>([]);
  const detail = ref<ProjectWithStats | null>(null);
  const detailLoading = ref(false);
  const detailError = ref<string | null>(null);
  const detailNotFound = ref(false);
  const machines = ref<MachineProjectInfo[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function fetchProjects(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const res = await fetch('/api/projects');
      if (!res.ok) throw new Error(`Failed to load projects (${res.status})`);
      const body = (await res.json()) as {
        projects: ProjectWithStats[];
        machines: MachineProjectInfo[];
      };
      projects.value = body.projects;
      machines.value = body.machines;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to load projects';
    } finally {
      loading.value = false;
    }
  }

  /** Load one project (with its last resumable session); a 404 sets `detailNotFound` instead of an error. */
  async function fetchProject(id: string): Promise<void> {
    detailLoading.value = true;
    detailError.value = null;
    detailNotFound.value = false;
    detail.value = null;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      if (res.status === 404) {
        detailNotFound.value = true;
        return;
      }
      if (!res.ok) throw new Error(`Failed to load project (${res.status})`);
      const body = (await res.json()) as {
        project: ProjectWithStats;
        machines: MachineProjectInfo[];
      };
      detail.value = body.project;
      machines.value = body.machines;
    } catch (e) {
      detailError.value = e instanceof Error ? e.message : 'Failed to load project';
    } finally {
      detailLoading.value = false;
    }
  }

  /** Display name for a project id from the loaded list or detail; undefined when unknown. */
  function projectName(id: string | undefined | null): string | undefined {
    if (!id) return undefined;
    return (
      projects.value.find((p) => p.id === id)?.name ??
      (detail.value?.id === id ? detail.value.name : undefined)
    );
  }

  /** Ask agents to rescan; refetch on projects:updated (see handleUpdated) or after 3s. */
  async function refresh(): Promise<void> {
    error.value = null;
    try {
      const res = await fetch('/api/projects/refresh', { method: 'POST' });
      if (!res.ok) throw new Error(`Failed to refresh projects (${res.status})`);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to refresh projects';
      return;
    }
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void fetchProjects();
    }, REFRESH_FALLBACK_MS);
  }

  /** Call when a projects:updated message arrives. */
  function handleUpdated(): void {
    clearTimer();
    void fetchProjects();
  }

  onScopeDispose(clearTimer);

  return {
    projects,
    machines,
    loading,
    error,
    detail,
    detailLoading,
    detailError,
    detailNotFound,
    fetchProjects,
    fetchProject,
    projectName,
    refresh,
    handleUpdated,
  };
});
