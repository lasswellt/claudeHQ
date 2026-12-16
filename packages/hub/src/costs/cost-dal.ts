import type Database from 'better-sqlite3';
import type { HistorySummary } from '@chq/shared';

export interface OtelDelta {
  claudeSessionId: string;
  machineId?: string;
  model?: string;
  /** Which OTel metric/series this point is (e.g. 'cost', 'input'); part of the dedupe key. */
  metric?: string;
  /** OTLP int64 nanosecond strings; the dedupe key with the session, model and metric. */
  startNs: string;
  endNs: string;
  /** Epoch seconds the spend was incurred. */
  incurredAt: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface LiveSpendFilter {
  machineId?: string;
  claudeSessionId?: string;
}

interface LedgerRow {
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** Resolve a claude session id (or row id) to sessions.id, or null when the row does not exist yet. */
function resolveSessionRowId(db: Database.Database, claudeId: string): string | null {
  const row = db
    .prepare('SELECT id FROM sessions WHERE id = ? OR claude_session_id = ? LIMIT 1')
    .get(claudeId, claudeId) as { id: string } | undefined;
  return row?.id ?? null;
}

function transcriptRows(summary: HistorySummary): LedgerRow[] {
  if (summary.modelCosts && summary.modelCosts.length > 0) {
    return summary.modelCosts.map((m) => ({ ...m }));
  }
  return [
    {
      model: summary.model ?? 'unknown',
      costUsd: summary.costUsd ?? 0,
      inputTokens: summary.inputTokens ?? 0,
      outputTokens: summary.outputTokens ?? 0,
      cacheReadTokens: summary.cacheReadTokens ?? 0,
      cacheCreationTokens: summary.cacheCreationTokens ?? 0,
    },
  ];
}

/**
 * Record a transcript-derived cost total. Replaces the session's transcript ledger rows and
 * upserts the session_costs rollup (source='transcript', final). The spend is stamped with the
 * session's own last-message time and is never counted by liveSpendSince.
 * @returns false when the summary carries no cost or tokens.
 */
export function recordTranscriptCost(
  db: Database.Database,
  sessionRowId: string,
  claudeId: string,
  machineId: string | undefined,
  summary: HistorySummary,
): boolean {
  const hasData =
    summary.costUsd !== undefined ||
    summary.inputTokens !== undefined ||
    summary.outputTokens !== undefined ||
    (summary.modelCosts?.length ?? 0) > 0;
  if (!hasData) return false;

  const rows = transcriptRows(summary);
  const incurredAt = Math.floor(summary.lastMessageAt ?? Date.now() / 1000);
  const top = rows.reduce((a, b) => (b.costUsd > a.costUsd ? b : a), rows[0]!);
  const sum = (f: (r: LedgerRow) => number): number => rows.reduce((n, r) => n + f(r), 0);

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM cost_ledger WHERE source = 'transcript' AND claude_session_id = ?").run(
      claudeId,
    );
    const ins = db.prepare(
      `INSERT INTO cost_ledger
         (claude_session_id, machine_id, model, source, metric, incurred_at, cost_usd,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES (?, ?, ?, 'transcript', 'cost', ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of rows) {
      ins.run(
        claudeId,
        machineId ?? null,
        r.model,
        incurredAt,
        r.costUsd,
        r.inputTokens,
        r.outputTokens,
        r.cacheReadTokens,
        r.cacheCreationTokens,
      );
    }
    db.prepare(
      `INSERT INTO session_costs
         (session_id, model, input_tokens, output_tokens, thinking_tokens, cache_read_tokens,
          cache_write_tokens, cost_usd, num_turns, source, incurred_at, models)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'transcript', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         model = excluded.model, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, thinking_tokens = excluded.thinking_tokens,
         cache_read_tokens = excluded.cache_read_tokens,
         cache_write_tokens = excluded.cache_write_tokens, cost_usd = excluded.cost_usd,
         num_turns = excluded.num_turns, source = 'transcript',
         incurred_at = excluded.incurred_at, models = excluded.models`,
    ).run(
      sessionRowId,
      top.model,
      sum((r) => r.inputTokens),
      sum((r) => r.outputTokens),
      summary.thinkingTokens ?? 0,
      sum((r) => r.cacheReadTokens),
      sum((r) => r.cacheCreationTokens),
      summary.costUsd ?? sum((r) => r.costUsd),
      summary.turnCount,
      incurredAt,
      JSON.stringify(rows),
    );
  });
  tx();
  return true;
}

/**
 * Record one live OTel delta. Idempotent on (session, model, metric, interval). Adds to the
 * session_costs rollup unless the rollup is already final (source='transcript'); a delta whose
 * session row does not exist yet stays in the ledger only.
 * @returns false when the delta was a duplicate.
 */
export function recordOtelDelta(db: Database.Database, d: OtelDelta): boolean {
  const model = d.model ?? 'unknown';
  const cost = d.costUsd ?? 0;
  const input = d.inputTokens ?? 0;
  const output = d.outputTokens ?? 0;
  const cacheRead = d.cacheReadTokens ?? 0;
  const cacheCreation = d.cacheCreationTokens ?? 0;

  let inserted = false;
  const tx = db.transaction(() => {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO cost_ledger
           (claude_session_id, machine_id, model, source, metric, start_ns, end_ns, incurred_at,
            cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
         VALUES (?, ?, ?, 'otel', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.claudeSessionId,
        d.machineId ?? null,
        model,
        d.metric ?? 'cost',
        d.startNs,
        d.endNs,
        Math.floor(d.incurredAt),
        cost,
        input,
        output,
        cacheRead,
        cacheCreation,
      );
    if (res.changes === 0) return;
    inserted = true;

    const rowId = resolveSessionRowId(db, d.claudeSessionId);
    if (!rowId) return;
    db.prepare(
      `INSERT INTO session_costs
         (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_usd, source, incurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'otel', ?)
       ON CONFLICT(session_id) DO UPDATE SET
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
         cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
         cost_usd = cost_usd + excluded.cost_usd,
         incurred_at = MAX(COALESCE(incurred_at, 0), excluded.incurred_at)
       WHERE source != 'transcript'`,
    ).run(rowId, model, input, output, cacheRead, cacheCreation, cost, Math.floor(d.incurredAt));
  });
  tx();
  return inserted;
}

/** Sum live (OTel) spend incurred at or after `since` (epoch s). Transcript cost is never counted. */
export function liveSpendSince(
  db: Database.Database,
  since: number,
  filter: LiveSpendFilter = {},
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger
       WHERE source = 'otel' AND incurred_at >= ?
         AND (? IS NULL OR machine_id = ?)
         AND (? IS NULL OR claude_session_id = ?)`,
    )
    .get(
      since,
      filter.machineId ?? null,
      filter.machineId ?? null,
      filter.claudeSessionId ?? null,
      filter.claudeSessionId ?? null,
    ) as { total: number };
  return row.total;
}
