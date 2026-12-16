import { describe, it, expect } from 'vitest';
import {
  agentToHubSchema,
  hubToAgentSchema,
  PROTOCOL_VERSION,
  MIN_AGENT_PROTOCOL,
  AGENT_CAPABILITIES,
} from '../index.js';

const oldRegister = {
  type: 'agent:register',
  machineId: 'm1',
  version: '1.0.0',
  maxSessions: 4,
  os: 'linux',
};

describe('version constants', () => {
  it('keeps the floor at or below the current protocol and advertises resync', () => {
    expect(MIN_AGENT_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
    expect(AGENT_CAPABILITIES).toContain('resync');
  });
});

describe('agent:register version fields', () => {
  it('parses an old register without the new fields', () => {
    const r = agentToHubSchema.safeParse(oldRegister);
    expect(r.success).toBe(true);
  });

  it('carries protocolVersion, buildId and arch', () => {
    const r = agentToHubSchema.safeParse({
      ...oldRegister,
      protocolVersion: 2,
      buildId: 'abc1234',
      arch: 'arm64',
      capabilities: ['resync'],
    });
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'agent:register') {
      expect(r.data.protocolVersion).toBe(2);
      expect(r.data.buildId).toBe('abc1234');
      expect(r.data.arch).toBe('arm64');
    }
  });

  it('ignores bad new values instead of dropping the register', () => {
    const r = agentToHubSchema.safeParse({
      ...oldRegister,
      protocolVersion: 'two',
      buildId: 'x'.repeat(65),
      arch: 5,
    });
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'agent:register') {
      expect(r.data.protocolVersion).toBeUndefined();
      expect(r.data.buildId).toBeUndefined();
      expect(r.data.arch).toBeUndefined();
    }
  });
});

describe('hub:welcome', () => {
  const ok = { type: 'hub:welcome', protocolVersion: 2, minAgentProtocol: 1, hubBuildId: 'abc1234' };
  it('parses through hubToAgentSchema', () => {
    expect(hubToAgentSchema.safeParse(ok).success).toBe(true);
    expect(hubToAgentSchema.safeParse({ ...ok, hubBuildId: undefined }).success).toBe(true);
  });
  it('rejects a missing protocolVersion', () => {
    expect(hubToAgentSchema.safeParse({ ...ok, protocolVersion: undefined }).success).toBe(false);
  });
});

describe('agent:sessions:snapshot', () => {
  const ok = {
    type: 'agent:sessions:snapshot',
    machineId: 'm1',
    at: 1_700_000_000,
    sessions: [
      { sessionId: 's1', state: 'running', pid: 42, claudeSessionId: 'c1' },
      { sessionId: 's2', state: 'exited', exitCode: 0, claudeSessionId: null },
    ],
  };
  it('parses running and exited entries', () => {
    expect(agentToHubSchema.safeParse(ok).success).toBe(true);
    expect(agentToHubSchema.safeParse({ ...ok, sessions: [] }).success).toBe(true);
  });
  it('rejects unknown state and oversized lists', () => {
    expect(
      agentToHubSchema.safeParse({ ...ok, sessions: [{ sessionId: 's1', state: 'zombie' }] }).success,
    ).toBe(false);
    const many = Array.from({ length: 501 }, (_, i) => ({ sessionId: `s${i}`, state: 'running' }));
    expect(agentToHubSchema.safeParse({ ...ok, sessions: many }).success).toBe(false);
  });
});
