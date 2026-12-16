import type Database from 'better-sqlite3';
import { scrubText } from '@chq/shared';
import type { AgentHistoryContentMessage, HistoryMessage } from '@chq/shared';

const ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'system']);
const KINDS: ReadonlySet<string> = new Set([
  'prompt',
  'text',
  'tool_use',
  'tool_result',
  'compact',
  'skipped',
]);

export const MAX_SEARCH_TERMS = 8;
export const MAX_SEARCH_CHARS = 200;
const SEARCH_HIT_CAP = 500;
const SEARCH_PAGE_SIZE = 20;
const SEARCH_MAX_PAGES = 10;
const LIST_MAX = 500;

export type ContentState = 'none' | 'partial' | 'indexed' | 'pruned';

export interface ApplyChunkResult {
  /** Whether the chunk's rows were committed. */
  applied: boolean;
  /** The hub's authoritative stored offset; the agent resumes from here. */
  offset: number;
}

export interface StoredMessage {
  id: number;
  sessionId: string;
  lineOffset: number;
  block: number;
  ts?: number;
  role: string;
  kind: string;
  toolName?: string;
  text: string;
  detail?: string;
  truncated: boolean;
  origBytes?: number;
}

export interface ListMessagesOptions {
  /** Return messages with id greater than this. */
  after?: number;
  /** Return messages with id less than this (newest first is not offered; order stays ascending). */
  before?: number;
  limit?: number;
  kinds?: string[];
}

export interface ListMessagesResult {
  messages: StoredMessage[];
  /** Id to pass as `after` for the next page; absent on the last page. */
  next?: number;
  contentState: ContentState;
}

export interface SearchFilters {
  machine?: string;
  project?: string;
  /** Epoch seconds, inclusive bounds on the message timestamp. */
  from?: number;
  to?: number;
  /** Zero-based page; clamped to the last allowed page. */
  page?: number;
}

export interface SearchHit {
  sessionId: string;
  score: number;
  hit: { seq: number; snippet: string };
}

interface TranscriptRow {
  indexed_offset: number;
}

interface MessageRow {
  id: number;
  session_id: string;
  line_offset: number;
  block: number;
  ts: number | null;
  role: string;
  kind: string;
  tool_name: string | null;
  text: string;
  detail: string | null;
  truncated: number;
  orig_bytes: number | null;
}

function toStored(row: MessageRow, withDetail: boolean): StoredMessage {
  const out: StoredMessage = {
    id: row.id,
    sessionId: row.session_id,
    lineOffset: row.line_offset,
    block: row.block,
    role: row.role,
    kind: row.kind,
    text: row.text,
    truncated: row.truncated === 1,
  };
  if (row.ts !== null) out.ts = row.ts;
  if (row.tool_name !== null) out.toolName = row.tool_name;
  if (withDetail && row.detail !== null) out.detail = scrubText(row.detail);
  if (row.orig_bytes !== null) out.origBytes = row.orig_bytes;
  return out;
}

function msgKey(m: HistoryMessage): string {
  return m.uuid !== undefined ? `${m.uuid}:${m.block}` : `o${m.lineOffset}:${m.block}`;
}

function toSeconds(ts: number | undefined): number | null {
  if (ts === undefined || !Number.isFinite(ts)) return null;
  return Math.floor(ts > 1e11 ? ts / 1000 : ts);
}

/** The offset stored for (machine, session), or null when the hub has no transcript row for it. */
export function getIndexedOffset(
  db: Database.Database,
  machineId: string,
  sessionId: string,
): number | null {
  const row = db
    .prepare('SELECT indexed_offset FROM session_transcripts WHERE machine_id = ? AND session_id = ?')
    .get(machineId, sessionId) as TranscriptRow | undefined;
  return row === undefined ? null : row.indexed_offset;
}

/**
 * Applies one content chunk only when `fromOffset` equals the stored offset; otherwise ignores it
 * and reports the stored offset so the agent restarts from there. Rows are INSERT OR IGNORE on
 * (session_id, msg_key), so a replay is a no-op. Commit and offset advance share one transaction.
 */
export function applyContentChunk(
  db: Database.Database,
  machineId: string,
  chunk: AgentHistoryContentMessage,
): ApplyChunkResult {
  const stored = getIndexedOffset(db, machineId, chunk.sessionId);
  if (stored === null) return { applied: false, offset: 0 };
  if (chunk.fromOffset !== stored || chunk.toOffset < chunk.fromOffset) {
    return { applied: false, offset: stored };
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO session_messages
      (session_id, msg_key, line_offset, block, ts, role, kind, tool_name, text, detail, truncated, orig_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const advance = db.prepare(
    // An empty head hash means the agent refused the want (unknown session, sdk-cli run, path
    // mismatch); keep the stored hash so the next index pass does not see a changed head.
    `UPDATE session_transcripts SET indexed_offset = ?, head_hash = COALESCE(NULLIF(?, ''), head_hash), content_at = ?
     WHERE machine_id = ? AND session_id = ?`,
  );
  const touchSession = db.prepare(
    'UPDATE sessions SET content_state = ?, content_bytes = content_bytes + ? WHERE id = ?',
  );

  const tx = db.transaction((): void => {
    let bytes = 0;
    for (const m of chunk.messages) {
      if (!ROLES.has(m.role) || !KINDS.has(m.kind)) continue;
      const res = insert.run(
        chunk.sessionId,
        msgKey(m),
        m.lineOffset,
        m.block,
        toSeconds(m.ts),
        m.role,
        m.kind,
        m.toolName ?? null,
        m.text,
        m.detail ?? null,
        m.truncated === true ? 1 : 0,
        m.origBytes ?? null,
      );
      if (res.changes > 0) bytes += Buffer.byteLength(m.text) + Buffer.byteLength(m.detail ?? '');
    }
    advance.run(chunk.toOffset, chunk.headHash, Math.floor(Date.now() / 1000), machineId, chunk.sessionId);
    touchSession.run(chunk.eof ? 'indexed' : 'partial', bytes, chunk.sessionId);
  });
  tx();
  return { applied: true, offset: chunk.toOffset };
}

/**
 * Deletes a session's stored messages and rewinds the offset, only when `machineId` owns the
 * session. A non-owner's reset is ignored (the owner's copy wins). Returns whether it ran.
 */
export function resetContent(db: Database.Database, machineId: string, sessionId: string): boolean {
  const owner = db.prepare('SELECT machine_id FROM sessions WHERE id = ?').get(sessionId) as
    | { machine_id: string }
    | undefined;
  if (owner === undefined || owner.machine_id !== machineId) return false;
  const tx = db.transaction((): void => {
    db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(sessionId);
    db.prepare(
      `UPDATE session_transcripts SET indexed_offset = 0, head_hash = NULL, content_at = NULL
       WHERE machine_id = ? AND session_id = ?`,
    ).run(machineId, sessionId);
    db.prepare("UPDATE sessions SET content_state = 'none', content_bytes = 0 WHERE id = ?").run(
      sessionId,
    );
  });
  tx();
  return true;
}

function contentStateOf(db: Database.Database, sessionId: string): ContentState {
  const row = db.prepare('SELECT content_state FROM sessions WHERE id = ?').get(sessionId) as
    | { content_state: ContentState | null }
    | undefined;
  return row?.content_state ?? 'none';
}

/** Lists a session's messages in stored order, without `detail` (fetch it with getMessage). */
export function listMessages(
  db: Database.Database,
  sessionId: string,
  opts: ListMessagesOptions = {},
): ListMessagesResult {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 100), 1), LIST_MAX);
  const kinds = (opts.kinds ?? []).filter((k) => KINDS.has(k));
  const conds = ['session_id = ?', 'id > ?', 'id < ?'];
  const params: Array<string | number> = [
    sessionId,
    opts.after ?? 0,
    opts.before ?? Number.MAX_SAFE_INTEGER,
  ];
  if (kinds.length > 0) {
    conds.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
    params.push(...kinds);
  }
  params.push(limit + 1);
  const rows = db
    .prepare(`SELECT * FROM session_messages WHERE ${conds.join(' AND ')} ORDER BY id LIMIT ?`)
    .all(...params) as MessageRow[];
  const page = rows.slice(0, limit);
  const result: ListMessagesResult = {
    messages: page.map((r) => toStored(r, false)),
    contentState: contentStateOf(db, sessionId),
  };
  const last = page[page.length - 1];
  if (rows.length > limit && last !== undefined) result.next = last.id;
  return result;
}

/** One message including `detail`, re-scrubbed on the way out. Null when absent. */
export function getMessage(
  db: Database.Database,
  sessionId: string,
  messageId: number,
): StoredMessage | null {
  const row = db
    .prepare('SELECT * FROM session_messages WHERE session_id = ? AND id = ?')
    .get(sessionId, messageId) as MessageRow | undefined;
  return row === undefined ? null : toStored(row, true);
}

/**
 * Builds a safe FTS5 MATCH expression: whitespace-split terms (max 8, input max 200 chars), each
 * quoted with embedded quotes doubled, implicit AND, prefix `*` on the last term when it has 3+
 * characters. Returns null for an empty query. No operator is ever passed through.
 */
export function sanitizeSearchQuery(input: string): string | null {
  const terms = input
    .trim()
    .slice(0, MAX_SEARCH_CHARS)
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, MAX_SEARCH_TERMS);
  if (terms.length === 0) return null;
  const quoted = terms.map((t) => `"${t.replace(/"/g, '""')}"`);
  const lastIdx = quoted.length - 1;
  const last = terms[lastIdx] ?? '';
  if (last.length >= 3) quoted[lastIdx] = `${quoted[lastIdx]}*`;
  return quoted.join(' ');
}

/**
 * Full-text search grouped to sessions: top 500 message hits by bm25 (ties by newest), best hit
 * per session, filtered by machine/project/date, paged 20 at a time up to 10 pages. Snippet marks
 * matches with \u0002 and \u0003. Returns null for an empty or invalid query.
 */
export function searchMessages(
  db: Database.Database,
  query: string,
  filters: SearchFilters = {},
): SearchHit[] | null {
  const match = sanitizeSearchQuery(query);
  if (match === null) return null;
  const page = Math.min(Math.max(Math.trunc(filters.page ?? 0), 0), SEARCH_MAX_PAGES - 1);
  try {
    const rows = db
      .prepare(
        `WITH hits AS (
           SELECT m.id AS id, m.session_id AS session_id, m.ts AS ts,
                  bm25(session_messages_fts) AS rank,
                  snippet(session_messages_fts, 0, char(2), char(3), '…', 12) AS snip
           FROM session_messages_fts
           JOIN session_messages m ON m.id = session_messages_fts.rowid
           WHERE session_messages_fts MATCH @match
           ORDER BY rank, m.ts DESC
           LIMIT @cap
         )
         SELECT h.session_id AS session_id, MIN(h.rank) AS score, h.id AS seq, h.snip AS snip
         FROM hits h JOIN sessions s ON s.id = h.session_id
         WHERE (@machine IS NULL OR s.machine_id = @machine)
           AND (@project IS NULL OR s.project_id = @project)
           AND (@from IS NULL OR h.ts >= @from)
           AND (@to IS NULL OR h.ts <= @to)
         GROUP BY h.session_id
         ORDER BY score
         LIMIT @size OFFSET @offset`,
      )
      .all({
        match,
        cap: SEARCH_HIT_CAP,
        machine: filters.machine ?? null,
        project: filters.project ?? null,
        from: filters.from ?? null,
        to: filters.to ?? null,
        size: SEARCH_PAGE_SIZE,
        offset: page * SEARCH_PAGE_SIZE,
      }) as Array<{ session_id: string; score: number; seq: number; snip: string }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      score: r.score,
      hit: { seq: r.seq, snippet: r.snip },
    }));
  } catch {
    return null;
  }
}

/** Deletes a session's stored content and marks it pruned. Offsets stay, so it is not pulled again. */
export function forgetContent(db: Database.Database, sessionId: string): number {
  let removed = 0;
  const tx = db.transaction((): void => {
    removed = db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(sessionId).changes;
    db.prepare("UPDATE sessions SET content_state = 'pruned', content_bytes = 0 WHERE id = ?").run(
      sessionId,
    );
  });
  tx();
  return removed;
}

/** Runs the FTS5 external-content integrity check; throws when the index disagrees with the table. */
export function checkContentIndex(db: Database.Database): void {
  db.exec("INSERT INTO session_messages_fts (session_messages_fts, rank) VALUES ('integrity-check', 1)");
}
