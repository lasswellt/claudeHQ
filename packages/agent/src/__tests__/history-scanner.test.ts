import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HistoryScanner } from '../history-scanner.js';
import { summarizeFile } from '../history-worker.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function line(o: unknown): string {
  return JSON.stringify(o) + '\n';
}
function user(text: string, ts = '2026-01-01T00:00:00Z'): string {
  return line({ type: 'user', cwd: '/work/a', timestamp: ts, message: { role: 'user', content: text } });
}

let dir: string;
let proj: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'chq-hist-'));
  proj = path.join(dir, 'projects', '-work-a');
  mkdirSync(proj, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('HistoryScanner', () => {
  it('indexes UUID transcripts only, not subagents, .moved or .orphaned', async () => {
    writeFileSync(path.join(proj, `${A}.jsonl`), user('hello'));
    writeFileSync(path.join(proj, `${B}.jsonl.moved`), user('x'));
    writeFileSync(path.join(proj, `${B}.jsonl.orphaned`), user('x'));
    writeFileSync(path.join(proj, 'notes.jsonl'), user('x'));
    mkdirSync(path.join(proj, A, 'subagents'), { recursive: true });
    writeFileSync(path.join(proj, A, 'subagents', `${B}.jsonl`), user('sub'));
    const s = new HistoryScanner({ configDir: dir });
    const got = await s.scan();
    expect(got.map((g) => g.sessionId)).toEqual([A]);
    expect(got[0]?.firstPrompt).toBe('hello');
  });

  it('skips unchanged files, reparses appended ones, keeps fullInventory', async () => {
    const fa = path.join(proj, `${A}.jsonl`);
    writeFileSync(fa, user('one'));
    writeFileSync(path.join(proj, `${B}.jsonl`), user('two'));
    const s = new HistoryScanner({ configDir: dir });
    expect(await s.scan()).toHaveLength(2);
    expect(await s.scan()).toHaveLength(0);
    appendFileSync(fa, user('three'));
    const again = await s.scan();
    expect(again).toHaveLength(1);
    expect(again[0]?.turnCount).toBe(2);
    expect(s.fullInventory()).toHaveLength(2);
  });

  it('reparses from 0 when the head is rewritten with identical size and mtime', async () => {
    const fa = path.join(proj, `${A}.jsonl`);
    writeFileSync(fa, user('aaaa'));
    const t = new Date('2026-02-01T00:00:00Z');
    utimesSync(fa, t, t);
    const s = new HistoryScanner({ configDir: dir });
    expect((await s.scan())[0]?.firstPrompt).toBe('aaaa');
    writeFileSync(fa, user('bbbb'));
    utimesSync(fa, t, t);
    const again = await s.scan();
    expect(again).toHaveLength(1);
    expect(again[0]?.firstPrompt).toBe('bbbb');
  });

  it('drops deleted files from the inventory', async () => {
    const fa = path.join(proj, `${A}.jsonl`);
    writeFileSync(fa, user('x'));
    const s = new HistoryScanner({ configDir: dir });
    await s.scan();
    rmSync(fa);
    await s.scan();
    expect(s.fullInventory()).toHaveLength(0);
  });

  it('returns nothing when the projects dir is missing', async () => {
    const s = new HistoryScanner({ configDir: path.join(dir, 'nope') });
    expect(await s.scan()).toEqual([]);
  });
});

describe('summarizeFile', () => {
  it('handles lines split across read boundaries and skips oversized blob lines', async () => {
    const f = path.join(proj, `${A}.jsonl`);
    // > 256 KiB of ordinary lines forces lines to straddle chunk boundaries.
    let body = '';
    for (let i = 0; i < 3000; i++) body += user(`prompt ${i} ${'x'.repeat(100)}`);
    body += line({ type: 'api-request-blob', blob: 'z'.repeat(2 * 1024 * 1024) });
    body += line({ type: 'attachment', cwd: '/work/a', blob: 'z'.repeat(1_500_000) });
    body += line({ type: 'ai-title', aiTitle: 'Final title' });
    writeFileSync(f, body);
    const r = await summarizeFile({ sessionId: A, path: f, sizeBytes: body.length, mtime: 1 }, true);
    expect(r.summary.turnCount).toBe(3000);
    expect(r.skippedLines).toBe(2);
    expect(r.malformedLines).toBe(0);
    expect(r.summary.title).toBe('Final title');
    expect(r.summary.firstPrompt).toBe('prompt 0 ' + 'x'.repeat(100));
  });
});
