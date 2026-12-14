import { describe, it, expect } from 'vitest';
import {
  agentRegisterSchema,
  agentToHubSchema,
  hubToAgentSchema,
  hubToDashboardSchema,
} from '../index.js';

const uuid = '123e4567-e89b-42d3-a456-426614174000';

describe('projects protocol', () => {
  it('agent:register accepts capabilities and projectRoots, and stays valid without them', () => {
    const base = { type: 'agent:register', machineId: 'm1', version: '1', maxSessions: 2, os: 'linux' };
    expect(agentRegisterSchema.safeParse(base).success).toBe(true);
    const r = agentRegisterSchema.safeParse({ ...base, capabilities: ['projects'], projectRoots: ['/home/u/code'] });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.capabilities).toEqual(['projects']);
      expect(r.data.projectRoots).toEqual(['/home/u/code']);
    }
  });

  it('parses agent:projects', () => {
    const r = agentToHubSchema.safeParse({
      type: 'agent:projects',
      machineId: 'm1',
      at: 1,
      projects: [{ key: 'git:github.com/a/b', name: 'b', path: '/x/b', isGit: true }],
    });
    expect(r.success).toBe(true);
  });

  it('rejects agent:projects with more than 500 entries', () => {
    const entry = { key: 'k', name: 'n', path: '/p', isGit: false };
    const r = agentToHubSchema.safeParse({
      type: 'agent:projects',
      machineId: 'm1',
      at: 1,
      projects: Array.from({ length: 501 }, () => entry),
    });
    expect(r.success).toBe(false);
  });

  it('parses hub:projects:refresh with and without requestId', () => {
    expect(hubToAgentSchema.safeParse({ type: 'hub:projects:refresh' }).success).toBe(true);
    expect(hubToAgentSchema.safeParse({ type: 'hub:projects:refresh', requestId: 'r1' }).success).toBe(true);
  });

  it('parses projects:updated for dashboards', () => {
    expect(hubToDashboardSchema.safeParse({ type: 'projects:updated', machineId: 'm1' }).success).toBe(true);
    expect(hubToDashboardSchema.safeParse({ type: 'projects:updated' }).success).toBe(false);
  });

  it('a malformed projectKey does not fail the agent:bgsessions batch', () => {
    const session = { sessionId: uuid, kind: 'bg', status: 'running', cwd: '/x', startedAt: 1 };
    const r = agentToHubSchema.safeParse({
      type: 'agent:bgsessions',
      machineId: 'm1',
      at: 1,
      sessions: [
        { ...session, projectKey: 42 },
        { ...session, projectKey: 'git:github.com/a/b' },
      ],
    });
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'agent:bgsessions') {
      expect(r.data.sessions[0]?.projectKey).toBeUndefined();
      expect(r.data.sessions[1]?.projectKey).toBe('git:github.com/a/b');
    }
  });
});
