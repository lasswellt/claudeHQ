-- Session history index: summaries of past Claude Code transcripts reported by agents.
-- The project link column is owned by the project thread (Wave 3) and is deliberately not added here.
ALTER TABLE sessions ADD COLUMN title TEXT;
ALTER TABLE sessions ADD COLUMN first_prompt TEXT;
ALTER TABLE sessions ADD COLUMN last_prompt TEXT;
ALTER TABLE sessions ADD COLUMN model TEXT;
ALTER TABLE sessions ADD COLUMN entrypoint TEXT;
ALTER TABLE sessions ADD COLUMN cc_version TEXT;
ALTER TABLE sessions ADD COLUMN first_message_at INTEGER;
ALTER TABLE sessions ADD COLUMN last_message_at INTEGER;
ALTER TABLE sessions ADD COLUMN message_count INTEGER;
ALTER TABLE sessions ADD COLUMN turn_count INTEGER;
ALTER TABLE sessions ADD COLUMN compaction_count INTEGER;
ALTER TABLE sessions ADD COLUMN launch_cwd TEXT;
ALTER TABLE sessions ADD COLUMN lineage_via TEXT;
-- NULL = discovered live; 'scan' = indexed from a transcript. Lets lists tell the two apart.
ALTER TABLE sessions ADD COLUMN discovered_via TEXT;
-- Keyset sort key for the history list: (sort_at, id) is unique even when times tie.
ALTER TABLE sessions ADD COLUMN sort_at INTEGER;

UPDATE sessions SET sort_at = COALESCE(last_activity_at, started_at, created_at) WHERE sort_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_sort_at ON sessions(sort_at, id);

CREATE TABLE IF NOT EXISTS session_transcripts (
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'present',
  PRIMARY KEY (machine_id, session_id)
);
