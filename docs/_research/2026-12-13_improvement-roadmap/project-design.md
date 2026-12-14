# Project-centric claudeHQ: design

Repo: `/home/lasswellt/Projects/claudeHQ`.

## Checked in code

- **Wrap `repos`, do not merge it.** Migrations run in a transaction with `foreign_keys = ON` (`packages/hub/src/db.ts:17,55`), so `repos.url NOT NULL UNIQUE` cannot be dropped safely while five tables reference `repos`.
- **Additive protocol changes are safe; new types are not.** Both sides `parse` a discriminated union and drop what fails (`hub/src/ws/agent-handler.ts:79,162`, `agent/src/ws-client.ts:83-86`). Extra optional fields are stripped; an unknown `type` is lost.
- **The agent must resolve the project.** `syncBgSessions` reports sessions whatever their cwd (`agent/src/daemon.ts:718`), including `/tmp` worktrees, which a hub-side prefix match misses.
- **Not verified:** whether `claude --bg` accepts `--worktree`, `--model` and `--permission-mode` (the `extraArgs` slot exists, `agent/src/agent-view.ts:127`).

## 1. Entity model

| Entity              | Shape                                                                                                                                                                       | Notes                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `projects`          | `id` (UUID), `key` UNIQUE, `name`, `remote_url`, `default_branch`, `default_machine_id`, `default_model`, `default_permission_mode`, `default_worktree`, `pinned`, `hidden` | New table. Launch defaults live here.                                                                               |
| `project_aliases` | `key` -> `project_id` | Old keys after rename or merge. |
| `project_locations` | PK `(machine_id, path)`, `project_id`, `kind` (`main`/`worktree`), `branch`, `is_git`, `trusted`, `last_used_at`, `prompt_count_30d`, `last_seen_at`, `missing_since`       | Written from agent snapshots. Worktrees are `kind='worktree'` rows, so sibling worktrees match by prefix. |
| `repos` | gains `project_id` | Stays the container-job registry, shown as a "Container settings" tab. `workspaces` is unchanged (job-only); delete its stub page. |
| `sessions` | gains `project_id`, `project_source` (`auto`/`manual`) | `queue`, `scheduled_tasks`, `templates` also gain `project_id`. |

**Identity key** (computed on the agent, from the main checkout via `git rev-parse --git-common-dir`):

1. `git:<host>/<owner>/<repo>`: normalised, lowercased, credential-free `remote.origin.url`.
2. `root:<root-commit-sha>`: git with no remote.
3. `path:<machineId>:<abs path>`: non-git folder, machine-local until merged.

**Session -> project**, first rule that applies:

1. `manual` assignment is never overwritten.
2. Started from the dashboard: the hub knows `projectId`.
3. `projectKey` reported by the agent on each synced session.
4. `job_id -> jobs.repo_id -> repos.project_id`.
5. Longest `project_locations.path` prefix of `(machine_id, cwd)`.
6. Otherwise `NULL`: the **No project** bucket, a first-class filter with "Move to project".

## 2. Discovery and registration

**Sources, merged on the agent:**

- Scan `defaultCwd` one level deep for git checkouts (multiple roots can come later).
- `~/.claude/history.jsonl` (`project` and `timestamp` only), `~/.claude.json` `projects` (path and trust flag only) and live session cwds, for ranking and non-git folders.
- Drop `$HOME`, temp dirs, missing paths and anything outside the roots; fold worktrees into their main checkout.

Everything discovered is listed; the user only pins, hides, renames or merges.

**Protocol additions** (`packages/shared/src/protocol.ts`):

| Message                                    | Fields                                                                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent:register` (extend)                  | `capabilities?: string[]` (`'projects'`), `projectRoots?: string[]`                                                                                                                                          |
| `agent:projects` (new)                     | `machineId`, `at`, `projects[]` (max 500): `key`, `name`, `path`, `isGit`, `remoteUrl?`, `defaultBranch?`, `currentBranch?`, `trusted?`, `lastUsedAt?`, `promptCount30d?`, `worktrees[]` (`path`, `branch?`) |
| `hub:projects:refresh` (new)               | `requestId?`; sent only to agents with the capability                                                                                                                                                        |
| `agentViewSessionSchema` (extend)          | `projectKey?`, `repoRoot?` (cached per cwd on the agent)                                                                                                                                                     |
| `hub:bg:start` (extend)                    | `projectId?`, `worktree?`; `cwd` stays required and is resolved by the hub                                                                                                                                   |
| `projects:updated` (new, hub -> dashboard) | `machineId`                                                                                                                                                                                                  |

**Cadence:** on connect, every 5 minutes, on `hub:projects:refresh` (dialog open, debounced 30 s), and when the session sync meets an unknown key. Send only when the snapshot changes. A location missing from a snapshot gets `missing_since`, not deleted.

## 3. UX

**New session dialog** (one component for background, PTY, queue and scheduled):

1. **Project**: searchable list, first field, autofocused. Order: pinned, live, recent. Rows show name, `owner/repo`, machines and waiting count.
2. **Machine**: preselected (last used, else `default_machine_id`, else the only online location); hidden when there is one choice. Offline or untrusted locations are disabled with the reason.
3. **Prompt.**
4. **Options** (collapsed): branch or worktree, model, permission mode, "save as default".
5. **Other folder...**: a path field limited to the machine's roots; the session joins a project if the path resolves, else No project.

**Navigation:**

- **Projects** becomes the first nav item; **Workspaces** goes now, **Repos** once the project home exists.
- An app-bar project switcher sets a global scope (`?project=<id|none>`, held in a `projects` Pinia store) that every list page honours.
- **Project home** `/projects/:id`: Waiting, Sessions, Review, PRs, Costs, Schedule, Settings (locations per machine, defaults, container settings).

**Other pages:**

- **Sessions:** project filter, "Group by project" toggle, subtitle `project / branch · machine`.
- **Inbox:** project name replaces `machineId / cwd`.
- **Costs:** "by project" replaces "by repo"; background sessions now count.
- **Queue, Scheduled:** project column and filter; shared picker.

**Mobile:** full-screen dialog, 44px project rows; bottom nav swaps Machines for Projects; switcher becomes a sheet.

## 4. Migration

```sql
-- 025_projects.sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  remote_url TEXT, default_branch TEXT,
  default_machine_id TEXT REFERENCES machines(id),
  default_model TEXT, default_permission_mode TEXT,
  default_worktree INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE TABLE project_aliases (
  key TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id));
CREATE TABLE project_locations (
  machine_id TEXT NOT NULL REFERENCES machines(id), path TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL DEFAULT 'main', branch TEXT,
  is_git INTEGER NOT NULL DEFAULT 1, trusted INTEGER,
  last_used_at INTEGER, prompt_count_30d INTEGER,
  last_seen_at INTEGER NOT NULL, missing_since INTEGER,
  PRIMARY KEY (machine_id, path));
CREATE INDEX idx_project_locations_project ON project_locations(project_id);

-- 026_project_links.sql
ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id);
ALTER TABLE sessions ADD COLUMN project_source TEXT;
CREATE INDEX idx_sessions_project ON sessions(project_id, status);
ALTER TABLE repos ADD COLUMN project_id TEXT REFERENCES projects(id);
-- same nullable project_id on queue, scheduled_tasks, templates
```

**Backfill** runs in TypeScript (the runner executes only `.sql`). It is idempotent (`WHERE project_id IS NULL`), uses prepared statements in one transaction, and runs at startup and after each machine's first snapshot:

1. Each `repos` row: normalise `url`, upsert a project by key, set `repos.project_id`.
2. Job sessions: copy the project through `jobs.repo_id`.
3. Other sessions, longest prefix without `LIKE` (paths may contain `_` or `%`):
   `SELECT project_id FROM project_locations WHERE machine_id = ? AND (path = ? OR substr(?, 1, length(path) + 1) = path || '/') ORDER BY length(path) DESC LIMIT 1`
4. Anything unmatched stays in No project.

**Older agents:**

- Deploy the hub first; an old hub drops `agent:projects`.
- The hub always sends a resolved `cwd`, so old agents work unchanged.
- A machine without the `projects` capability gets picker entries from its `sessions.cwd` history, plus "Other folder...".
- `POST /api/machines/:id/bg-sessions` accepts exactly one of `projectId` or `cwd`.

## 5. Phased delivery

| Task                                                                                | Effort | Files                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1: picker from discovered projects**                                        |        |                                                                                                                                                               |
| 1.1 Protocol (`agent:projects`, refresh, capabilities) | S | `packages/shared/src/protocol.ts`, `types.ts` |
| 1.2 Agent discovery, key normalisation, ranking                                     | M      | new `packages/agent/src/project-discovery.ts`; `daemon.ts`, `ws-client.ts`                                                                                    |
| 1.3 Hub: migration 025, upsert, `GET /api/projects`, `projectId` on bg start        | M      | `hub/src/migrations/025_projects.sql`, `dal.ts`, new `routes/projects.ts`, `ws/agent-handler.ts`, `routes/sessions.ts:321-422`                                |
| 1.4 Dashboard: picker replaces the path field                                       | M      | new `stores/projects.ts`, `components/project/ProjectPicker.vue`; `pages/sessions/index.vue:63-109,213-247`, `stores/sessions.ts:149`, `pages/help/index.vue` |
| **Phase 2: project entity and filters**                                             |        |                                                                                                                                                               |
| 2.1 Migration 026, backfill, link on sync and hooks, `projectKey` on sessions       | M      | `026_project_links.sql`, new `hub/src/services/project-backfill.ts`, `dal.ts:113-141,239-266`, `agent/src/daemon.ts:714-790`                                  |
| 2.2 `?project=` on sessions, attention, review, queues, scheduled; costs by project | M      | `routes/sessions.ts:105`, `attention.ts`, `review.ts`, `queues.ts`, `scheduled-tasks.ts`, `costs.ts:19-27`                                                    |
| 2.3 Nav, switcher, `/projects` list, row labels, grouping                           | M      | `layouts/default.vue:36-52`, new `pages/projects/index.vue`, `console/SessionRow.vue`, `InboxFocusCard.vue`, `pages/costs/index.vue`                          |
| 2.4 Convert the other cwd forms                                                     | M      | `components/session/NewSessionModal.vue`, `pages/queues/index.vue`, `pages/scheduled-tasks/index.vue`, `routes/templates.ts`                                  |
| 2.5 Point Repos cards at the project; delete the Workspaces stub | S | `pages/repos/index.vue:75`, `pages/workspaces/index.vue` |
| **Phase 3: home, defaults, worktrees**                                              |        |                                                                                                                                                               |
| 3.1 Project home, absorbing Repos as "Container settings" | L | new `pages/projects/[id].vue`, `routes/projects.ts`, `pages/repos/index.vue` |
| 3.2 Defaults, last-used memory, pin, hide, merge, move session                      | M      | `routes/projects.ts`, `routes/sessions.ts`, picker                                                                                                            |
| 3.3 Worktree and branch on start                                                    | M      | `protocol.ts:261`, `agent/src/daemon.ts:861`, `agent-view.ts:127`                                                                                             |
| 3.4 Wire the cron runner so the Schedule tab is real                                | S      | `hub/src/cron.ts:60`, `server.ts`                                                                                                                             |

## 6. Open questions

1. **Is a project the git remote?** Recommended: yes. Worktrees and checkouts on every machine collapse into one project, forks stay separate, and non-git folders are per-machine until merged.
2. **What gets listed?** Recommended: every git checkout under the roots, ranked by recency, plus non-git folders with Claude history. The agent then reads paths and timestamps from `~/.claude.json` and `history.jsonl`, never prompt text.
3. **Keep a typed-path escape hatch?** Recommended: yes, collapsed under "Other folder...", limited to the roots.
4. **Do Repos and Machines leave the main nav?** Recommended: Repos folds into the project home in Phase 3; Machines stays on desktop and gives its mobile bottom-nav slot to Projects.
5. **Start a project on a machine with no checkout?** Recommended: not yet. The picker offers only machines that have it; clone-on-demand comes later.
