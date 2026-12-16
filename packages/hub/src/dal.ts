import type Database from 'better-sqlite3';
import { linkSessions } from './project-links.js';
import type { SessionRecord, MachineRecord, QueueTask, AgentViewSessionInfo } from '@chq/shared';

export interface SessionFilters {
  machineId?: string;
  status?: string;
  tag?: string;
  /** Project id, or 'none' for sessions without a project. */
  projectId?: string;
  limit?: number;
  offset?: number;
  /** Include transcript-indexed (discovered_via='scan') rows that are not live. Default false. */
  includeHistory?: boolean;
}

export interface HistoryFilters {
  q?: string;
  machineId?: string;
  from?: number;
  to?: number;
  status?: string;
  /** Project id, or 'none' for sessions without a project. */
  projectId?: string;
  /** 'cli' (default) hides entrypoint sdk-cli; 'all' shows everything. */
  origin?: 'cli' | 'all';
  cursor?: { sortAt: number; id: string };
  limit: number;
}

export interface HistoryPage {
  sessions: SessionRecord[];
  nextCursor?: { sortAt: number; id: string };
}

/** Effective keyset sort key: live upserts may leave sort_at NULL. */
const SORT_EXPR = 'COALESCE(sort_at, last_message_at, last_activity_at, started_at, created_at)';

/** Escapes LIKE wildcards (and the escape char itself) so user text matches literally. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

export interface SessionEventRecord {
  id: number;
  session_id: string;
  event_type: string;
  payload: string;
  received_at: number;
}

export function createDAL(db: Database.Database) {
  // ── Machines ────────────────────────────────────────────────

  const upsertMachineStmt = db.prepare(`
    INSERT INTO machines (id, display_name, last_seen, status, max_sessions, meta, ssh_host)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = COALESCE(excluded.display_name, machines.display_name),
      last_seen = excluded.last_seen,
      status = excluded.status,
      max_sessions = excluded.max_sessions,
      meta = COALESCE(excluded.meta, machines.meta),
      ssh_host = COALESCE(excluded.ssh_host, machines.ssh_host)
  `);

  const getMachineStmt = db.prepare('SELECT * FROM machines WHERE id = ?');
  const listMachinesStmt = db.prepare('SELECT * FROM machines ORDER BY display_name');
  const updateMachineStatusStmt = db.prepare(
    'UPDATE machines SET status = ?, last_seen = ? WHERE id = ?',
  );
  const updateMachineHeartbeatStmt = db.prepare(
    "UPDATE machines SET last_seen = ?, meta = json_patch(COALESCE(meta, '{}'), ?) WHERE id = ?",
  );

  // ── Sessions ────────────────────────────────────────────────

  const insertSessionStmt = db.prepare(`
    INSERT INTO sessions (id, machine_id, prompt, cwd, flags, status, tags, timeout_seconds, max_cost_usd, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const getSessionStmt = db.prepare('SELECT * FROM sessions WHERE id = ?');
  const updateSessionFactsStmt = db.prepare(`
    UPDATE sessions SET
      branch = COALESCE(?, branch),
      head_sha = COALESCE(?, head_sha),
      diff_files = COALESCE(?, diff_files),
      diff_insertions = COALESCE(?, diff_insertions),
      diff_deletions = COALESCE(?, diff_deletions)
    WHERE id = ?
  `);
  const updateSessionOutcomeStmt = db.prepare(
    'UPDATE sessions SET outcome_summary = ? WHERE id = ?',
  );
  const outcomeIdsByClaudeStmt = db.prepare(
    'SELECT id FROM sessions WHERE id = ? OR claude_session_id = ?',
  );
  const runningHubSessionsStmt = db.prepare(
    "SELECT id, claude_session_id FROM sessions WHERE source = 'hub' AND status = 'running' AND machine_id = ? AND COALESCE(started_at, created_at) <= ?",
  );
  const endHubSessionStmt = db.prepare(
    `UPDATE sessions SET status = ?, exit_code = COALESCE(?, exit_code), ended_at = ?, last_activity_at = ?,
       claude_session_id = COALESCE(?, claude_session_id), outcome_summary = COALESCE(?, outcome_summary)
     WHERE id = ? AND source = 'hub' AND status = 'running'`,
  );
  const touchHubSessionStmt = db.prepare(
    "UPDATE sessions SET last_activity_at = ? WHERE id = ? AND source = 'hub' AND status = 'running'",
  );
  const jobPrUrlStmt = db.prepare(
    'SELECT j.pr_url AS pr_url FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE s.id = ?',
  );
  const withPrUrl = (row: Record<string, unknown>): SessionRecord => {
    const rec = parseSessionRow(row);
    const job = jobPrUrlStmt.get(rec.id) as { pr_url: string | null } | undefined;
    return job?.pr_url ? { ...rec, pr_url: job.pr_url } : rec;
  };
  const markSessionReviewedStmt = db.prepare('UPDATE sessions SET reviewed_at = ? WHERE id = ?');
  const listFinishedUnreviewedStmt = db.prepare(`
    SELECT * FROM sessions
    WHERE status IN ('completed', 'failed', 'cancelled')
      AND kind IS NOT 'terminal'
      AND ended_at >= ? AND reviewed_at IS NULL
    ORDER BY ended_at DESC, created_at DESC
    LIMIT ?
  `);

  const updateSessionStmt = db.prepare(`
    UPDATE sessions SET
      status = COALESCE(?, status),
      pid = COALESCE(?, pid),
      exit_code = COALESCE(?, exit_code),
      claude_session_id = COALESCE(?, claude_session_id),
      started_at = COALESCE(?, started_at),
      ended_at = COALESCE(?, ended_at),
      last_activity_at = COALESCE(?, last_activity_at),
      recording_path = COALESCE(?, recording_path),
      recording_size_bytes = COALESCE(?, recording_size_bytes),
      recording_chunk_count = COALESCE(?, recording_chunk_count)
    WHERE id = ?
  `);

  const updateSessionStatusStmt = db.prepare(
    `UPDATE sessions SET
      status = @status,
      last_activity_at = @now,
      ended_at = CASE WHEN @status IN ('completed', 'failed', 'cancelled') THEN COALESCE(ended_at, @now) ELSE ended_at END
    WHERE id = @id`,
  );

  // ── Agent-view sessions ─────────────────────────────────────

  const ensureMachineStmt = db.prepare(
    "INSERT OR IGNORE INTO machines (id, display_name, last_seen, status, max_sessions) VALUES (?, NULL, ?, 'online', 1)",
  );
  const upsertAgentViewStmt = db.prepare(`
    INSERT INTO sessions (id, machine_id, prompt, cwd, status, claude_session_id, source, kind,
      display_name, agent_status, attachable, tmux_target, started_at, last_activity_at, created_at, sort_at)
    VALUES (@id, @machineId, @prompt, @cwd, 'running', @id, 'agent_view', @kind,
      @displayName, @agentStatus, @attachable, @tmuxTarget, @startedAt, @now, @now, @now)
    ON CONFLICT(id) DO UPDATE SET
      machine_id = excluded.machine_id,
      prompt = excluded.prompt,
      cwd = excluded.cwd,
      status = 'running',
      ended_at = NULL,
      kind = excluded.kind,
      display_name = excluded.display_name,
      agent_status = excluded.agent_status,
      attachable = excluded.attachable,
      tmux_target = excluded.tmux_target,
      attention_state = CASE WHEN sessions.status IS NOT 'running' THEN NULL ELSE sessions.attention_state END,
      last_activity_at = CASE
        WHEN sessions.status IS NOT 'running'
          OR sessions.agent_status IS NOT excluded.agent_status
          OR sessions.display_name IS NOT excluded.display_name
          OR sessions.attachable IS NOT excluded.attachable
          OR sessions.tmux_target IS NOT excluded.tmux_target
          OR sessions.cwd IS NOT excluded.cwd
          OR sessions.kind IS NOT excluded.kind
          OR sessions.machine_id IS NOT excluded.machine_id
        THEN excluded.last_activity_at
        ELSE sessions.last_activity_at
      END
    WHERE sessions.source = 'agent_view'
  `);
  const refreshSortAtStmt = db.prepare(
    "UPDATE sessions SET sort_at = COALESCE(last_message_at, last_activity_at, started_at, created_at) WHERE id = ? AND source = 'agent_view'",
  );
  const listRunningAgentViewStmt = db.prepare(
    "SELECT id FROM sessions WHERE source = 'agent_view' AND machine_id = ? AND status = 'running'",
  );
  const endAgentViewStmt = db.prepare(
    "UPDATE sessions SET status = 'completed', ended_at = ?, last_activity_at = ? WHERE id = ? AND source = 'agent_view'",
  );

  function upsertAgentView(machineId: string, s: AgentViewSessionInfo, now: number): boolean {
    const before = getSessionStmt.get(s.sessionId) as Record<string, unknown> | undefined;
    if (before && before.source !== 'agent_view') return false;
    const params = {
      id: s.sessionId,
      machineId,
      prompt: s.name ?? '',
      cwd: s.cwd,
      kind: s.kind,
      displayName: s.name ?? null,
      agentStatus: s.status,
      attachable: s.attachable === undefined ? null : s.attachable ? 1 : 0,
      tmuxTarget: s.tmux
        ? JSON.stringify({ socket: s.tmux.socket, session: s.tmux.session, pane: s.tmux.pane })
        : null,
      startedAt: Math.floor(s.startedAt / 1000),
      now,
    };
    upsertAgentViewStmt.run(params);
    refreshSortAtStmt.run(s.sessionId);
    if (!before) return true;
    return (
      before.status !== 'running' ||
      before.machine_id !== machineId ||
      before.agent_status !== params.agentStatus ||
      (before.attachable ?? null) !== params.attachable ||
      (before.tmux_target ?? null) !== params.tmuxTarget ||
      (before.display_name ?? null) !== params.displayName ||
      before.cwd !== params.cwd ||
      before.kind !== params.kind
    );
  }

  function markMissingEnded(machineId: string, presentIds: string[], now: number): string[] {
    const present = new Set(presentIds);
    const ended: string[] = [];
    for (const row of listRunningAgentViewStmt.all(machineId) as Array<{ id: string }>) {
      if (present.has(row.id)) continue;
      endAgentViewStmt.run(now, now, row.id);
      ended.push(row.id);
    }
    return ended;
  }

  // ── Queue ───────────────────────────────────────────────────

  const insertQueueTaskStmt = db.prepare(`
    INSERT INTO queue (id, machine_id, prompt, cwd, flags, priority, position, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const removeQueueTaskStmt = db.prepare('DELETE FROM queue WHERE id = ?');
  const listQueueTasksStmt = db.prepare(
    'SELECT * FROM queue WHERE machine_id = ? ORDER BY position',
  );
  const getMaxPositionStmt = db.prepare(
    'SELECT COALESCE(MAX(position), -1) as maxPos FROM queue WHERE machine_id = ?',
  );

  // ── Notifications ───────────────────────────────────────────

  const insertNotificationStmt = db.prepare(`
    INSERT INTO notifications (id, session_id, type, channel, payload, sent_at, delivered)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const listNotificationsStmt = db.prepare(
    'SELECT * FROM notifications ORDER BY sent_at DESC LIMIT ?',
  );

  const getNotificationConfigStmt = db.prepare(
    "SELECT * FROM notification_config WHERE id = 'default'",
  );

  const upsertNotificationConfigStmt = db.prepare(`
    INSERT INTO notification_config (id, webhooks, events, enabled)
    VALUES ('default', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      webhooks = excluded.webhooks,
      events = excluded.events,
      enabled = excluded.enabled
  `);

  // ── Session Events ──────────────────────────────────────────

  const insertHookMachineStmt = db.prepare(
    "INSERT OR IGNORE INTO machines (id, last_seen, status) VALUES (?, unixepoch(), 'offline')",
  );
  const insertHookSessionStmt = db.prepare(`
    INSERT OR IGNORE INTO sessions
    (id, machine_id, prompt, cwd, status, claude_session_id, source, started_at, last_activity_at)
    VALUES (?, ?, '', ?, 'running', ?, 'agent_view', unixepoch(), unixepoch())
  `);
  const getSessionMachineStmt = db.prepare('SELECT machine_id, source FROM sessions WHERE id = ?');
  const moveHookSessionStmt = db.prepare(
    "UPDATE sessions SET machine_id = ?, cwd = CASE WHEN ? = '' THEN cwd ELSE ? END WHERE id = ? AND source = 'agent_view'",
  );
  // A moved session's auto link belonged to the old machine's checkouts; manual links stay.
  const clearAutoLinkStmt = db.prepare(
    "UPDATE sessions SET project_id = NULL, project_source = NULL WHERE id = ? AND project_source = 'auto'",
  );
  const ensureHookSessionTx = db.transaction(
    (sessionId: string, machineId: string, cwd: string): { movedFrom: string } | null => {
      insertHookMachineStmt.run(machineId);
      const before = getSessionMachineStmt.get(sessionId) as
        | { machine_id: string; source: string }
        | undefined;
      if (!before) {
        insertHookSessionStmt.run(sessionId, machineId, cwd, sessionId);
        linkSessions(db, { sessionIds: [sessionId] });
        return null;
      }
      // Sessions moved between machines (e.g. scripts/chq-hop.sh) keep their id; follow them.
      if (
        machineId === 'unknown' ||
        before.source !== 'agent_view' ||
        before.machine_id === machineId
      )
        return null;
      moveHookSessionStmt.run(machineId, cwd, cwd, sessionId);
      clearAutoLinkStmt.run(sessionId);
      linkSessions(db, { sessionIds: [sessionId] });
      return { movedFrom: before.machine_id };
    },
  );

  const insertSessionEventStmt = db.prepare(`
    INSERT INTO session_events (session_id, event_type, payload)
    VALUES (?, ?, ?)
  `);

  const listSessionEventsStmt = db.prepare(
    'SELECT * FROM session_events WHERE session_id = ? ORDER BY received_at',
  );

  // ── DAL object ──────────────────────────────────────────────

  return {
    // Machines
    upsertMachine(machine: {
      id: string;
      displayName?: string;
      lastSeen: number;
      status: string;
      maxSessions: number;
      meta?: string;
      sshHost?: string;
    }): void {
      upsertMachineStmt.run(
        machine.id,
        machine.displayName ?? null,
        machine.lastSeen,
        machine.status,
        machine.maxSessions,
        machine.meta ?? null,
        machine.sshHost ?? null,
      );
    },

    getMachine(id: string): MachineRecord | undefined {
      const row = getMachineStmt.get(id) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return parseMachineRow(row);
    },

    listMachines(): MachineRecord[] {
      const rows = listMachinesStmt.all() as Record<string, unknown>[];
      return rows.map(parseMachineRow);
    },

    updateMachineStatus(id: string, status: string, lastSeen: number): void {
      updateMachineStatusStmt.run(status, lastSeen, id);
    },

    /** Merges `meta` (JSON object) into the stored meta so register-time facts survive heartbeats. */
    updateMachineHeartbeat(id: string, lastSeen: number, meta: string): void {
      updateMachineHeartbeatStmt.run(lastSeen, meta, id);
    },

    // Sessions
    insertSession(session: {
      id: string;
      machineId: string;
      prompt: string;
      cwd: string;
      flags?: string[];
      status?: string;
      tags?: string[];
      /** CAP-070: per-session wall-clock timeout in seconds. */
      timeoutSeconds?: number;
      /** CAP-070: per-session budget cap in USD. */
      maxCostUsd?: number;
    }): void {
      insertSessionStmt.run(
        session.id,
        session.machineId,
        session.prompt,
        session.cwd,
        session.flags ? JSON.stringify(session.flags) : null,
        session.status ?? 'queued',
        session.tags && session.tags.length > 0 ? JSON.stringify(session.tags) : null,
        session.timeoutSeconds ?? null,
        session.maxCostUsd ?? null,
        Math.floor(Date.now() / 1000),
      );
      linkSessions(db, { sessionIds: [session.id] });
    },

    /** Upsert one agent-view session (id = claude sessionId). Returns true if new or changed. */
    upsertAgentViewSession(machineId: string, s: AgentViewSessionInfo): boolean {
      const now = Math.floor(Date.now() / 1000);
      ensureMachineStmt.run(machineId, now);
      const changed = upsertAgentView(machineId, s, now);
      linkSessions(db, { sessionIds: [s.sessionId] });
      return changed;
    },

    /** Mark running agent_view sessions on a machine not in presentIds as completed. Returns ended ids. */
    markMissingAgentViewSessionsEnded(machineId: string, presentIds: string[]): string[] {
      return db.transaction(() =>
        markMissingEnded(machineId, presentIds, Math.floor(Date.now() / 1000)),
      )();
    },

    /** Apply a full agent-view snapshot atomically. */
    applyAgentViewSnapshot(
      machineId: string,
      sessions: AgentViewSessionInfo[],
    ): { upserted: number; ended: number; changedIds: string[] } {
      return db.transaction(() => {
        const now = Math.floor(Date.now() / 1000);
        ensureMachineStmt.run(machineId, now);
        const changedIds: string[] = [];
        for (const s of sessions) {
          if (upsertAgentView(machineId, s, now)) changedIds.push(s.sessionId);
        }
        const ended = markMissingEnded(
          machineId,
          sessions.map((s) => s.sessionId),
          now,
        );
        changedIds.push(...ended);
        linkSessions(db, { sessionIds: changedIds });
        return { upserted: sessions.length, ended: ended.length, changedIds };
      })();
    },

    /**
     * Reconcile hub-started running sessions of a machine against the agent's snapshot, in one transaction.
     * Absent sessions end as failed (lost); present ones that exited take their exit code; present running
     * ones get a last-activity bump. Sessions started within the last 5 s are left alone (start race).
     * agent_view rows are untouched. Returns the sessions that ended.
     */
    reconcileHubSessions(
      machineId: string,
      present: Array<{ sessionId: string; state: 'running' | 'exited'; exitCode?: number }>,
    ): { ended: Array<{ id: string; status: 'completed' | 'failed'; lost: boolean }> } {
      return db.transaction(() => {
        const now = Math.floor(Date.now() / 1000);
        const bySession = new Map(present.map((p) => [p.sessionId, p]));
        const ended: Array<{ id: string; status: 'completed' | 'failed'; lost: boolean }> = [];
        const rows = runningHubSessionsStmt.all(machineId, now - 5) as Array<{
          id: string;
          claude_session_id: string | null;
        }>;
        for (const row of rows) {
          const entry = bySession.get(row.id);
          if (entry?.state === 'running') {
            touchHubSessionStmt.run(now, row.id);
            continue;
          }
          const lost = entry === undefined;
          const status = !lost && (entry.exitCode ?? 0) === 0 ? 'completed' : 'failed';
          endHubSessionStmt.run(
            status,
            entry?.exitCode ?? null,
            now,
            now,
            null,
            lost ? 'Lost: the agent no longer reports this session after reconnect' : null,
            row.id,
          );
          ended.push({ id: row.id, status, lost });
        }
        return { ended };
      })();
    },

    /** Write session facts; only provided fields overwrite stored values. */
    updateSessionFacts(
      id: string,
      facts: {
        branch?: string;
        headSha?: string;
        diff?: { filesChanged: number; insertions: number; deletions: number };
      },
    ): void {
      updateSessionFactsStmt.run(
        facts.branch ?? null,
        facts.headSha ?? null,
        facts.diff?.filesChanged ?? null,
        facts.diff?.insertions ?? null,
        facts.diff?.deletions ?? null,
        id,
      );
    },

    updateSessionOutcome(id: string, summary: string): void {
      updateSessionOutcomeStmt.run(summary, id);
    },

    /** Write the outcome to the session with this id and to any session whose claude_session_id matches; returns the ids written. */
    updateSessionOutcomeByClaudeId(claudeSessionId: string, summary: string): string[] {
      const ids = (
        outcomeIdsByClaudeStmt.all(claudeSessionId, claudeSessionId) as { id: string }[]
      ).map((r) => r.id);
      for (const id of ids) updateSessionOutcomeStmt.run(summary, id);
      return ids;
    },

    /** Stamp reviewed_at; false when no such session. */
    markSessionReviewed(id: string, ts: number): boolean {
      return markSessionReviewedStmt.run(ts, id).changes > 0;
    },

    /** Finished (completed/failed/cancelled), unreviewed sessions ended at or after sinceTs, newest first. */
    listFinishedUnreviewed(sinceTs: number, limit = 100): SessionRecord[] {
      return (listFinishedUnreviewedStmt.all(sinceTs, limit) as Record<string, unknown>[]).map(
        withPrUrl,
      );
    },

    getSession(id: string): SessionRecord | undefined {
      const row = getSessionStmt.get(id) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return withPrUrl(row);
    },

    listSessions(filters?: SessionFilters): SessionRecord[] {
      let sql = 'SELECT * FROM sessions WHERE 1=1';
      const params: unknown[] = [];

      if (filters?.machineId) {
        sql += ' AND machine_id = ?';
        params.push(filters.machineId);
      }
      if (filters?.status) {
        sql += ' AND status = ?';
        params.push(filters.status);
      }
      if (filters?.projectId === 'none') {
        sql += ' AND project_id IS NULL';
      } else if (filters?.projectId) {
        sql += ' AND project_id = ?';
        params.push(filters.projectId);
      }
      // CAP-010: filter by tag. SQLite json_each would be cleaner but
      // better-sqlite3 does not load the json extension by default; the
      // tag count is small so a substring-style LIKE against the
      // JSON-encoded array is fast enough and unambiguous because we
      // always match `"<tag>"`.
      if (filters?.tag) {
        sql += ' AND tags LIKE ?';
        params.push(`%"${filters.tag.replace(/["\\]/g, '\\$&')}"%`);
      }
      // Indexed history stays out of the default list; live rows (running) always show.
      if (!filters?.includeHistory) {
        sql += " AND (discovered_via IS NOT 'scan' OR status = 'running')";
      }
      sql += ' ORDER BY created_at DESC';
      if (filters?.limit) {
        sql += ' LIMIT ?';
        params.push(filters.limit);
      }
      if (filters?.offset) {
        sql += ' OFFSET ?';
        params.push(filters.offset);
      }

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return rows.map(withPrUrl);
    },

    listHistory(f: HistoryFilters): HistoryPage {
      let sql = `SELECT *, ${SORT_EXPR} AS eff_sort FROM sessions WHERE 1=1`;
      const params: unknown[] = [];
      if (f.q) {
        const like = `%${escapeLike(f.q)}%`;
        sql +=
          " AND (title LIKE ? ESCAPE '\\' OR first_prompt LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\')";
        params.push(like, like, like);
      }
      if (f.machineId) {
        sql += ' AND machine_id = ?';
        params.push(f.machineId);
      }
      if (f.status) {
        sql += ' AND status = ?';
        params.push(f.status);
      }
      if (f.projectId === 'none') {
        sql += ' AND project_id IS NULL';
      } else if (f.projectId) {
        sql += ' AND project_id = ?';
        params.push(f.projectId);
      }
      if (f.from !== undefined) {
        sql += ` AND ${SORT_EXPR} >= ?`;
        params.push(f.from);
      }
      if (f.to !== undefined) {
        sql += ` AND ${SORT_EXPR} <= ?`;
        params.push(f.to);
      }
      if (f.origin !== 'all') {
        sql += " AND (entrypoint IS NULL OR entrypoint != 'sdk-cli')";
      }
      if (f.cursor) {
        sql += ` AND (${SORT_EXPR} < ? OR (${SORT_EXPR} = ? AND id < ?))`;
        params.push(f.cursor.sortAt, f.cursor.sortAt, f.cursor.id);
      }
      sql += ` ORDER BY ${SORT_EXPR} DESC, id DESC LIMIT ?`;
      params.push(f.limit + 1);
      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      const hasMore = rows.length > f.limit;
      const page = hasMore ? rows.slice(0, f.limit) : rows;
      const last = page[page.length - 1];
      return {
        sessions: page.map(withPrUrl),
        ...(hasMore && last
          ? { nextCursor: { sortAt: last.eff_sort as number, id: last.id as string } }
          : {}),
      };
    },

    updateSession(
      id: string,
      updates: {
        status?: string;
        pid?: number;
        exitCode?: number;
        claudeSessionId?: string;
        startedAt?: number;
        endedAt?: number;
        lastActivityAt?: number;
        recordingPath?: string;
        recordingSizeBytes?: number;
        recordingChunkCount?: number;
      },
    ): void {
      updateSessionStmt.run(
        updates.status ?? null,
        updates.pid ?? null,
        updates.exitCode ?? null,
        updates.claudeSessionId ?? null,
        updates.startedAt ?? null,
        updates.endedAt ?? null,
        updates.lastActivityAt ?? null,
        updates.recordingPath ?? null,
        updates.recordingSizeBytes ?? null,
        updates.recordingChunkCount ?? null,
        id,
      );
    },

    updateSessionStatus(id: string, status: string): void {
      updateSessionStatusStmt.run({ status, now: Math.floor(Date.now() / 1000), id });
    },

    // Queue
    insertQueueTask(task: {
      id: string;
      machineId: string;
      prompt: string;
      cwd: string;
      flags?: string[];
      priority?: number;
    }): void {
      db.transaction(() => {
        const maxPos = getMaxPositionStmt.get(task.machineId) as { maxPos: number };
        insertQueueTaskStmt.run(
          task.id,
          task.machineId,
          task.prompt,
          task.cwd,
          task.flags ? JSON.stringify(task.flags) : null,
          task.priority ?? 100,
          maxPos.maxPos + 1,
          Math.floor(Date.now() / 1000),
        );
      })();
    },

    removeQueueTask(id: string): void {
      removeQueueTaskStmt.run(id);
    },

    listQueueTasks(machineId: string): QueueTask[] {
      const rows = listQueueTasksStmt.all(machineId) as Record<string, unknown>[];
      return rows.map(parseQueueRow);
    },

    reorderQueue(machineId: string, order: string[]): void {
      const reorder = db.transaction(() => {
        const stmt = db.prepare('UPDATE queue SET position = ? WHERE id = ? AND machine_id = ?');
        for (let i = 0; i < order.length; i++) {
          stmt.run(i, order[i], machineId);
        }
      });
      reorder();
    },

    // Notifications
    insertNotification(notification: {
      id: string;
      sessionId?: string;
      type: string;
      channel: string;
      payload: string;
    }): void {
      insertNotificationStmt.run(
        notification.id,
        notification.sessionId ?? null,
        notification.type,
        notification.channel,
        notification.payload,
        Math.floor(Date.now() / 1000),
        0,
      );
    },

    listNotifications(limit: number = 50): Record<string, unknown>[] {
      return listNotificationsStmt.all(limit) as Record<string, unknown>[];
    },

    getNotificationConfig(): Record<string, unknown> | undefined {
      return getNotificationConfigStmt.get() as Record<string, unknown> | undefined;
    },

    updateNotificationConfig(webhooks: string, events: string, enabled: boolean): void {
      upsertNotificationConfigStmt.run(webhooks, events, enabled ? 1 : 0);
    },

    // Session Events
    /**
     * Register a session first seen through a hook (started outside the hub, e.g. `ssh host claude --bg`,
     * before the agent's next agent-view sync). When an agent-view session already exists on another
     * machine and the hook names a known one, the session is re-filed there and the old machine returned.
     */
    ensureHookSession(
      sessionId: string,
      machineId: string,
      cwd: string,
    ): { movedFrom: string } | null {
      return ensureHookSessionTx(sessionId, machineId, cwd);
    },

    insertSessionEvent(sessionId: string, eventType: string, payload: string): void {
      insertSessionEventStmt.run(sessionId, eventType, payload);
    },

    listSessionEvents(sessionId: string): SessionEventRecord[] {
      return listSessionEventsStmt.all(sessionId) as SessionEventRecord[];
    },
  };
}

export type DAL = ReturnType<typeof createDAL>;

// ── Row parsers ─────────────────────────────────────────────────

function parseMachineRow(row: Record<string, unknown>): MachineRecord {
  return {
    id: row.id as string,
    display_name: (row.display_name as string) ?? undefined,
    last_seen: row.last_seen as number,
    status: row.status as 'online' | 'offline',
    max_sessions: row.max_sessions as number,
    ssh_host: (row.ssh_host as string | null) ?? null,
    meta: row.meta
      ? (JSON.parse(row.meta as string) as MachineRecord['meta'])
      : undefined,
  };
}

function parseTmuxTarget(raw: unknown): SessionRecord['tmux_target'] {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      v &&
      (v.socket === 'chq' || v.socket === 'default') &&
      typeof v.session === 'string' &&
      typeof v.pane === 'string' &&
      /^%\d+$/.test(v.pane)
    ) {
      return { socket: v.socket, session: v.session, pane: v.pane };
    }
    return null;
  } catch {
    return null;
  }
}

function parseSessionRow(row: Record<string, unknown>): SessionRecord {
  return {
    id: row.id as string,
    machine_id: row.machine_id as string,
    prompt: row.prompt as string,
    cwd: row.cwd as string,
    flags: row.flags ? (JSON.parse(row.flags as string) as string[]) : undefined,
    status: row.status as 'queued' | 'running' | 'completed' | 'failed',
    pid: (row.pid as number) ?? undefined,
    exit_code: (row.exit_code as number) ?? undefined,
    claude_session_id: (row.claude_session_id as string) ?? undefined,
    parent_session_id: (row.parent_session_id as string) ?? undefined,
    started_at: (row.started_at as number) ?? undefined,
    ended_at: (row.ended_at as number) ?? undefined,
    last_activity_at: (row.last_activity_at as number) ?? undefined,
    recording_path: (row.recording_path as string) ?? undefined,
    recording_size_bytes: (row.recording_size_bytes as number) ?? undefined,
    recording_chunk_count: (row.recording_chunk_count as number) ?? undefined,
    tags: row.tags ? (JSON.parse(row.tags as string) as string[]) : undefined,
    source: (row.source as 'hub' | 'agent_view' | null) ?? undefined,
    kind: (row.kind as string) ?? undefined,
    display_name: (row.display_name as string) ?? undefined,
    agent_status: (row.agent_status as string) ?? undefined,
    attachable: row.attachable == null ? undefined : row.attachable === 1,
    tmux_target: parseTmuxTarget(row.tmux_target),
    ...(typeof row.attention_state === 'string' ? { attention_state: row.attention_state } : {}),
    ...(typeof row.branch === 'string' ? { branch: row.branch } : {}),
    ...(typeof row.head_sha === 'string' ? { head_sha: row.head_sha } : {}),
    ...(typeof row.diff_files === 'number' ? { diff_files: row.diff_files } : {}),
    ...(typeof row.diff_insertions === 'number' ? { diff_insertions: row.diff_insertions } : {}),
    ...(typeof row.diff_deletions === 'number' ? { diff_deletions: row.diff_deletions } : {}),
    ...(typeof row.outcome_summary === 'string' ? { outcome_summary: row.outcome_summary } : {}),
    ...(typeof row.reviewed_at === 'number' ? { reviewed_at: row.reviewed_at } : {}),
    ...(typeof row.title === 'string' ? { title: row.title } : {}),
    ...(typeof row.first_prompt === 'string' ? { first_prompt: row.first_prompt } : {}),
    ...(typeof row.last_prompt === 'string' ? { last_prompt: row.last_prompt } : {}),
    ...(typeof row.model === 'string' ? { model: row.model } : {}),
    ...(typeof row.entrypoint === 'string' ? { entrypoint: row.entrypoint } : {}),
    ...(typeof row.cc_version === 'string' ? { cc_version: row.cc_version } : {}),
    ...(typeof row.launch_cwd === 'string' ? { launch_cwd: row.launch_cwd } : {}),
    ...(typeof row.lineage_via === 'string' ? { lineage_via: row.lineage_via } : {}),
    ...(typeof row.discovered_via === 'string' ? { discovered_via: row.discovered_via } : {}),
    ...(typeof row.first_message_at === 'number' ? { first_message_at: row.first_message_at } : {}),
    ...(typeof row.last_message_at === 'number' ? { last_message_at: row.last_message_at } : {}),
    ...(typeof row.message_count === 'number' ? { message_count: row.message_count } : {}),
    ...(typeof row.turn_count === 'number' ? { turn_count: row.turn_count } : {}),
    ...(typeof row.compaction_count === 'number' ? { compaction_count: row.compaction_count } : {}),
    ...(typeof row.sort_at === 'number' ? { sort_at: row.sort_at } : {}),
    ...(typeof row.project_id === 'string' ? { project_id: row.project_id } : {}),
    created_at: row.created_at as number,
  };
}

function parseQueueRow(row: Record<string, unknown>): QueueTask {
  return {
    id: row.id as string,
    machine_id: row.machine_id as string,
    prompt: row.prompt as string,
    cwd: row.cwd as string,
    flags: row.flags ? (JSON.parse(row.flags as string) as string[]) : undefined,
    priority: row.priority as number,
    position: row.position as number,
    created_at: row.created_at as number,
  };
}
