import type Database from 'better-sqlite3';
import type { HistorySummary } from '@chq/shared';
import { linkSessions } from './project-links.js';

interface ExistingRow {
  id: string;
  machine_id: string;
  status: string;
  last_message_at: number | null;
}

/** Timestamps may arrive as epoch ms; the hub stores epoch seconds. */
function toSeconds(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.floor(value > 1e11 ? value / 1000 : value);
}

/**
 * Indexes past-session summaries from one machine. Resolves rows by `id` OR `claude_session_id`,
 * never changes a running row's status/machine/cwd, and lets the copy with the latest
 * `lastMessageAt` own `machine_id`. History cost is not written to session_costs.
 */
export function ingestHistory(
  db: Database.Database,
  machineId: string,
  summaries: HistorySummary[],
): void {
  const now = Math.floor(Date.now() / 1000);
  const ensureMachine = db.prepare(
    "INSERT OR IGNORE INTO machines (id, display_name, last_seen, status, max_sessions) VALUES (?, NULL, ?, 'online', 1)",
  );
  const find = db.prepare(
    'SELECT id, machine_id, status, last_message_at FROM sessions WHERE id = ? OR claude_session_id = ? ORDER BY (id = ?) DESC LIMIT 1',
  );
  const insert = db.prepare(`
    INSERT INTO sessions (id, machine_id, prompt, cwd, status, claude_session_id, source,
      parent_session_id, started_at, ended_at, last_activity_at, reviewed_at, created_at,
      title, first_prompt, last_prompt, model, entrypoint, cc_version, first_message_at,
      last_message_at, message_count, turn_count, compaction_count, launch_cwd, lineage_via,
      discovered_via, sort_at, branch)
    VALUES (@id, @machineId, @prompt, @cwd, 'completed', @id, 'agent_view',
      @parent, @firstAt, @lastAt, @lastAt, @now, @now,
      @title, @firstPrompt, @lastPrompt, @model, @entrypoint, @ccVersion, @firstAt,
      @lastAt, @messageCount, @turnCount, @compactionCount, @launchCwd, @lineageVia,
      'scan', @sortAt, @branch)
  `);
  // Metadata only; status, machine_id, cwd and reviewed_at stay as they are.
  const updateMeta = db.prepare(`
    UPDATE sessions SET
      title = COALESCE(@title, title),
      first_prompt = COALESCE(@firstPrompt, first_prompt),
      last_prompt = COALESCE(@lastPrompt, last_prompt),
      model = COALESCE(@model, model),
      entrypoint = COALESCE(@entrypoint, entrypoint),
      cc_version = COALESCE(@ccVersion, cc_version),
      first_message_at = COALESCE(@firstAt, first_message_at),
      last_message_at = COALESCE(@lastAt, last_message_at),
      message_count = @messageCount,
      turn_count = @turnCount,
      compaction_count = @compactionCount,
      launch_cwd = COALESCE(launch_cwd, @launchCwd),
      lineage_via = COALESCE(@lineageVia, lineage_via),
      parent_session_id = COALESCE(parent_session_id, @parent),
      branch = COALESCE(branch, @branch),
      sort_at = COALESCE(@sortAt, sort_at)
    WHERE id = @id
  `);
  const takeOwnership = db.prepare(`
    UPDATE sessions SET
      machine_id = @machineId,
      ended_at = COALESCE(ended_at, @lastAt)
    WHERE id = @id
  `);
  const upsertTranscript = db.prepare(`
    INSERT INTO session_transcripts (machine_id, session_id, path, size_bytes, mtime, state)
    VALUES (?, ?, ?, ?, ?, 'present')
    ON CONFLICT(machine_id, session_id) DO UPDATE SET
      path = excluded.path, size_bytes = excluded.size_bytes, mtime = excluded.mtime, state = 'present'
  `);

  const touchedIds: string[] = [];
  const run = db.transaction(() => {
    ensureMachine.run(machineId, now);
    for (const s of summaries) {
      const lastAt = toSeconds(s.lastMessageAt);
      const firstAt = toSeconds(s.firstMessageAt);
      const params = {
        id: s.sessionId,
        machineId,
        prompt: s.firstPrompt ?? s.title ?? '',
        cwd: s.launchCwd,
        parent: s.parentSessionId ?? null,
        firstAt,
        lastAt,
        now,
        title: s.title ?? null,
        firstPrompt: s.firstPrompt ?? null,
        lastPrompt: s.lastPrompt ?? null,
        model: s.model ?? null,
        entrypoint: s.entrypoint ?? null,
        ccVersion: s.ccVersion ?? null,
        messageCount: s.messageCount,
        turnCount: s.turnCount,
        compactionCount: s.compactionCount,
        launchCwd: s.launchCwd,
        lineageVia: s.lineageVia ?? null,
        sortAt: lastAt ?? toSeconds(s.mtime) ?? now,
        branch: s.gitBranch ?? null,
      };
      const existing = find.get(s.sessionId, s.sessionId, s.sessionId) as ExistingRow | undefined;
      if (!existing) {
        insert.run(params);
        touchedIds.push(s.sessionId);
      } else {
        const running = existing.status === 'running';
        const sameMachine = existing.machine_id === machineId;
        const wins =
          sameMachine ||
          (!running &&
            (existing.last_message_at === null ||
              (lastAt !== null && lastAt > existing.last_message_at)));
        if (wins) {
          updateMeta.run({ ...params, id: existing.id });
          if (!running) takeOwnership.run({ id: existing.id, machineId, lastAt });
          touchedIds.push(existing.id);
        }
      }
      upsertTranscript.run(machineId, s.sessionId, s.path, s.sizeBytes, toSeconds(s.mtime) ?? now);
    }
  });
  run();
  linkSessions(db, { sessionIds: touchedIds });
}

/** One transcript the hub wants pulled from an agent. */
export interface HistoryWant {
  sessionId: string;
  path: string;
  fromOffset: number;
  /** The file's head changed since the stored copy: drop it and pull from byte 0. */
  reset: boolean;
}

interface TranscriptState {
  indexed_offset: number;
  head_hash: string | null;
}

/**
 * Which of the just-ingested summaries need content pulled. Call after `ingestHistory` so the
 * session_transcripts row exists. A file wants a pull when its size exceeds the stored offset, or
 * (with a stored head hash) when its head hash changed, which means a reset from 0. `sdk-cli`
 * sessions are skipped, as are summaries from a hub that cannot apply chunks yet (no row).
 */
export function computeHistoryWants(
  db: Database.Database,
  machineId: string,
  summaries: HistorySummary[],
): HistoryWant[] {
  const find = db.prepare(
    'SELECT indexed_offset, head_hash FROM session_transcripts WHERE machine_id = ? AND session_id = ?',
  );
  const wants: HistoryWant[] = [];
  for (const s of summaries) {
    if (s.entrypoint === 'sdk-cli') continue;
    const state = find.get(machineId, s.sessionId) as TranscriptState | undefined;
    if (state === undefined) continue;
    const changed =
      state.head_hash !== null && s.headHash !== undefined && s.headHash !== state.head_hash;
    if (changed) {
      wants.push({ sessionId: s.sessionId, path: s.path, fromOffset: 0, reset: true });
    } else if (s.sizeBytes > state.indexed_offset) {
      wants.push({
        sessionId: s.sessionId,
        path: s.path,
        fromOffset: state.indexed_offset,
        reset: false,
      });
    }
  }
  return wants;
}
