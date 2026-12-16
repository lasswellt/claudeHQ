import { describe, it, expect } from 'vitest';
import { agentSessionsSnapshotSchema } from '@chq/shared';
import { buildSessionsSnapshot, type EndedSession } from '../session-snapshot.js';
import type { PoolSessionInfo } from '../pty-pool.js';

function poolInfo(over: Partial<PoolSessionInfo> = {}): PoolSessionInfo {
  return { id: 's1', state: 'running', pid: 100, exitCode: null, claudeSessionId: null, ...over };
}

describe('buildSessionsSnapshot', () => {
  it('reports running pool sessions with pid and claude id', () => {
    const snap = buildSessionsSnapshot('m1', 5, [poolInfo({ claudeSessionId: 'c1' })], new Map());
    expect(snap).toEqual({
      type: 'agent:sessions:snapshot',
      machineId: 'm1',
      at: 5,
      sessions: [{ sessionId: 's1', state: 'running', pid: 100, claudeSessionId: 'c1' }],
    });
  });

  it('maps completed and failed pool entries to exited with exit code', () => {
    const snap = buildSessionsSnapshot(
      'm1',
      1,
      [poolInfo({ id: 'a', state: 'completed', exitCode: 0 }), poolInfo({ id: 'b', state: 'failed', exitCode: 2 })],
      new Map(),
    );
    expect(snap.sessions.map((s) => [s.sessionId, s.state, s.exitCode])).toEqual([
      ['a', 'exited', 0],
      ['b', 'exited', 2],
    ]);
  });

  it('includes sessions that ended while disconnected', () => {
    const pending = new Map<string, EndedSession>([['gone', { exitCode: 137, claudeSessionId: 'cg' }]]);
    const snap = buildSessionsSnapshot('m1', 1, [poolInfo()], pending);
    expect(snap.sessions).toContainEqual({ sessionId: 'gone', state: 'exited', exitCode: 137, claudeSessionId: 'cg' });
    expect(snap.sessions).toHaveLength(2);
  });

  it('does not duplicate an id present in both pool and pending', () => {
    const pending = new Map<string, EndedSession>([['s1', { exitCode: 1, claudeSessionId: null }]]);
    const snap = buildSessionsSnapshot('m1', 1, [poolInfo()], pending);
    expect(snap.sessions).toHaveLength(1);
    expect(snap.sessions[0]?.state).toBe('running');
  });

  it('caps at 500 keeping running sessions first, and satisfies the protocol schema', () => {
    const pending = new Map<string, EndedSession>();
    for (let i = 0; i < 600; i++) pending.set(`e${i}`, { exitCode: 0, claudeSessionId: null });
    const snap = buildSessionsSnapshot('m1', 1, [poolInfo({ id: 'live' })], pending);
    expect(snap.sessions).toHaveLength(500);
    expect(snap.sessions[0]?.sessionId).toBe('live');
    expect(agentSessionsSnapshotSchema.safeParse(snap).success).toBe(true);
  });
});
