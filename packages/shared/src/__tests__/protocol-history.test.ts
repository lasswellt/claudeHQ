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

describe('history summary cost fields', () => {
  const mc = { model: 'm', costUsd: 1.5, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 };

  it('accepts cache/thinking tokens, costSource and modelCosts', () => {
    const r = historySummarySchema.safeParse({
      ...base, cacheReadTokens: 5, cacheCreationTokens: 6, thinkingTokens: 7, costSource: 'cost-state', modelCosts: [mc],
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.thinkingTokens).toBe(7);
      expect(r.data.costSource).toBe('cost-state');
      expect(r.data.modelCosts).toEqual([mc]);
    }
  });

  it('drops bad values without failing the summary', () => {
    const r = historySummarySchema.safeParse({
      ...base, cacheReadTokens: -1, thinkingTokens: 'x', costSource: 'guess', modelCosts: Array(9).fill(mc),
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.cacheReadTokens).toBeUndefined();
      expect(r.data.thinkingTokens).toBeUndefined();
      expect(r.data.costSource).toBeUndefined();
      expect(r.data.modelCosts).toBeUndefined();
    }
  });

  it('drops modelCosts holding a malformed entry', () => {
    const r = historySummarySchema.safeParse({ ...base, modelCosts: [{ ...mc, costUsd: 'x' }] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.modelCosts).toBeUndefined();
  });
});
