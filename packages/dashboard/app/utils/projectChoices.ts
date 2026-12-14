/** Shapes returned by GET /api/projects. */
export interface ProjectLocationView {
  machineId: string;
  path: string;
  kind: string;
  branch?: string;
  isGit: boolean;
  trusted?: boolean;
  lastUsedAt?: number;
  missing: boolean;
}

export interface ProjectView {
  id: string;
  name: string;
  remoteUrl?: string;
  locations: ProjectLocationView[];
}

export interface MachineProjectInfo {
  machineId: string;
  projectRoots: string[];
  capable: boolean;
}

export interface ProjectOption {
  project: ProjectView;
  lastUsedAt: number;
  online: boolean;
}

export interface MachineOption {
  machineId: string;
  online: boolean;
  locationCount: number;
  preselected: boolean;
}

function presentLocations(project: ProjectView): ProjectLocationView[] {
  return project.locations.filter((l) => !l.missing);
}

function lastUsed(project: ProjectView): number {
  return project.locations.reduce((max, l) => Math.max(max, l.lastUsedAt ?? 0), 0);
}

/** Projects matching `query` (name or remote), most recently used first. */
export function projectOptions(
  projects: ProjectView[],
  onlineMachineIds: ReadonlySet<string> | string[],
  query: string,
): ProjectOption[] {
  const online = new Set(onlineMachineIds);
  const q = query.trim().toLowerCase();
  return projects
    .filter(
      (p) =>
        q === '' || p.name.toLowerCase().includes(q) || (p.remoteUrl ?? '').toLowerCase().includes(q),
    )
    .map((project) => ({
      project,
      lastUsedAt: lastUsed(project),
      online: presentLocations(project).some((l) => online.has(l.machineId)),
    }))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.project.name.localeCompare(b.project.name));
}

/** Machines holding the project; the only online one is preselected. */
export function machineOptions(
  project: ProjectView,
  onlineMachineIds: ReadonlySet<string> | string[],
): MachineOption[] {
  const online = new Set(onlineMachineIds);
  const counts = new Map<string, number>();
  for (const l of presentLocations(project)) {
    counts.set(l.machineId, (counts.get(l.machineId) ?? 0) + 1);
  }
  const options = [...counts.entries()].map(([machineId, locationCount]) => ({
    machineId,
    online: online.has(machineId),
    locationCount,
    preselected: false,
  }));
  const onlineOnes = options.filter((o) => o.online);
  if (onlineOnes.length === 1) onlineOnes[0]!.preselected = true;
  return options.sort(
    (a, b) => Number(b.online) - Number(a.online) || a.machineId.localeCompare(b.machineId),
  );
}

/** Checkouts of the project on a machine, main first; empty unless more than one. */
export function checkoutOptions(project: ProjectView, machineId: string): ProjectLocationView[] {
  const here = presentLocations(project).filter((l) => l.machineId === machineId);
  if (here.length <= 1) return [];
  return [...here].sort(
    (a, b) =>
      Number(b.kind === 'main') - Number(a.kind === 'main') ||
      (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
      a.path.localeCompare(b.path),
  );
}
