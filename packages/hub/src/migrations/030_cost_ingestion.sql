-- Append-only cost ledger. No FK: OTel may arrive before the session row exists.
CREATE TABLE IF NOT EXISTS cost_ledger (
  id INTEGER PRIMARY KEY,
  claude_session_id TEXT NOT NULL,
  machine_id TEXT,
  model TEXT NOT NULL DEFAULT 'unknown',
  source TEXT NOT NULL CHECK (source IN ('otel', 'transcript')),
  metric TEXT NOT NULL DEFAULT 'cost',
  start_ns TEXT,
  end_ns TEXT,
  incurred_at INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  UNIQUE (claude_session_id, model, source, metric, start_ns, end_ns)
);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_budget ON cost_ledger(source, incurred_at);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_session ON cost_ledger(claude_session_id);

ALTER TABLE session_costs ADD COLUMN source TEXT NOT NULL DEFAULT 'otel';
ALTER TABLE session_costs ADD COLUMN incurred_at INTEGER;
ALTER TABLE session_costs ADD COLUMN models TEXT;
UPDATE session_costs SET incurred_at = created_at WHERE incurred_at IS NULL;
