-- Sessions belong to a project: project_id links to projects(id); project_source records how.
-- NULL project_id = not assigned. project_source: 'auto' (matched by remote/path) or 'manual' (user choice).
ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id);
ALTER TABLE sessions ADD COLUMN project_source TEXT CHECK (project_source IN ('auto', 'manual'));
CREATE INDEX idx_sessions_project ON sessions(project_id, status);
