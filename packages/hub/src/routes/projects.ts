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

export interface ProjectStats {
  liveCount: number;
  waitingCount: number;
  sessionCount: number;
  lastActivityAt?: number;
}

export interface ProjectView {
  id: string;
  name: string;
  remoteUrl?: string;
  locations: ProjectLocationView[];
  stats: ProjectStats;
  /** Detail route only: most recent session the resume route accepts. */
  lastSessionId?: string;
}

interface StatsRow {
  project_id: string;
  live: number;
  waiting: number;
  total: number;
  last_at: number | null;
}

const EMPTY_STATS: ProjectStats = { liveCount: 0, waitingCount: 0, sessionCount: 0 };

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
  const projectsStmt = db.prepare('SELECT id, name, remote_url FROM projects WHERE hidden = 0');
  const projectStmt = db.prepare(
    'SELECT id, name, remote_url FROM projects WHERE id = ? AND hidden = 0',
  );
  const locationsStmt = db.prepare(
    `SELECT project_id, machine_id, path, kind, branch, is_git, trusted, last_used_at, missing_since
     FROM project_locations
     ORDER BY last_used_at IS NULL, last_used_at DESC, path`,
  );
  // One grouped pass over linked sessions; open attention items are pre-aggregated per session and
  // terminal (tmux pane) sessions never count as waiting.
  const statsStmt = db.prepare(
    `SELECT s.project_id AS project_id,
            SUM(CASE WHEN s.status = 'running' THEN 1 ELSE 0 END) AS live,
            SUM(CASE WHEN s.kind IS NOT 'terminal' THEN COALESCE(w.n, 0) ELSE 0 END) AS waiting,
            COUNT(*) AS total,
            MAX(COALESCE(s.sort_at, s.last_activity_at, s.started_at, s.created_at)) AS last_at
     FROM sessions s
     LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM attention_items WHERE resolved_at IS NULL GROUP BY session_id) w
       ON w.session_id = s.id
     WHERE s.project_id IS NOT NULL
     GROUP BY s.project_id`,
  );
  // Same eligibility as the resume route: finished, not a terminal, not an SDK-driven run.
  // message_count is set only by the history scanner, so it proves a transcript exists;
  // without it a zero-turn ghost row can be picked and the agent refuses with no_transcript.
  const lastResumableStmt = db.prepare(
    `SELECT id FROM sessions
     WHERE project_id = ? AND status IN ('completed', 'failed', 'cancelled')
       AND claude_session_id IS NOT NULL AND kind IS NOT 'terminal'
       AND message_count > 0
       AND (entrypoint IS NULL OR entrypoint != 'sdk-cli')
     ORDER BY COALESCE(sort_at, last_activity_at, started_at, created_at) DESC, id DESC
     LIMIT 1`,
  );

  const buildViews = (projects: ProjectRow[]): ProjectView[] => {
    const locRows = locationsStmt.all() as LocationRow[];
    const statsByProject = new Map<string, ProjectStats>();
    for (const r of statsStmt.all() as StatsRow[]) {
      statsByProject.set(r.project_id, {
        liveCount: r.live,
        waitingCount: r.waiting,
        sessionCount: r.total,
        ...(r.last_at !== null ? { lastActivityAt: r.last_at } : {}),
      });
    }
    const byProject = new Map<string, ProjectLocationView[]>();
    for (const r of locRows) {
      const list = byProject.get(r.project_id) ?? [];
      list.push(toLocation(r));
      byProject.set(r.project_id, list);
    }
    return projects.map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.remote_url !== null ? { remoteUrl: p.remote_url } : {}),
      locations: byProject.get(p.id) ?? [],
      stats: statsByProject.get(p.id) ?? { ...EMPTY_STATS },
    }));
  };

  const machineViews = (): { machineId: string; projectRoots: string[]; capable: boolean }[] => {
    const machineIds = (
      db.prepare('SELECT id FROM machines ORDER BY id').all() as { id: string }[]
    ).map((m) => m.id);
    return machineIds.map((machineId) => ({
      machineId,
      projectRoots: getProjectRoots(db, machineId),
      capable: agentHandler.hasCapability(machineId, 'projects'),
    }));
  };

  app.get('/api/projects', async () => {
    const views = buildViews(projectsStmt.all() as ProjectRow[]);
    const recency = (p: ProjectView): number =>
      p.locations.reduce((max, l) => Math.max(max, l.lastUsedAt ?? 0), 0);
    views.sort((a, b) => recency(b) - recency(a) || a.name.localeCompare(b.name));
    return { projects: views, machines: machineViews() };
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const row = projectStmt.get(req.params.id) as ProjectRow | undefined;
    if (!row) return reply.code(404).send({ error: 'Project not found' });
    const project = buildViews([row])[0];
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const last = lastResumableStmt.get(row.id) as { id: string } | undefined;
    if (last) project.lastSessionId = last.id;
    return { project, machines: machineViews() };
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
