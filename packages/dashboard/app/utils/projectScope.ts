/**
 * Project filter used by the sessions, history and inbox views:
 * '' = all projects, 'none' = sessions without a project, otherwise a project uuid.
 */
export type ProjectScope = string;

export const SCOPE_ALL = '';
export const SCOPE_NONE = 'none';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when an item linked to `projectId` (undefined = no project) belongs to `scope`. */
export function matchesScope(projectId: string | undefined | null, scope: ProjectScope): boolean {
  if (scope === SCOPE_ALL) return true;
  if (scope === SCOPE_NONE) return !projectId;
  return projectId === scope;
}

/** Read a route query value (string, repeated array or missing); anything unusable is "all". */
export function parseScope(value: unknown): ProjectScope {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return SCOPE_ALL;
  const v = raw.trim();
  if (v === SCOPE_NONE) return SCOPE_NONE;
  return UUID_RE.test(v) ? v.toLowerCase() : SCOPE_ALL;
}
