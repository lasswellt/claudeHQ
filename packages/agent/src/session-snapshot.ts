import type { AgentSessionsSnapshotMessage } from '@chq/shared';
import type { PoolSessionInfo } from './pty-pool.js';

export const MAX_SNAPSHOT_SESSIONS = 500;

/** A session that exited while the hub connection was down. */
export interface EndedSession {
  exitCode: number;
  claudeSessionId: string | null;
}

/**
 * Builds the post-(re)connect snapshot of hub-started sessions: every pool entry,
 * plus ids that ended while disconnected (so the hub can close them). Pool entries win
 * over pending ids. Capped at the protocol maximum, running sessions first.
 */
export function buildSessionsSnapshot(
  machineId: string,
  at: number,
  pool: readonly PoolSessionInfo[],
  pendingEnded: ReadonlyMap<string, EndedSession>,
): AgentSessionsSnapshotMessage {
  const sessions: AgentSessionsSnapshotMessage['sessions'] = [];
  const seen = new Set<string>();

  for (const s of pool) {
    seen.add(s.id);
    const exited = s.state === 'completed' || s.state === 'failed';
    sessions.push({
      sessionId: s.id,
      state: exited ? 'exited' : 'running',
      ...(s.pid !== undefined ? { pid: s.pid } : {}),
      ...(s.claudeSessionId ? { claudeSessionId: s.claudeSessionId } : {}),
      ...(exited && s.exitCode !== null ? { exitCode: s.exitCode } : {}),
    });
  }
  for (const [sessionId, ended] of pendingEnded) {
    if (seen.has(sessionId)) continue;
    sessions.push({
      sessionId,
      state: 'exited',
      exitCode: ended.exitCode,
      ...(ended.claudeSessionId ? { claudeSessionId: ended.claudeSessionId } : {}),
    });
  }

  sessions.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running'));
  return {
    type: 'agent:sessions:snapshot',
    machineId,
    at,
    sessions: sessions.slice(0, MAX_SNAPSHOT_SESSIONS),
  };
}
