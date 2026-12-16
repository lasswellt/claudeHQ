-- Conversation content pulled from agents: stored messages with an external-content FTS5 index.
ALTER TABLE session_transcripts ADD COLUMN indexed_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_transcripts ADD COLUMN head_hash TEXT;
ALTER TABLE session_transcripts ADD COLUMN content_at INTEGER;
ALTER TABLE sessions ADD COLUMN content_state TEXT CHECK (content_state IN ('none', 'partial', 'indexed', 'pruned'));
ALTER TABLE sessions ADD COLUMN content_bytes INTEGER NOT NULL DEFAULT 0;

CREATE TABLE session_messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  line_offset INTEGER NOT NULL,
  block INTEGER NOT NULL,
  ts INTEGER,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  kind TEXT NOT NULL CHECK (kind IN ('prompt', 'text', 'tool_use', 'tool_result', 'compact', 'skipped')),
  tool_name TEXT,
  text TEXT NOT NULL DEFAULT '',
  detail TEXT,
  is_error INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0,
  orig_bytes INTEGER,
  UNIQUE (session_id, msg_key)
);

CREATE INDEX idx_session_messages_order ON session_messages(session_id, ts, line_offset, block);

CREATE VIRTUAL TABLE session_messages_fts USING fts5(
  text,
  content = 'session_messages',
  content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER session_messages_ai AFTER INSERT ON session_messages BEGIN
  INSERT INTO session_messages_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER session_messages_ad AFTER DELETE ON session_messages BEGIN
  INSERT INTO session_messages_fts (session_messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER session_messages_au AFTER UPDATE ON session_messages BEGIN
  INSERT INTO session_messages_fts (session_messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO session_messages_fts (rowid, text) VALUES (new.id, new.text);
END;
