import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { AgentHistoryContentMessage, HistoryMessage, HistorySummary } from '@chq/shared';
import { initDatabase } from '../db.js';
import { ingestHistory } from '../history-dal.js';
import {
  applyContentChunk,
  checkContentIndex,
  forgetContent,
  getIndexedOffset,
  getMessage,
  listMessages,
  resetContent,
  sanitizeSearchQuery,
  searchMessages,
} from '../history-content-dal.js';

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
let db: Database.Database;

function summary(sessionId: string): HistorySummary {
  return {
    sessionId,
    path: `/home/u/.claude/projects/x/${sessionId}.jsonl`,
    sizeBytes: 1000,
    mtime: 1000,
    launchCwd: '/work/a',
    lastCwd: '/work/a',
    title: 'T',
    firstPrompt: 'hello',
    messageCount: 4,
    turnCount: 2,
    compactionCount: 0,
    firstMessageAt: 1000,
    lastMessageAt: 2000,
    costUsd: 0,
  };
}

function msg(over: Partial<HistoryMessage> = {}): HistoryMessage {
  return {
    uuid: 'u1',
    lineOffset: 0,
    block: 0,
    ts: 1500,
    role: 'user',
    kind: 'prompt',
    text: 'please refactor the upsertAgentView helper',
    ...over,
  };
}

function chunk(over: Partial<AgentHistoryContentMessage> = {}): AgentHistoryContentMessage {
  return {
    type: 'agent:history:content',
    requestId: 'r1',
    machineId: 'm1',
    sessionId: SID,
    fromOffset: 0,
    toOffset: 100,
    headHash: 'h1',
    eof: false,
    messages: [msg()],
    ...over,
  };
}

function count(sessionId = SID): number {
  const r = db
    .prepare('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?')
    .get(sessionId) as { n: number };
  return r.n;
}

beforeEach(() => {
  db = initDatabase(':memory:');
  ingestHistory(db, 'm1', [summary(SID), summary(SID2)]);
});
afterEach(() => {
  db.close();
});

describe('applyContentChunk', () => {
  it('stores rows, advances the offset and marks the session partial', () => {
    const res = applyContentChunk(db, 'm1', chunk());
    expect(res).toEqual({ applied: true, offset: 100 });
    expect(count()).toBe(1);
    expect(getIndexedOffset(db, 'm1', SID)).toBe(100);
    const s = db.prepare('SELECT content_state, content_bytes FROM sessions WHERE id = ?').get(SID) as {
      content_state: string;
      content_bytes: number;
    };
    expect(s.content_state).toBe('partial');
    expect(s.content_bytes).toBeGreaterThan(0);
  });

  it('marks the session indexed on eof', () => {
    applyContentChunk(db, 'm1', chunk({ eof: true }));
    const s = db.prepare('SELECT content_state FROM sessions WHERE id = ?').get(SID) as {
      content_state: string;
    };
    expect(s.content_state).toBe('indexed');
  });

  it('treats a replayed chunk as a no-op and reports the stored offset', () => {
    applyContentChunk(db, 'm1', chunk());
    const res = applyContentChunk(db, 'm1', chunk());
    expect(res).toEqual({ applied: false, offset: 100 });
    expect(count()).toBe(1);
  });

  it('ignores an out-of-order chunk and acks the stored offset', () => {
    applyContentChunk(db, 'm1', chunk());
    const res = applyContentChunk(
      db,
      'm1',
      chunk({ fromOffset: 500, toOffset: 600, messages: [msg({ uuid: 'u9' })] }),
    );
    expect(res).toEqual({ applied: false, offset: 100 });
    expect(count()).toBe(1);
  });

  it('applies the next contiguous chunk and dedupes rows by msg_key', () => {
    applyContentChunk(db, 'm1', chunk());
    const res = applyContentChunk(
      db,
      'm1',
      chunk({
        fromOffset: 100,
        toOffset: 200,
        messages: [msg(), msg({ uuid: 'u2', lineOffset: 100, text: 'second' })],
      }),
    );
    expect(res.applied).toBe(true);
    expect(count()).toBe(2);
  });

  it('keys uuid-less rows by line offset and block', () => {
    applyContentChunk(
      db,
      'm1',
      chunk({
        messages: [
          msg({ uuid: undefined, lineOffset: 7, block: 0, text: 'a' }),
          msg({ uuid: undefined, lineOffset: 7, block: 1, text: 'b' }),
        ],
      }),
    );
    expect(count()).toBe(2);
  });

  it('ignores a chunk for a machine with no transcript row', () => {
    const res = applyContentChunk(db, 'other', chunk());
    expect(res).toEqual({ applied: false, offset: 0 });
    expect(count()).toBe(0);
  });

  it('skips rows with an unknown role or kind without failing the chunk', () => {
    const res = applyContentChunk(
      db,
      'm1',
      chunk({ messages: [msg({ role: 'system' }), msg({ uuid: 'u3', kind: 'weird' }), msg({ uuid: 'u4' })] }),
    );
    expect(res.applied).toBe(true);
    expect(count()).toBe(1);
  });
});

describe('resetContent', () => {
  it('deletes rows and rewinds the offset for the owning machine', () => {
    applyContentChunk(db, 'm1', chunk());
    expect(resetContent(db, 'm1', SID)).toBe(true);
    expect(count()).toBe(0);
    expect(getIndexedOffset(db, 'm1', SID)).toBe(0);
  });

  it('ignores a reset from a machine that does not own the session', () => {
    applyContentChunk(db, 'm1', chunk());
    expect(resetContent(db, 'm2', SID)).toBe(false);
    expect(count()).toBe(1);
    expect(getIndexedOffset(db, 'm1', SID)).toBe(100);
  });
});

describe('listMessages / getMessage', () => {
  beforeEach(() => {
    applyContentChunk(
      db,
      'm1',
      chunk({
        eof: true,
        messages: [
          msg({ uuid: 'a', text: 'first' }),
          msg({ uuid: 'b', role: 'assistant', kind: 'text', text: 'second' }),
          msg({
            uuid: 'c',
            role: 'assistant',
            kind: 'tool_use',
            toolName: 'Bash',
            text: 'ls',
            detail: '{"command":"ls","key":"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"}',
          }),
        ],
      }),
    );
  });

  it('lists in order without detail and reports content state', () => {
    const res = listMessages(db, SID);
    expect(res.messages.map((m) => m.text)).toEqual(['first', 'second', 'ls']);
    expect(res.messages.every((m) => m.detail === undefined)).toBe(true);
    expect(res.contentState).toBe('indexed');
    expect(res.next).toBeUndefined();
  });

  it('pages with next/after and filters by kind', () => {
    const p1 = listMessages(db, SID, { limit: 2 });
    expect(p1.messages).toHaveLength(2);
    expect(p1.next).toBeDefined();
    const p2 = listMessages(db, SID, { limit: 2, after: p1.next });
    expect(p2.messages.map((m) => m.text)).toEqual(['ls']);
    const onlyTools = listMessages(db, SID, { kinds: ['tool_use'] });
    expect(onlyTools.messages.map((m) => m.toolName)).toEqual(['Bash']);
  });

  it('returns detail from getMessage, re-scrubbed', () => {
    const id = listMessages(db, SID, { kinds: ['tool_use'] }).messages[0]?.id ?? -1;
    const full = getMessage(db, SID, id);
    expect(full?.detail).toContain('"command":"ls"');
    expect(full?.detail).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(getMessage(db, SID2, id)).toBeNull();
  });

  it('reports content state none for a session without content', () => {
    expect(listMessages(db, SID2)).toEqual({ messages: [], contentState: 'none' });
  });
});

describe('searchMessages', () => {
  beforeEach(() => {
    applyContentChunk(
      db,
      'm1',
      chunk({
        messages: [
          msg({ uuid: 'a', text: 'refactor the upsertAgentView helper' }),
          msg({ uuid: 'b', text: 'running tests for the parser', lineOffset: 10 }),
        ],
      }),
    );
    applyContentChunk(
      db,
      'm1',
      chunk({
        sessionId: SID2,
        messages: [msg({ uuid: 'c', text: 'parser crashes on c++ input' })],
      }),
    );
  });

  it('finds by stemmed word and groups to one hit per session with markers', () => {
    const res = searchMessages(db, 'tests');
    expect(res).toHaveLength(1);
    expect(res?.[0]?.sessionId).toBe(SID);
    expect(res?.[0]?.hit.snippet).toContain('\u0002');
  });

  it('matches identifier prefixes on the last term', () => {
    expect(searchMessages(db, 'upsert')?.map((h) => h.sessionId)).toEqual([SID]);
  });

  it('returns one row per session when several messages match', () => {
    const res = searchMessages(db, 'parser');
    expect(res?.map((h) => h.sessionId).sort()).toEqual([SID, SID2].sort());
  });

  it('handles operator-like input without throwing', () => {
    expect(searchMessages(db, 'c++')).not.toBeNull();
    expect(searchMessages(db, 'foo AND')).not.toBeNull();
    expect(searchMessages(db, '"unbalanced')).not.toBeNull();
  });

  it('returns null for an empty query', () => {
    expect(searchMessages(db, '   ')).toBeNull();
  });

  it('applies the machine filter', () => {
    expect(searchMessages(db, 'parser', { machine: 'nope' })).toEqual([]);
    expect(searchMessages(db, 'parser', { machine: 'm1' })).toHaveLength(2);
  });

  it('applies the date filter', () => {
    expect(searchMessages(db, 'parser', { from: 9999 })).toEqual([]);
    expect(searchMessages(db, 'parser', { from: 1000, to: 2000 })).toHaveLength(2);
  });
});

describe('sanitizeSearchQuery', () => {
  it('quotes terms, doubles quotes, and adds a prefix star to a long last term', () => {
    expect(sanitizeSearchQuery('foo "bar')).toBe('"foo" """bar"*');
    expect(sanitizeSearchQuery('ab')).toBe('"ab"');
  });

  it('caps at 8 terms and 200 characters', () => {
    const q = sanitizeSearchQuery('a b c d e f g h i j');
    expect(q?.split(' ')).toHaveLength(8);
    expect(sanitizeSearchQuery('x'.repeat(500))?.length).toBeLessThanOrEqual(205);
  });
});

describe('FTS sync', () => {
  it('passes integrity-check after inserts, resets and forgets', () => {
    applyContentChunk(db, 'm1', chunk({ messages: [msg({ uuid: 'a' }), msg({ uuid: 'b', text: 'beta' })] }));
    applyContentChunk(db, 'm1', chunk({ sessionId: SID2, messages: [msg({ uuid: 'c', text: 'gamma' })] }));
    expect(() => checkContentIndex(db)).not.toThrow();
    resetContent(db, 'm1', SID);
    expect(() => checkContentIndex(db)).not.toThrow();
    expect(searchMessages(db, 'beta')).toEqual([]);
    expect(searchMessages(db, 'gamma')).toHaveLength(1);
  });

  it('updates the index when a row text changes', () => {
    applyContentChunk(db, 'm1', chunk({ messages: [msg({ uuid: 'a', text: 'alpha' })] }));
    db.prepare("UPDATE session_messages SET text = 'omega' WHERE session_id = ?").run(SID);
    expect(searchMessages(db, 'alpha')).toEqual([]);
    expect(searchMessages(db, 'omega')).toHaveLength(1);
    expect(() => checkContentIndex(db)).not.toThrow();
  });
});

describe('forgetContent', () => {
  it('removes rows, marks pruned, drops them from search and keeps the offset', () => {
    applyContentChunk(db, 'm1', chunk({ messages: [msg({ uuid: 'a', text: 'secretword' })] }));
    expect(forgetContent(db, SID)).toBe(1);
    expect(count()).toBe(0);
    expect(searchMessages(db, 'secretword')).toEqual([]);
    expect(listMessages(db, SID).contentState).toBe('pruned');
    expect(getIndexedOffset(db, 'm1', SID)).toBe(100);
    expect(() => checkContentIndex(db)).not.toThrow();
  });
});
