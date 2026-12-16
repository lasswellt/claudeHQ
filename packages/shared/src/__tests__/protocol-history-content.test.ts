import { describe, it, expect } from 'vitest';
import {
  agentToHubSchema,
  hubToAgentSchema,
  historySummarySchema,
  historyMessageSchema,
  HISTORY_CONTENT_CAPABILITY,
} from '../protocol.js';

const uuid = '123e4567-e89b-42d3-a456-426614174000';

const message = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  lineOffset: 0,
  block: 0,
  role: 'user',
  kind: 'text',
  text: 'hello',
  ...over,
});

const content = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'agent:history:content',
  requestId: 'r1',
  machineId: 'm',
  sessionId: uuid,
  fromOffset: 0,
  toOffset: 10,
  headHash: 'abc',
  eof: false,
  messages: [message()],
  ...over,
});

describe('agent:history:content', () => {
  it('parses through agentToHubSchema', () => {
    expect(agentToHubSchema.safeParse(content()).success).toBe(true);
  });

  it('rejects more than 200 messages', () => {
    const messages = Array.from({ length: 201 }, () => message());
    expect(agentToHubSchema.safeParse(content({ messages })).success).toBe(false);
  });

  it('rejects text over 16384 chars', () => {
    expect(historyMessageSchema.safeParse(message({ text: 'a'.repeat(16385) })).success).toBe(false);
    expect(historyMessageSchema.safeParse(message({ text: 'a'.repeat(16384) })).success).toBe(true);
  });

  it('drops a bad optional detail instead of failing the chunk', () => {
    const r = agentToHubSchema.safeParse(
      content({ messages: [message({ detail: 'd'.repeat(8193), toolName: 5, truncated: 'yes' })] }),
    );
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'agent:history:content') {
      const m = r.data.messages[0];
      expect(m?.detail).toBeUndefined();
      expect(m?.toolName).toBeUndefined();
      expect(m?.truncated).toBeUndefined();
    }
  });

  it('requires a numeric toOffset', () => {
    expect(agentToHubSchema.safeParse(content({ toOffset: 'x' })).success).toBe(false);
  });
});

describe('hub:history:want and hub:history:ack', () => {
  it('parses want through hubToAgentSchema', () => {
    const r = hubToAgentSchema.safeParse({
      type: 'hub:history:want',
      requestId: 'r1',
      sessionId: uuid,
      path: '/h/a.jsonl',
      fromOffset: 0,
      reset: true,
    });
    expect(r.success).toBe(true);
  });

  it('rejects want without reset', () => {
    const r = hubToAgentSchema.safeParse({
      type: 'hub:history:want',
      requestId: 'r1',
      sessionId: uuid,
      path: '/h/a.jsonl',
      fromOffset: 0,
    });
    expect(r.success).toBe(false);
  });

  it('parses ack and rejects a negative offset', () => {
    const ack = { type: 'hub:history:ack', requestId: 'r1', sessionId: uuid, offset: 42 };
    expect(hubToAgentSchema.safeParse(ack).success).toBe(true);
    expect(hubToAgentSchema.safeParse({ ...ack, offset: -1 }).success).toBe(false);
  });
});

describe('headHash and capability', () => {
  const summary = {
    sessionId: uuid,
    path: '/h/a.jsonl',
    sizeBytes: 1,
    mtime: 1,
    launchCwd: '/h',
    lastCwd: '/h',
    messageCount: 1,
    turnCount: 1,
    compactionCount: 0,
  };

  it('keeps a valid headHash and drops a bad one', () => {
    const ok = historySummarySchema.safeParse({ ...summary, headHash: 'deadbeef' });
    const bad = historySummarySchema.safeParse({ ...summary, headHash: 7 });
    expect(ok.success && ok.data.headHash).toBe('deadbeef');
    expect(bad.success).toBe(true);
    if (bad.success) expect(bad.data.headHash).toBeUndefined();
  });

  it('exposes the capability name', () => {
    expect(HISTORY_CONTENT_CAPABILITY).toBe('history-content');
  });
});
