# Project discovery on an agent machine — findings

Scope: how the claudeHQ agent can build a project list without the user typing a path, and what should identify a project across machines.
Evidence: code in `/home/lasswellt/Projects/claudeHQ` (read-only), this machine (`apoapsis`, Claude Code 2.1.346) inspected read-only, official docs at code.claude.com (fetched 2026-12-13).

## 0. Where the product stands today

- `packages/dashboard/app/components/session/NewSessionModal.vue` — Machine select + free-text `cwd` + prompt. Also `pages/sessions/index.vue`.
- `packages/shared/src/protocol.ts:261` `hubBgStartSchema` carries only `{requestId, prompt, cwd}` (absolute path). No project id anywhere in the protocol.
- `packages/agent/src/daemon.ts:861` `handleBgStart` rejects any cwd outside `config.defaultCwd` (`isWithinRoot`). The same root check gates session start (621), tmux pane exposure (756), rehost (1031), reply (1070).
- `packages/shared/src/config.ts:11` — agent config has a single optional `defaultCwd`. On this machine `~/.chq/config.json` sets `defaultCwd=/home/lasswellt/Projects`. So a de facto single scan root already exists and is already the security boundary.
- `sessions` table (migrations 002, 019, 022): `cwd TEXT NOT NULL`, `branch`, `head_sha`, `display_name`, `job_id` — no repo/project column. Costs, attention, inbox all hang off `session_id`; the only "project" label used anywhere is `basename(session.cwd)` (`packages/hub/src/attention/engine.ts:393`).
- The agent has no discovery code at all. `transcript.ts` only walks `~/.claude/projects/*/<sessionId>.jsonl` to find one transcript; `session-facts.ts` reads branch/HEAD for a cwd; `git-ops.ts` has clone/worktree/status helpers but nothing that reads `remote.origin.url`.

## 1. Claude Code's own records

### 1a. `~/.claude/projects/<slug>/`

- 24 dirs here. Slug = absolute path with every non-alphanumeric char replaced by `-`.
- **Lossy, do not decode.** Observed: `/home/lasswellt/Projects/lasswell.me` -> `-home-lasswellt-Projects-lasswell-me`; `frontend-membrik.com` -> `frontend-membrik-com`; `membrik-admin` vs a hypothetical `membrik/admin` would collide. `.`, `/`, `-`, `_` all become `-`.
- **The real path is inside the transcript.** Every message line in `<session>.jsonl` has `cwd` and `gitBranch` (plus `sessionId`, `timestamp`, `version`, `entrypoint`, `permissionMode`). Reading the first line that has `cwd` recovers the true path.
- cwd drifts within one transcript: the claudeHQ dir has lines with cwd `.../claudeHQ`, `.../claudeHQ/packages/dashboard/app`, `.../packages/agent/src`; the `-home-lasswellt` dir contains lines with cwd `/home/lasswellt/Projects/levz-status`. Take the first cwd (launch dir) or resolve each to a git toplevel.
- 7 of 24 dirs hold only `memory/` and no transcripts (transcripts aged out under `cleanupPeriodDays`, default 30 days). So this source is recency-biased and forgets.
- Junk entries exist: two scratchpad dirs under `/tmp/claude-1000/...`. Filter to paths under the scan root that still exist.
- Other contents: `memory/` (auto memory), `<session>/subagents|tool-results`, `bridge-pointer.json` (Remote Control).
- Docs: "Each project gets its own memory directory ... The `<project>` path is derived from the git repository, so all worktrees and subdirectories within the same repo share one auto memory directory. Outside a git repo, the project root is used instead." — https://code.claude.com/docs/en/memory . Transcripts, however, follow the session's working directory, including into worktrees — https://code.claude.com/docs/en/worktrees#transcript-location
- Docs also say `~/.claude/jobs/<id>/` is "not a stable interface"; use `claude agents --json` — https://code.claude.com/docs/en/agent-view

### 1b. `~/.claude.json`

- `projects` map: 24 entries keyed by **exact absolute path** (lossless, unlike the slugs). Per-project keys seen (names and types only):
  - trust/config: `hasTrustDialogAccepted` (bool, all 24), `allowedTools` (list), `mcpServers` (dict), `enabledMcpjsonServers`, `disabledMcpjsonServers`, `mcpContextUris`, `hasClaudeMdExternalIncludesApproved`, `hasClaudeMdExternalIncludesWarningShown`, `remoteControlSpawnMode` (`same-dir` | `worktree`), `activeWorktreeSession` (`originalCwd`, `worktreePath`, `worktreeName`, `worktreeBranch`, `sessionId`, ...)
  - last-session stats: `lastCost`, `lastSessionId`, `lastStartTime`, `lastDuration`, `lastAPIDuration`, `lastToolDuration`, `lastLinesAdded`, `lastLinesRemoved`, `lastTotalInputTokens`, `lastTotalOutputTokens`, `lastTotalCacheCreationInputTokens`, `lastTotalCacheReadInputTokens`, `lastTotalWebSearchRequests`, `lastModelUsage` (per model: tokens + `costUSD`), `lastSessionMetrics`, `lastVersionBase`, `lastGracefulShutdown`
  - misc: `exampleFiles`, `exampleFilesGeneratedAt`, `hasUnseenTeamArtifacts`
- `lastCost` is the **last session only**, not a running total; not usable for per-project cost.
- **`githubRepoPaths`** (top level): `{ "<owner>/<repo>" (lowercased): [abs paths] }` — 14 entries here. Claude Code already keeps a repo-slug -> local-checkouts map, which is exactly the shape a project registry needs. It shows the rename case: `lasswellt/brand-trivia -> /home/.../Projects/brand-jepordy`, `lasswellt/lasswell-me -> .../lasswell.me`, `lasswellt/claudehq -> .../claudeHQ`.
- `hasTrustDialogAccepted` matters for starting: `claude --worktree` and `claude remote-control` refuse or prompt in an untrusted directory. A project the user has never opened may fail to start headlessly; surface it as a per-(project, machine) "trusted" flag.
- The file holds account details and tokens elsewhere. The agent must read only `projects` keys + `githubRepoPaths` and never forward the file.
- Undocumented internal format: treat as best-effort enrichment, never the sole source.

### 1c. `~/.claude/history.jsonl`

- One line per typed prompt: `{display, pastedContents, timestamp, project, sessionId}`. `project` is the exact launch path. Kept until deleted (not in the 30-day sweep) — https://code.claude.com/docs/en/claude-directory
- 27 distinct projects here; gives prompt count and last-used per path (e.g. membrik 938 prompts, used today; atpgala 295, 62 days ago). Best single source for recency/frequency ranking. Read only `project` and `timestamp`; `display` is prompt text and must not leave the machine.

### 1d. `claude agents --json --all`

- Returns `cwd`, `kind`, `startedAt`, `sessionId`, `name`, `status`/`state`, `pid` (already parsed by `packages/agent/src/agent-view.ts`). Live, supported interface; covers only running/retained background sessions, so it adds "active in" but not the full project list.

## 2. Git

Scan of `~/Projects` (28 dirs, one level):

- 24 are git checkouts with an `origin` remote; 4 are not git (`cido-deliverables`, `finance`, `membrik-worktrees`, `scratch_probe_HLdg`). `cido-deliverables` and `finance` have real Claude history, so non-git projects must be supported.
- 3 git repos are **not** in `~/.claude.json` (`homelab`, `levz-status`, `omarchy-wifi-login`) — history-only discovery misses them; scanning finds them.
- **Folder name != repo name**: `brand-jepordy` -> `lasswellt/brand-trivia`, `lasswell.me` -> `lasswellt/lasswell-me`. Basename is not an identity.
- **Worktrees**:
  - `signalslate` has 5: main checkout, a sibling dir `~/Projects/signalslate-zoom-collector` (`.git` is a file; same origin, same root commit), and 3 under `signalslate/.claude/worktrees/agent-*`. A naive directory scan lists `signalslate-zoom-collector` as a separate project; it is a worktree of signalslate.
  - `frontend-membrik.com` has 8, 7 of them under `/tmp/claude-1000/.../scratchpad/wt/*` — outside the scan root and ephemeral.
  - `.claude/worktrees/` exists in 4 repos. Claude Code moves background sessions into `.claude/worktrees/` before their first edit unless `worktree.bgIsolation` is `none`, so a bg session's reported `cwd` is frequently a worktree path, not the project path — https://code.claude.com/docs/en/agent-view , https://code.claude.com/docs/en/worktrees
- Commands that resolve any cwd to its project:
  - `git -C <cwd> rev-parse --show-toplevel` -> checkout root (handles monorepo subdirs such as `claudeHQ/packages/dashboard/app`).
  - `git -C <cwd> rev-parse --path-format=absolute --git-common-dir` -> the shared `.git`; its parent is the **main checkout** for every linked worktree. Group by this.
  - `git -C <root> worktree list --porcelain` -> children (path, branch, locked).
  - `git -C <root> config --get remote.origin.url` -> cross-machine identity (do not use `remote get-url`, which applies `insteadOf` rewrites and can expose a credentialed URL).
  - `git symbolic-ref refs/remotes/origin/HEAD` -> default branch.
- Remote URL normalisation (required; clones mix forms): strip scheme, `user[:token]@`, port, trailing `.git` and `/`; convert scp form `git@host:owner/repo` to `host/owner/repo`; lowercase host, and lowercase the path for github.com/gitlab.com (GitHub is case-insensitive; Claude Code's own `githubRepoPaths` lowercases). Result: `github.com/lasswellt/claudehq`. Strip credentials **on the agent before sending** — a token embedded in a remote URL must never reach the hub.
- Limits of the remote key: forks have different URLs (correct: they are different projects; Claude Code's teleport also requires "a checkout of the same repository, not a fork" — https://code.claude.com/docs/en/claude-code-on-the-web); SSH host aliases (`git@work:owner/repo`) cannot be normalised to a hostname (docs note the same problem for teleport) — keep the alias as host and allow a manual merge; a repo rename on GitHub changes the key until the local remote is updated — keep previous keys as aliases.
- Root-commit SHA (`git rev-list --max-parents=0 HEAD`) is a stable fallback for a git repo with no remote, but it is shared by forks and templates and is multi-valued for merged histories, so it is a tiebreaker/fallback, not the primary key.
- Monorepo subdirs: a session cwd inside a repo resolves to the repo. Sub-projects (e.g. `packages/dashboard`) are better as an optional `subpath` on the session/start request than as separate projects. Claude Code itself keys memory per repository, not per subdir.

## 3. Scan roots vs history vs explicit registration

| Source                                                                        | Finds                                                                        | Misses                                                         | Cost                        |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------- |
| Scan roots (`defaultCwd`, depth 1-2, look for `.git`)                         | every checkout incl. never-opened ones (3 here)                              | projects outside the roots; non-git folders unless whitelisted | cheap; ~28 `git` calls here |
| Claude history (`~/.claude.json` projects, `history.jsonl`, transcript `cwd`) | what the user actually works on, incl. non-git dirs; gives recency/frequency | never-opened repos; noise (`$HOME`, `/tmp` scratch dirs)       | file reads only             |
| Live sessions (`claude agents --json`, hub `sessions.cwd`)                    | currently active projects                                                    | everything idle                                                | already collected           |
| Explicit registration (hub `repos` + pin/hide/rename)                         | repos not cloned anywhere yet                                                | nothing, but requires typing                                   | user effort                 |

Recommended: union of all four, with scan roots as the base set and history as the ranking signal.

- Keep only paths inside an allowed root (the existing `isWithinRoot` boundary). Extend config from one `defaultCwd` to `projectRoots: string[]` (default `[defaultCwd]`); this stays the start-permission boundary.
- Drop `$HOME` itself, temp dirs, paths that no longer exist, and anything that resolves (via git-common-dir) to an already-listed main checkout — record those as worktrees of it.
- A non-git directory qualifies only if it has Claude history (or is pinned); otherwise every stray folder becomes a project.
- Rank: live sessions first, then `last_used_at` (max of history timestamp, transcript mtime, `lastStartTime`, hub session time), then prompt count over 30 days, then name. User pins on top; user hide removes.
- Refresh: on agent connect, then every few minutes or on `fs.watch` of the roots; send a full snapshot message (new `agent:projects` type in `packages/shared/src/protocol.ts`, per ws-protocol rule) — the list is small (tens of rows).
- Per-row payload (no secrets): `path`, `name`, `remoteKey`, `remoteUrl` (credential-stripped), `defaultBranch`, `currentBranch`, `isGit`, `worktrees[{path, branch, locked}]`, `lastUsedAt`, `promptCount30d`, `trusted`, `sources[]`.

## 4. How Claude Code itself presents projects

- **Agent view** (https://code.claude.com/docs/en/agent-view): default grouping is by state; `Ctrl+S` groups by **directory**. The list spans all projects; `claude agents --cwd <dir>` narrows to one project and still includes sessions that moved into `<dir>/.claude/worktrees/`. New session runs "in the directory you opened agent view from"; typing `@` offers "git repositories one level below the launch directory", registered worktrees of the launch repo, and "any directory that already has a session in the list". In directory grouping, dispatch goes to the selected group's directory. `claude --bg` uses the shell's cwd; there is no cwd flag for starting. This is the closest precedent: one-level scan of a parent folder + worktrees + directories with history, no typed path.
- **Worktrees** (https://code.claude.com/docs/en/worktrees): `claude --worktree <name>` creates `.claude/worktrees/<name>/` at the repo root on branch `worktree-<name>`, based on the remote default branch (`worktree.baseRef: fresh|head`). Needs workspace trust. Background sessions auto-isolate into `.claude/worktrees/`. Permission approvals, project plugins and auto memory are shared with the main checkout — i.e. Claude Code treats repo = project and worktree = child.
- **Remote Control** (https://code.claude.com/docs/en/remote-control): a server is started per directory (`claude remote-control` in the project dir); `--spawn same-dir|worktree|session`, saved per project (matches `remoteControlSpawnMode` in `~/.claude.json`); `--capacity` default 32. Sessions appear in the claude.ai/code session list by name; auto names are `<hostname>-<adjective>-<noun>`. There is no project picker — the project is wherever the server was launched.
- **Cloud sessions** (https://code.claude.com/docs/en/claude-code-on-the-web): the unit is a GitHub repository (+ branch + environment). `claude --cloud` "clones your current directory's GitHub remote at your current branch"; one repository per session. Teleport verifies "a checkout of the same repository, not a fork" by parsing the git remote — the remote is Anthropic's own cross-machine identity.
- **claude.ai Projects** (https://code.claude.com/docs/en/claude-projects): a named project holds a set of GitHub repositories + files + instructions + memory; threads run per repository. A project may span several repos.

Takeaway: locally Claude Code identifies a project by directory (grouped by git repository for memory and worktrees); across machines and in the cloud it identifies it by the GitHub remote. claudeHQ should mirror both levels.

## 5. The hub `repos` registry

- Schema (`packages/hub/src/migrations/007_workforce.sql`, +017): `repos(id uuid, url UNIQUE, name, owner, default_branch, auth_method, auth_credential_ref, preferred_machine_id, dependency_manager, node_version, setup_commands, pre_flight_commands, post_flight_commands, env_vars, tags, last_synced_at, poll_failures, created_at)`. Zod: `packages/shared/src/workforce.ts` `repoRecordSchema`.
- Routes (`packages/hub/src/routes/repos.ts`): CRUD + `POST /api/repos/import` (parses owner/name from a GitHub URL). Manual entry only.
- Referenced by `workspaces.repo_id` (repo x machine x path x branch, `is_worktree`), `jobs.repo_id`, `pull_requests.repo_id`, `scheduled_tasks.repo_id`, `spawned_agents.repo_id`. **Not** referenced by `sessions` (only indirectly via `job_id`).
- It models "a remote the hub clones into `/data/repos` for container jobs" (`workspace-provisioner.ts` clones to `<base>/_repo` + worktrees), not "a checkout that already exists on the user's machine".
- Gaps as a project entity: `url` is NOT NULL UNIQUE and stored raw (https and ssh forms of one repo are two rows; non-git folders cannot exist); no per-machine local path; nothing links a `claude --bg` session to it; no discovery.
- Verdict: **merge, do not run two registries.** Make `projects` the single entity and fold `repos` in:
  - `projects(id, key UNIQUE, name, remote_url NULL, owner, default_branch, pinned, hidden, created_at, ...)` plus the existing clone/setup columns (they are project settings).
  - `project_locations(project_id, machine_id, path, is_git, current_branch, trusted, last_used_at, prompt_count, last_seen_at, UNIQUE(machine_id, path))` — filled by agent discovery.
  - `workspaces` becomes the worktree/child level under a location (it already has `machine_id`, `path`, `branch`, `is_worktree`).
  - `sessions.project_id` (nullable, backfilled by matching `machine_id` + longest path prefix of `cwd` against locations/worktrees). Costs, attention and inbox then group through `sessions.project_id`.
  - Migration: existing `repos.id` values become `projects.id` (keeps the five FKs valid); compute `key` by normalising `url`; a discovered location whose normalised remote equals an existing key attaches to it instead of creating a row.
- Start flow: dashboard sends `{projectId, machineId, worktree?: name, subpath?}`; the hub resolves the path from `project_locations`; the agent still enforces `isWithinRoot`. The machine select becomes "machines that have this project" (or disappears when there is one).

## 6. Recommended identity key

`project.key`, computed on the agent, first rule that applies:

1. `git:<host>/<owner>/<repo>` — normalised `remote.origin.url` of the main checkout (via git-common-dir), credentials stripped, lowercased. Example `git:github.com/lasswellt/claudehq`. Same key on every machine and equals Claude Code's `githubRepoPaths` key plus host.
2. `root:<first-root-commit-sha>` — git repo with no remote.
3. `path:<machineId>:<abs path>` — non-git directory; machine-local by nature, user can merge two manually.

The key is for matching only; the primary key stays an opaque id so a rename/transfer (key change) keeps history. Store old keys in an alias table. Worktrees and subdirectories never get their own key — they resolve to the main checkout's key.

## Not verified

- Behaviour on macOS/Windows agents (slug encoding and paths only observed on Linux).
- Whether `~/.claude.json` key names are stable across Claude Code versions (undocumented).
- No hub database was inspected, so how many `repos` rows exist in the live install is unknown.
