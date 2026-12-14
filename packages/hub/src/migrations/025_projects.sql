-- Projects: a folder or repo that sessions belong to, plus where it lives on each machine.
-- A project can be known by several keys (git:, path:), see projects-dal.ts for the key-change rule.
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  remote_url TEXT,
  default_branch TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE project_keys (
  key TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  is_primary INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_project_keys_project ON project_keys(project_id);

CREATE TABLE project_locations (
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'main',
  branch TEXT,
  is_git INTEGER NOT NULL DEFAULT 1,
  trusted INTEGER,
  last_used_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  missing_since INTEGER,
  PRIMARY KEY (machine_id, path)
);
CREATE INDEX idx_project_locations_project ON project_locations(project_id);

-- Folders the agent scans for projects (JSON array of absolute paths); NULL on agents that do not report them.
ALTER TABLE machines ADD COLUMN project_roots TEXT;
