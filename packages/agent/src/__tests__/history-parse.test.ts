import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { historySummarySchema } from '@chq/shared';
import { HistoryAccumulator } from '../history-parse.js';

const SID = '11111111-1111-4111-8111-111111111111';
const meta = { sessionId: SID, path: '/x/a.jsonl', sizeBytes: 123, mtime: 1000 };
const fixture = readFileSync(path.join(__dirname, 'fixtures/history/sample.jsonl'), 'utf8');

function run(lines: string[]): { acc: HistoryAccumulator; s: ReturnType<HistoryAccumulator['finish']> } {
  const acc = new HistoryAccumulator(meta);
  for (const l of lines) acc.feedLine(l);
  return { acc, s: acc.finish() };
}

describe('HistoryAccumulator', () => {
  it('summarises the fixture and passes the shared schema', () => {
    const { acc, s } = run(fixture.split('\n'));
    expect(historySummarySchema.safeParse(s).success).toBe(true);
    expect(acc.malformedLines).toBe(1);
    expect(s.title).toBe('Widget export work');
    expect(s.launchCwd).toBe('/work/alpha');
    expect(s.lastCwd).toBe('/work/alpha/sub');
    expect(s.parentSessionId).toBe('22222222-2222-4222-8222-222222222222');
    expect(s.lineageVia).toBe('clear');
    expect(s.costUsd).toBe(2.25);
    expect(s.inputTokens).toBe(120);
    expect(s.outputTokens).toBe(60);
    expect(s.compactionCount).toBe(1);
    expect(s.turnCount).toBe(2);
    expect(s.messageCount).toBe(5);
    expect(s.model).toBe('model-x');
    expect(s.entrypoint).toBe('cli');
    expect(s.lastPrompt).toBe('Second prompt');
    expect(s.firstMessageAt).toBe(Date.parse('2026-01-01T10:00:00Z') / 1000);
  });

  it('scrubs secrets from prompts and caps length', () => {
    const { s } = run(fixture.split('\n'));
    expect(s.firstPrompt).not.toContain('sk-ant-api03');
    const long = JSON.stringify({ type: 'user', message: { content: 'a'.repeat(5000) } });
    expect(run([long]).s.firstPrompt!.length).toBeLessThanOrEqual(500);
  });

  it('title precedence: custom-title > agent-name > ai-title > first prompt', () => {
    const user = JSON.stringify({ type: 'user', message: { content: 'hello' } });
    const ai = JSON.stringify({ type: 'ai-title', aiTitle: 'AI' });
    const agent = JSON.stringify({ type: 'agent-name', agentName: 'Agent' });
    const custom = JSON.stringify({ type: 'custom-title', customTitle: 'Custom' });
    expect(run([user]).s.title).toBe('hello');
    expect(run([user, ai]).s.title).toBe('AI');
    expect(run([user, ai, agent]).s.title).toBe('Agent');
    expect(run([custom, agent, ai, user]).s.title).toBe('Custom');
  });

  it('sums assistant usage by message id when there is no cost-state', () => {
    const a = (id: string, out: number): string =>
      JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10, output_tokens: out } } });
    const { s } = run([a('m1', 3), a('m1', 5), a('m2', 4)]);
    expect(s.costUsd).toBeUndefined();
    expect(s.inputTokens).toBe(20);
    expect(s.outputTokens).toBe(9);
  });

  it('never throws on malformed or unknown lines', () => {
    const { acc, s } = run(['{', '[]', '42', '', '{"type":5}', '{"type":"weird"}', '{"type":"derived-from","sessions":"no"}']);
    expect(acc.malformedLines).toBe(3);
    expect(s.messageCount).toBe(0);
    expect(s.launchCwd).toBe('');
  });
});
