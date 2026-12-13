-- One-off repairs: sessions that returned to running keep a stale 'ended' attention state, and
-- finished sessions were never given an end time.
UPDATE sessions SET attention_state = NULL WHERE status = 'running' AND attention_state = 'ended';

-- Backfilled rows are marked reviewed so the Review page is not flooded with old sessions.
UPDATE sessions SET
  ended_at = COALESCE(last_activity_at, started_at, created_at),
  reviewed_at = COALESCE(reviewed_at, COALESCE(last_activity_at, started_at, created_at))
WHERE status IN ('completed', 'failed', 'cancelled') AND ended_at IS NULL;
