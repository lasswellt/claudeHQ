import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { historyMessageSchema, historySummarySchema } from '@chq/shared';
import { ContentExtractor, HistoryAccumulator } from '../history-parse.js';
import { readContentChunk } from '../history-worker.js';

const SID = '11111111-1111-4111-8111-111111111111';
const meta = { sessionId: SID, path: '/x/a.jsonl', sizeBytes: 123, mtime: 1000 };
const fixture = readFileSync(path.join(__dirname, 'fixtures/history/sample.jsonl'), 'utf8');

function run(lines: string[]): {
  acc: HistoryAccumulator;
  s: ReturnType<HistoryAccumulator['finish']>;
} {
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
      JSON.stringify({
        type: 'assistant',
        message: { id, usage: { input_tokens: 10, output_tokens: out } },
      });
    const { s } = run([a('m1', 3), a('m1', 5), a('m2', 4)]);
    expect(s.costUsd).toBeUndefined();
    expect(s.inputTokens).toBe(20);
    expect(s.outputTokens).toBe(9);
  });

  it('keeps the last cost-state per model, cache and thinking tokens included', () => {
    const cs = (total: number, sonnetOut: number): string =>
      JSON.stringify({
        type: 'cost-state',
        totalCostUSD: total,
        modelUsage: {
          'model-a': {
            costUSD: total - 0.5,
            inputTokens: 100,
            outputTokens: sonnetOut,
            thinkingTokens: 7,
            cacheReadInputTokens: 1000,
            cacheCreationInputTokens: 50,
          },
          'model-b': {
            costUSD: 0.5,
            inputTokens: 10,
            outputTokens: 5,
            cacheReadInputTokens: 20,
            cacheCreationInputTokens: 2,
          },
        },
      });
    const { s } = run([cs(1, 10), cs(3, 40)]);
    expect(historySummarySchema.safeParse(s).success).toBe(true);
    expect(s.costSource).toBe('cost-state');
    expect(s.costUsd).toBe(3);
    expect(s.inputTokens).toBe(110);
    expect(s.outputTokens).toBe(45);
    expect(s.cacheReadTokens).toBe(1020);
    expect(s.cacheCreationTokens).toBe(52);
    expect(s.thinkingTokens).toBe(7);
    expect(s.modelCosts).toEqual([
      {
        model: 'model-a',
        costUsd: 2.5,
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 1000,
        cacheCreationTokens: 50,
      },
      {
        model: 'model-b',
        costUsd: 0.5,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 20,
        cacheCreationTokens: 2,
      },
    ]);
  });

  it('falls back to usage per model with cache tokens and marks it as usage', () => {
    const a = (id: string, model: string, out: number): string =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model,
          usage: {
            input_tokens: 10,
            output_tokens: out,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 5,
          },
        },
      });
    const { s } = run([a('m1', 'model-a', 3), a('m1', 'model-a', 5), a('m2', 'model-b', 4)]);
    expect(historySummarySchema.safeParse(s).success).toBe(true);
    expect(s.costSource).toBe('usage');
    expect(s.costUsd).toBeUndefined();
    expect(s.cacheReadTokens).toBe(200);
    expect(s.cacheCreationTokens).toBe(10);
    expect(s.thinkingTokens).toBeUndefined();
    expect(s.modelCosts?.map((m) => [m.model, m.outputTokens, m.costUsd])).toEqual([
      ['model-a', 5, 0],
      ['model-b', 4, 0],
    ]);
  });

  it('caps modelCosts at 8 models', () => {
    const modelUsage: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) modelUsage[`m${i}`] = { costUSD: i, outputTokens: 1 };
    const { s } = run([JSON.stringify({ type: 'cost-state', totalCostUSD: 45, modelUsage })]);
    expect(s.modelCosts).toHaveLength(8);
    expect(s.modelCosts?.[0]?.model).toBe('m9');
  });

  it('never throws on malformed or unknown lines', () => {
    const { acc, s } = run([
      '{',
      '[]',
      '42',
      '',
      '{"type":5}',
      '{"type":"weird"}',
      '{"type":"derived-from","sessions":"no"}',
    ]);
    expect(acc.malformedLines).toBe(3);
    expect(s.messageCount).toBe(0);
    expect(s.launchCwd).toBe('');
  });
});

const SECRET = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKE';
const ts = '2026-01-01T10:00:00Z';

function userLine(content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    uuid: 'u1',
    timestamp: ts,
    message: { content },
    ...extra,
  });
}
function assistantLine(content: unknown): string {
  return JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: ts, message: { content } });
}

describe('ContentExtractor', () => {
  const ex = new ContentExtractor();

  it('extracts scrubbed prompt and text rows that pass the shared schema', () => {
    const rows = [
      ...ex.feedLine(userLine(`use ${SECRET} please`), 0),
      ...ex.feedLine(assistantLine([{ type: 'text', text: `ok ${SECRET}` }]), 100),
    ];
    expect(rows.map((r) => r.kind)).toEqual(['prompt', 'text']);
    expect(rows[0]!.text).not.toContain('sk-ant-api03');
    expect(rows[1]!.text).not.toContain('sk-ant-api03');
    expect(rows[1]!.lineOffset).toBe(100);
    expect(rows[0]!.ts).toBe(Date.parse(ts) / 1000);
    for (const r of rows) expect(historyMessageSchema.safeParse(r).success).toBe(true);
  });

  it('skips thinking, images, isMeta, sidechain and unrelated entry types', () => {
    expect(ex.feedLine(assistantLine([{ type: 'thinking', thinking: 'hmm' }]), 0)).toEqual([]);
    expect(ex.feedLine(userLine([{ type: 'image', source: { data: 'AAAA' } }]), 0)).toEqual([]);
    expect(ex.feedLine(userLine('x', { isMeta: true }), 0)).toEqual([]);
    expect(ex.feedLine(userLine('x', { isSidechain: true }), 0)).toEqual([]);
    expect(ex.feedLine(JSON.stringify({ type: 'api-request-blob', blob: 'zzz' }), 0)).toEqual([]);
    expect(ex.feedLine('{not json', 0)).toEqual([]);
  });

  it('marks compact summaries', () => {
    const rows = ex.feedLine(userLine('summary text', { isCompactSummary: true }), 0);
    expect(rows.map((r) => r.kind)).toEqual(['compact']);
  });

  it('caps text at 16 KiB and flags truncation with the original size', () => {
    const rows = ex.feedLine(userLine('a'.repeat(40000)), 0);
    expect(rows[0]!.text.length).toBeLessThanOrEqual(16384);
    expect(rows[0]!.truncated).toBe(true);
    expect(rows[0]!.origBytes).toBe(40000);
  });

  it('tool_use: one-line summary, per-leaf scrubbed detail, 2 KiB cap, 8 KiB for Edit/Write', () => {
    const bash = ex.feedLine(
      assistantLine([
        {
          type: 'tool_use',
          name: 'Bash',
          input: { command: `echo ${SECRET}`, env: { K: SECRET }, pad: 'p'.repeat(5000) },
        },
      ]),
      0,
    );
    expect(bash[0]!.kind).toBe('tool_use');
    expect(bash[0]!.toolName).toBe('Bash');
    expect(bash[0]!.text).toMatch(/^echo /);
    expect(bash[0]!.detail).not.toContain('sk-ant-api03');
    expect(Buffer.byteLength(bash[0]!.detail!)).toBeLessThanOrEqual(2048);
    expect(bash[0]!.truncated).toBe(true);
    const edit = ex.feedLine(
      assistantLine([
        {
          type: 'tool_use',
          name: 'Edit',
          input: { file_path: '/w/a.ts', new_string: 'n'.repeat(5000) },
        },
      ]),
      0,
    );
    expect(edit[0]!.detail!.length).toBeGreaterThan(5000);
    expect(edit[0]!.truncated).toBeUndefined();
    expect(historyMessageSchema.safeParse(edit[0]).success).toBe(true);
  });

  it('tool_result: first 2 KiB scrubbed, error flagged, block index increments', () => {
    const rows = ex.feedLine(
      userLine([
        { type: 'tool_result', content: `out ${SECRET} ${'r'.repeat(5000)}`, is_error: true },
        { type: 'tool_result', content: [{ type: 'text', text: 'fine' }] },
      ]),
      7,
    );
    expect(rows.map((r) => [r.kind, r.block, r.text])).toEqual([
      ['tool_result', 0, 'error'],
      ['tool_result', 1, ''],
    ]);
    expect(rows[0]!.detail).not.toContain('sk-ant-api03');
    expect(Buffer.byteLength(rows[0]!.detail!)).toBeLessThanOrEqual(2048);
    expect(rows[1]!.detail).toBe('fine');
  });
});

describe('readContentChunk', () => {
  function withFile(content: string, fn: (p: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'chq-content-'));
    const p = path.join(dir, 't.jsonl');
    writeFileSync(p, content);
    return fn(p).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  it('reads from an offset and leaves a partial trailing line for the next pull', () =>
    withFile(`${userLine('one')}\n${userLine('two')}\n${userLine('three-partial')}`, async (p) => {
      const first = await readContentChunk(p, 0);
      expect(first.messages.map((m) => m.text)).toEqual(['one', 'two']);
      expect(first.eof).toBe(true);
      const bytes = Buffer.byteLength(`${userLine('one')}\n${userLine('two')}\n`);
      expect(first.toOffset).toBe(bytes);
      const lineTwo = Buffer.byteLength(`${userLine('one')}\n`);
      const second = await readContentChunk(p, lineTwo);
      expect(second.messages.map((m) => m.text)).toEqual(['two']);
      expect(second.messages[0]!.lineOffset).toBe(lineTwo);
      expect(second.headHash).toBe(first.headHash);
    }));

  it('stops at the row limit on a line boundary', () =>
    withFile(
      Array.from({ length: 5 }, (_, i) => userLine(`m${i}`)).join('\n') + '\n',
      async (p) => {
        const a = await readContentChunk(p, 0, { maxRows: 2, maxBytes: 1_000_000 });
        expect(a.messages.map((m) => m.text)).toEqual(['m0', 'm1']);
        expect(a.eof).toBe(false);
        const b = await readContentChunk(p, a.toOffset, { maxRows: 2, maxBytes: 1_000_000 });
        expect(b.messages.map((m) => m.text)).toEqual(['m2', 'm3']);
      },
    ));

  it('stops at the byte limit but always takes at least one line', () =>
    withFile(
      [userLine('x'.repeat(3000)), userLine('y'.repeat(3000))].join('\n') + '\n',
      async (p) => {
        const a = await readContentChunk(p, 0, { maxRows: 200, maxBytes: 100 });
        expect(a.messages).toHaveLength(1);
        expect(a.toOffset).toBe(Buffer.byteLength(userLine('x'.repeat(3000))) + 1);
      },
    ));

  it('turns a line over 1 MiB into a skipped row carrying its size', () => {
    const big = JSON.stringify({
      type: 'user',
      message: { content: 'z'.repeat(1024 * 1024 + 10) },
    });
    return withFile(`${big}\n${userLine('after')}\n`, async (p) => {
      const r = await readContentChunk(p, 0);
      expect(r.messages.map((m) => m.kind)).toEqual(['skipped', 'prompt']);
      expect(r.messages[0]!.origBytes).toBe(Buffer.byteLength(big));
      expect(r.messages[1]!.text).toBe('after');
    });
  });
});
