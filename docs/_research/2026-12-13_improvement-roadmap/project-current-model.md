# claudeHQ: current model around directories / repos / projects

Repo: /home/lasswellt/Projects/claudeHQ (read-only survey, 2026-12-13, main @ 93102c1).
Paths below are relative to the repo root unless absolute.

## 0. Headline

- There is NO "project" entity anywhere: no table, no Zod type, no route, no page, no nav item.
- The word "project" exists only as (a) the agent's single per-machine **project root** (`defaultCwd`), (b) Claude Code's
  `~/.claude/projects/<slug>` transcript folders, which the agent only scans by session id.
- A session is tied to a place only by a free-text `sessions.cwd` string plus `machine_id`. There is no FK from a session
  to a repo. The only path session -> repo is `sessions.job_id -> jobs.repo_id`, which exists only for container jobs.
- `repos` is a GitHub-URL registry for the container/job "workforce" feature. It has no local path, so it cannot
  answer "where does this repo live on machine X".
- `workspaces` (repo_id, machine_id, path, branch) is the only table that maps a repo to a per-machine path, but it is
  written only by job creation with a synthetic path `/workspaces/<jobId>`; its page is a stub.

## 1. Where a cwd is typed by hand

| Place                                            | File:line                                                                                                                                                                                                      | Sends to                                                                                                                                 | Validation              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| "New background session" dialog (the screenshot) | packages/dashboard/app/pages/sessions/index.vue:63-109 (state, `cwdRule` :70, `canStart` :72, `startSession` :85), template :213-247 (`label="Working directory"` :230, placeholder `/home/user/project` :231) | store `startBgSession(machineId,{prompt,cwd})` packages/dashboard/app/stores/sessions.ts:149-159 -> `POST /api/machines/:id/bg-sessions` | client: starts with `/` |
| Legacy "New Session" modal (PTY sessions)        | packages/dashboard/app/components/session/NewSessionModal.vue:24, :87-92; used by pages/index.vue:194 and pages/machines/[id].vue:130                                                                          | `POST /api/sessions` {machineId, prompt, cwd, tags}                                                                                      | none client-side        |
| Queue "Add Queue Task"                           | packages/dashboard/app/pages/queues/index.vue:36-43, :156                                                                                                                                                      | `POST /api/queues/:machineId` {prompt,cwd}                                                                                               | non-empty               |
| "New Scheduled Task"                             | packages/dashboard/app/pages/scheduled-tasks/index.vue:46-58, :162                                                                                                                                             | `POST /api/scheduled-tasks` {name,cronExpression,prompt,cwd} (UI never sends machineId/repoId)                                           | non-empty               |
| Templates                                        | API only: packages/hub/src/routes/templates.ts:25 (`cwd` optional), :75-98 launch returns resolved `{prompt,cwd,machineId,...}`; no dashboard page uses templates                                              | -                                                                                                                                        | -                       |
| Help text                                        | packages/dashboard/app/pages/help/index.vue:33, :132 tells the user to "enter a prompt and working directory"                                                                                                  | -                                                                                                                                        | -                       |

Not typed (repo-driven instead): Jobs (`repoId`), Batch jobs (repo multi-select or tags, pages/jobs/batch.vue:23-94),
Spawn Agent (repo dropdown or Git URL, pages/agents/index.vue:57-76, :273-293).

In both session dialogs Machine is not preselected and there is no directory suggestion; the agent's `defaultCwd` is not
exposed to the hub or dashboard (see section 3). Already noted in docs/\_research/2026-11-28_full-review.md:99 and :224
("Offer a project picker listing ~/Projects/\* with recent directories first").

### Hub side of the bg dialog

- `bgStartBody` packages/hub/src/routes/sessions.ts:321-327: `{prompt, cwd}`; cwd absolute and no `..`.
- `POST /api/machines/:id/bg-sessions` sessions.ts:355-422: forwards `hub:bg:start {requestId,prompt,cwd}`, waits 30 s for
  `agent:bg:started` (201 with sessionId) / `agent:bg:error` (502) / timeout (202 pending). No DB write here; the row is
  created later by the agent's `agent:bgsessions` sync.
- Protocol: `hubBgStartSchema` packages/shared/src/protocol.ts:261-266; `agentBgStartedSchema` :225-232.
- Agent: `handleBgStart` packages/agent/src/daemon.ts:861-880 rejects when `defaultCwd` is unset or cwd is outside it
  (`isWithinRoot`, packages/agent/src/attach-pool.ts:37), then `startBackgroundSession` packages/agent/src/agent-view.ts:127-146
  runs `claude --bg -- <prompt>` with `cwd`.
- PTY path: `createSessionBody` sessions.ts:39-46, `POST /api/sessions` :135-218 inserts a row and sends `hub:session:start`;
  agent `handleSessionStart` daemon.ts:621-641 applies the same root check (`msg.cwd || root || process.cwd()`).

## 2. DB schema (packages/hub/src/migrations, dal.ts)

### sessions

- 002*sessions.sql:2-19: `id, machine_id REFERENCES machines(id), prompt, cwd TEXT NOT NULL, flags, status, pid, exit_code,
  claude_session_id, parent_session_id, started_at, ended_at, last_activity_at, recording*\*, created_at`.
- 005_enhanced_schema.sql: `tags` (JSON array), timeout/max cost.
- 007_workforce.sql (last line): `job_id TEXT REFERENCES jobs(id)` -- the only link towards a repo.
- 019_agent_view_sessions.sql: `source ('hub'|'agent_view'), kind, display_name, agent_status, attachable`.
- 022_session_facts.sql:2-8: `branch, head_sha, diff_files, diff_insertions, diff_deletions, outcome_summary, reviewed_at`.
- 023_attach_target.sql: `sessions.tmux_target` (JSON), `machines.ssh_host`.
- No `repo_id`, no `project_id`, no repo root, no remote URL column. Indexes are on machine/status/parent only.
- DAL: insert packages/hub/src/dal.ts:46-49; agent-view upsert :113-141 (cwd overwritten on every sync); hook-created
  session :239-243; machine move :244-266 (`moveHookSessionStmt` rewrites machine_id and cwd, comment cites chq-hop);
  facts update :52-60 / :386-403; row parser :641-670. `dal.listSessions` filters: machineId, status, tag, limit, offset
  (routes/sessions.ts:105-126) -- no cwd/repo filter.
- Shared type: `sessionRecordSchema` packages/shared/src/types.ts:16-55 (cwd :20, branch :44, pr_url :50 joined from jobs).

### repos (007_workforce.sql:2-22)

`id, url UNIQUE NOT NULL, name, owner, default_branch, auth_method, auth_credential_ref, preferred_machine_id,
dependency_manager, node_version, setup_commands, pre_flight_commands, post_flight_commands, env_vars, tags,
last_synced_at, created_at`; +`poll_failures` (017). No local path. Shared type `repoRecordSchema`
packages/shared/src/workforce.ts:5-24. Routes packages/hub/src/routes/repos.ts:28-131 (list, detail with last 10 jobs +
workspaces :32-40, create, update, delete, `/api/repos/import` parses a GitHub URL :116-131).

### workspaces (007_workforce.sql:25-42; +idle_since in 016)

`id, repo_id FK, machine_id FK, path, branch, is_worktree, status, job_id, disk_usage_bytes, deps_installed_at,
last_used_at, created_at, expires_at`. Written only at job creation with `/workspaces/<jobId>`
(packages/hub/src/routes/jobs.ts:33-36, :113). TTL sweeper in hub/src/workforce/workspace-ttl.ts. No list endpoint;
only `GET /api/repos/:id` returns them.

### jobs (007_workforce.sql:45-76)

`repo_id NOT NULL FK, workspace_id FK, machine_id, title, prompt, branch, branch_created, status, pr_number, pr_url,
github_issue_number, cost_usd, ...`; `batch_id` added in 016. Create: routes/jobs.ts:69-157 (needs repoId; machine =
body.machineId or repo.preferred_machine_id; sends `hub:container:create` with repoUrl/branch). List filter by
`repoId` :45-52.

### Other tables that carry cwd / repo

- queue: `cwd TEXT NOT NULL`, per machine (003_queues_notifications.sql:1-10); route queues.ts:30-46.
- templates: `cwd TEXT`, `machine_id` (005_enhanced_schema.sql:21-35).
- scheduled_tasks: `cwd TEXT NOT NULL, machine_id, repo_id REFERENCES repos(id)` (009_workforce_intelligence.sql:29-45);
  route scheduled-tasks.ts:13, :34, :50. NOTE: `startCronRunner` (packages/hub/src/cron.ts:60) is never called anywhere
  in hub/src, so scheduled tasks are stored but never fired.
- pull_requests: `repo_id NOT NULL FK` (008_github.sql:21).
- spawned_agents: `repo_id FK, repo_url, branch, worktree_path` (010_spawned_agents.sql).
- attention_items: session_id + machine_id only (hub/src/attention/store.ts:14).
- session_costs: keyed by session_id (009_workforce_intelligence.sql:2).
- machines: `id, display_name, last_seen, status, max_sessions, meta, ssh_host` -- no project root column.

## 3. What the agent knows per session

- `claude agents --json --all` gives per session: `pid, cwd, kind, startedAt, sessionId, name, state, status`
  (schema packages/agent/src/agent-view.ts:13-30). Synced every poll as `agent:bgsessions` with
  `{sessionId, kind, status, name, cwd, startedAt, pid, attachable, state, waitingFor, tmux}`
  (packages/agent/src/daemon.ts:714-790; schema `agentViewSessionSchema` packages/shared/src/protocol.ts ~190-215).
  Bare tmux panes inside the root are also reported as `kind:'terminal'` with `pane.cwd` (daemon.ts:756-778).
- Git facts: packages/agent/src/session-facts.ts:36-43 reads only `symbolic-ref --short HEAD` (branch) and
  `rev-parse HEAD` (sha) in the session cwd; :46-54 end diff vs start sha. Sent as `agent:session:facts
{sessionId, branch, headSha, diff}` (protocol.ts:414-427; daemon.ts:691-710, :746-755).
  NOT collected: repo top-level (`rev-parse --show-toplevel`), `origin` remote URL, worktree membership. No function in
  packages/agent/src/git-ops.ts reads a remote URL.
- `~/.claude/projects/<slug>`: the agent reads it only to find one session's transcript --
  `findTranscriptFile` packages/agent/src/transcript.ts:25-43 loops over every project dir looking for `<sessionId>.jsonl`;
  the slug itself is discarded. The hub has a filesystem scanner that does keep `projectSlug`
  (packages/hub/src/services/agent-sdk-client.ts:34-35, :63, :118-175) behind `GET /api/sessions/discover`
  (packages/hub/src/routes/session-discovery.ts:23-45), but it scans the HUB host's `~/.claude/projects`, not the agents',
  and no dashboard page calls it.
- Hooks also deliver cwd: packages/hub/src/routes/hooks.ts:51-52 -> `dal.ensureHookSession(sessionId, machineId, cwd)`.
- Per-machine project root: `agentConfigSchema.defaultCwd` packages/shared/src/config.ts:12 (README.md:442: "Project root.
  Background sessions may only start in a cwd under it"). Set by scripts/install-agent.sh:37 (`--project-root`, default
  `$HOME/Projects`), written to config :126-128. Enforced at daemon.ts:627-630, :756-760, :862-866, :1031-1033, :1070-1073
  and rehost.ts:128. It is NOT in `agent:register` (protocol.ts:37-44: machineId, version, maxSessions, os, sshHost) or the
  heartbeat, so the hub cannot list or validate project directories. There is no "list directories" message in the protocol.

## 4. Pages and how they group / filter

Nav (packages/dashboard/app/layouts/default.vue:36-50): Inbox, Review, Overview, Jobs, Repos, Pull Requests, Sessions,
Machines, Agents, Queue, Scheduled, Approvals, Costs, Settings, Help. `/workspaces` exists as a page but is not in nav.

| Page                                                 | Grouping / filter today                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions (pages/sessions/index.vue)                  | tabs Active/Waiting/Running/Finished/All (:50-56); filters: tags (store), machine (:125-127), text search over prompt/id/machine/display_name (:128-137, cwd not searched). No directory or repo grouping. Row subtitle = `machine / branch`, falling back to `detached <sha>` then cwd (components/console/SessionRow.vue:53-61). |
| Session detail (pages/sessions/[id].vue:399-401)     | shows raw `session.cwd`; FactsPanel shows branch/diff/outcome/PR (components/console/FactsPanel.vue:5-16).                                                                                                                                                                                                                         |
| Inbox (pages/inbox/index.vue:286, :300)              | rows show machineId (+summary); focus card meta = `machineId / cwd` (components/console/InboxFocusCard.vue:71-73). `/api/attention` joins `s.cwd` (hub/src/routes/attention.ts:110, :162). No grouping.                                                                                                                            |
| Review (pages/review/index.vue:88)                   | `machine_id / relative time`. No grouping.                                                                                                                                                                                                                                                                                         |
| Overview (pages/index.vue)                           | machine cards + recent sessions table with Machine column (:168).                                                                                                                                                                                                                                                                  |
| Machines/[id]                                        | sessions filtered by machine_id (:19-21).                                                                                                                                                                                                                                                                                          |
| Repos (pages/repos/index.vue)                        | card grid from `/api/repos`; "Add Repo" by Git URL (:31-48, :100-108). Cards link to `/repos/<id>` (:75) but no such page exists (pages/repos has only index.vue).                                                                                                                                                                 |
| Workspaces (pages/workspaces/index.vue:9-15, :32-34) | stub: never fetches, always shows the info alert.                                                                                                                                                                                                                                                                                  |
| Jobs (pages/jobs/index.vue, batch.vue)               | list of jobs with Machine column; batch creation selects repos or repo tags.                                                                                                                                                                                                                                                       |
| Agents (pages/agents/index.vue)                      | spawned containers per repo URL + branch.                                                                                                                                                                                                                                                                                          |
| PRs (pages/prs/index.vue:9)                          | rows carry repo_id.                                                                                                                                                                                                                                                                                                                |
| Costs (pages/costs/index.vue:16, :33, :127-128)      | "by repo" and "by machine". `costByRepoStmt` (hub/src/routes/costs.ts:19-27) joins repos -> jobs -> sessions(job_id) -> session_costs, so bg / agent-view sessions (job_id NULL) never count towards any repo; only by-machine sees them (:28-35).                                                                                 |
| Queue, Scheduled                                     | per machine / flat list, cwd shown as text (queues/index.vue:136).                                                                                                                                                                                                                                                                 |

## 5. Machine-specific paths

- scripts/chq-hop.sh assumes IDENTICAL absolute paths on both machines ("another machine with the same paths", :11). It
  takes the cwd from the transcript (:90-103), clones/fetches the repo at the same `$TOP`/`$CWD` on the target (:118-135),
  rsyncs the transcript into the same `~/.claude/projects/<slug>` dir (`PROJ_DIR="$(dirname "$JSONL")"` :69, :182-188),
  marks `projects[CWD].hasTrustDialogAccepted` in the target's `~/.claude.json` (:201-205) and launches
  `tmux -L chq new-session -c $CWD -- claude --resume <id>` (:213). No path translation exists.
- Slug encoding: `sed 's/[^A-Za-z0-9]/-/g'` of the cwd (docs/\_research/2026-12-13_move-sessions-to-devbox.md:237), e.g.
  `/home/lasswellt/Projects/claudeHQ` -> `-home-lasswellt-Projects-claudeHQ`. So a Claude transcript is bound to an
  absolute path; a different path on another machine means `--resume` would not find it.
- Current fleet (same doc :54-55): laptop and devbox both use user `lasswellt`, home `/home/lasswellt`, agent `defaultCwd`
  `/home/lasswellt/Projects`; devbox has only some of the repos checked out (`claudeHQ, membrik, chq-smoke` at the time).
- Hub follows a moved session by id: dal.ts:244-266 updates `machine_id` and cwd when a hook arrives from a new machine.
- Worktrees: sibling dirs such as `~/Projects/membrik-worktrees/slotN` (same doc :72, :193) are separate cwds of the same
  repo; a path-only "project = directory" rule would split them, while a git-remote rule would merge them.
- Container jobs use synthetic paths (`/workspaces/<jobId>`, `CHQ_AGENT_DEFAULT_CWD=/workspace` in
  hub/src/container-orchestrator.ts:155) that never match a host path.

## 6. Gaps a project-centred model has to close

1. No entity to hang things on: add a project (name, optional git remote / repo link) and a per-machine location
   (machine_id, path) -- `workspaces` has the right shape but is job-only today.
2. Sessions need a project key. Inputs available today: `(machine_id, cwd)` for every session, `branch/head_sha` facts.
   Missing from the agent: repo top-level and origin URL (one extra `git rev-parse --show-toplevel` /
   `git remote get-url origin` in session-facts.ts would give a machine-independent identity and fold worktrees in).
3. The hub cannot enumerate directories under a machine's project root: `defaultCwd` is not reported and there is no
   directory-listing message. A picker can be built today only from distinct `sessions.cwd` history per machine.
4. Every creation surface takes raw cwd: bg dialog, NewSessionModal, queue, scheduled tasks, templates (section 1), and
   the wire messages `hub:bg:start`, `hub:session:start`, `hub:session:resume` carry cwd (protocol.ts:261-266, :466-480).
5. List/aggregate endpoints have no project dimension: `/api/sessions` (machine/status/tag only), `/api/attention`,
   `/api/review`, `/api/costs/by-repo` (job-only join).
6. Dead ends to tidy or reuse: `/repos/<id>` link with no page, stub Workspaces page, unwired cron runner,
   `/api/sessions/discover` scanning the hub host.
