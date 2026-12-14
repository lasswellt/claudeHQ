import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AgentHandler } from '../ws/agent-handler.js';
import type { AuditLogger } from '../audit-log.js';
import { getProjectRoots } from '../projects-dal.js';

interface ProjectRow {
  id: string;
  name: string;
  remote_url: string | null;
}
interface LocationRow {
  project_id: string;
  machine_id: string;
  path: string;
  kind: string;
  branch: string | null;
  is_git: number;
  trusted: number | null;
  last_used_at: number | null;
  missing_since: number | null;
}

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

function toLocation(r: LocationRow): ProjectLocationView {
  return {
    machineId: r.machine_id,
    path: r.path,
    kind: r.kind,
    ...(r.branch !== null ? { branch: r.branch } : {}),
    isGit: r.is_git === 1,
    ...(r.trusted !== null ? { trusted: r.trusted === 1 } : {}),
    ...(r.last_used_at !== null ? { lastUsedAt: r.last_used_at } : {}),
    missing: r.missing_since !== null,
  };
}

/** Projects list (most recently used first) and refresh trigger. */
export async function projectRoutes(
  app: FastifyInstance,
  db: Database.Database,
  agentHandler: AgentHandler,
  audit: AuditLogger,
): Promise<void> {
  app.get('/api/projects', async () => {
    const projects = db
      .prepare('SELECT id, name, remote_url FROM projects WHERE hidden = 0')
      .all() as ProjectRow[];
    const locRows = db
      .prepare(
        `SELECT project_id, machine_id, path, kind, branch, is_git, trusted, last_used_at, missing_since
         FROM project_locations
         ORDER BY last_used_at IS NULL, last_used_at DESC, path`,
      )
      .all() as LocationRow[];
    const byProject = new Map<string, ProjectLocationView[]>();
    for (const r of locRows) {
      const list = byProject.get(r.project_id) ?? [];
      list.push(toLocation(r));
      byProject.set(r.project_id, list);
    }
    const recency = (p: ProjectView): number =>
      p.locations.reduce((max, l) => Math.max(max, l.lastUsedAt ?? 0), 0);
    const views: ProjectView[] = projects.map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.remote_url !== null ? { remoteUrl: p.remote_url } : {}),
      locations: byProject.get(p.id) ?? [],
    }));
    views.sort((a, b) => recency(b) - recency(a) || a.name.localeCompare(b.name));

    const machineIds = (db.prepare('SELECT id FROM machines ORDER BY id').all() as { id: string }[]).map(
      (m) => m.id,
    );
    const machines = machineIds.map((machineId) => ({
      machineId,
      projectRoots: getProjectRoots(db, machineId),
      capable: agentHandler.hasCapability(machineId, 'projects'),
    }));
    return { projects: views, machines };
  });

  app.post('/api/projects/refresh', async (_req, reply) => {
    const targets = agentHandler
      .getConnectedAgentIds()
      .filter((id) => agentHandler.hasCapability(id, 'projects'));
    for (const machineId of targets) {
      agentHandler.sendToAgent(machineId, { type: 'hub:projects:refresh' });
    }
    audit.append({
      action: 'projects.refresh',
      entityType: 'project',
      entityId: 'all',
      actor: 'dashboard',
      details: { machines: targets },
    });
    return reply.code(204).send();
  });
}
