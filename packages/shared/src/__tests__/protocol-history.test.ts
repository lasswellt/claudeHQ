import { describe, it, expect } from 'vitest';
import { agentToHubSchema, agentHistoryIndexSchema, historySummarySchema } from '../index.js';

const uuid = '123e4567-e89b-42d3-a456-426614174000';
const base = {
  sessionId: uuid,
  path: '/h/.claude/projects/x/a.jsonl',
  sizeBytes: 10,
  mtime: 1,
  launchCwd: '/h/x',
  lastCwd: '/h/x',
  messageCount: 2,
  turnCount: 1,
  compactionCount: 0,
};

describe('agent:history:index', () => {
  it('parses through agentToHubSchema', () => {
    const r = agentToHubSchema.safeParse({ type: 'agent:history:index', machineId: 'm', at: 1, full: true, sessions: [base] });
    expect(r.success).toBe(true);
  });

  it('bad optional values are dropped, not fatal', () => {
    const r = historySummarySchema.safeParse({ ...base, costUsd: 'x', parentSessionId: 'nope', title: 5, firstPrompt: 'a'.repeat(501) });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.costUsd).toBeUndefined();
      expect(r.data.parentSessionId).toBeUndefined();
      expect(r.data.firstPrompt).toBeUndefined();
    }
  });

  it('rejects bad required fields and >200 sessions', () => {
    expect(historySummarySchema.safeParse({ ...base, sessionId: 'x' }).success).toBe(false);
    const msg = { type: 'agent:history:index', machineId: 'm', at: 1, full: false };
    expect(agentHistoryIndexSchema.safeParse({ ...msg, sessions: Array(201).fill(base) }).success).toBe(false);
    expect(agentHistoryIndexSchema.safeParse({ ...msg, sessions: [] }).success).toBe(true);
  });
});
