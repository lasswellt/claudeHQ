import { describe, it, expect } from 'vitest';
import { agentToHubSchema, hubToAgentSchema } from '../index.js';

describe('hub:bg:resume', () => {
  const ok = { type: 'hub:bg:resume', requestId: 'r1', sessionId: 'abc', fork: false, prompt: 'go on' };
  it('parses through hubToAgentSchema', () => {
    expect(hubToAgentSchema.safeParse(ok).success).toBe(true);
    expect(hubToAgentSchema.safeParse({ ...ok, permissionMode: 'manual' }).success).toBe(true);
  });
  it('rejects empty/oversized prompt and bad permissionMode', () => {
    expect(hubToAgentSchema.safeParse({ ...ok, prompt: '' }).success).toBe(false);
    expect(hubToAgentSchema.safeParse({ ...ok, prompt: 'x'.repeat(65537) }).success).toBe(false);
    expect(hubToAgentSchema.safeParse({ ...ok, permissionMode: 'auto' }).success).toBe(false);
    expect(hubToAgentSchema.safeParse({ ...ok, fork: undefined }).success).toBe(false);
  });
});

describe('agent:bg:resumed', () => {
  const ok = { type: 'agent:bg:resumed', requestId: 'r1', sessionId: 'abc', ok: true, forked: false, resultSessionId: 'abc' };
  it('parses success and failure codes', () => {
    expect(agentToHubSchema.safeParse(ok).success).toBe(true);
    for (const code of ['live', 'cwd_missing', 'outside_root', 'no_transcript', 'busy', 'failed']) {
      expect(agentToHubSchema.safeParse({ ...ok, ok: false, code, error: 'x' }).success).toBe(true);
    }
  });
  it('rejects unknown code and missing forked', () => {
    expect(agentToHubSchema.safeParse({ ...ok, code: 'nope' }).success).toBe(false);
    expect(agentToHubSchema.safeParse({ ...ok, forked: undefined }).success).toBe(false);
  });
});
