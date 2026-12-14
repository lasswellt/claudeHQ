# Adversarial review: project-centric claudeHQ design

Reviewed: `/tmp/claude-1000/s/171573457760/scratchpad/project-design.md` against `/home/lasswellt/Projects/claudeHQ` at main @ 93102c1 (read-only).
Also checked read-only on this machine: `claude --help` (2.1.346), `claude agents --json --all`, `~/Projects` layout, key names in `~/.claude.json`, `project` values in `~/.claude/history.jsonl`.
Paths are relative to the repo root unless absolute. "Design:N" is a line in the design file.

## Verdict

Phase 1 is safe to plan once six amendments are written into it; none needs a redesign.
Migration 025 only creates tables, and the protocol additions are additive: I confirmed that both sides parse and drop (`packages/hub/src/ws/agent-handler.ts:78-79,161-163`, `packages/agent/src/ws-client.ts:80-88`) and that no schema uses `.strict()`.
The amendments are: carry the chosen checkout path in the start request (H1), state what happens when a location's key changes (H2), put the key normaliser and record schemas in `packages/shared` and export them from `browser.ts` (H3), cut the picker back to data Phase 1 has (M1), stop disabling "untrusted" locations (M2), and reduce Phase 1 keys to `git:` and `path:` with a written test-vector table (M3, M4).
Take a manual copy of the live DB before deploying, because neither backup path works (M5).
Phases 2 and 3 need re-scoping before they are planned: costs have no data (M13), and the repos, jobs, PRs and scheduler work targets features the live install has switched off (M14).

## Claims that held

- Wrap `repos`, do not merge: `foreign_keys = ON` at `packages/hub/src/db.ts:17`, each migration in a transaction at `db.ts:59-63` (the design cites 55). Five tables reference `repos` (`007_workforce.sql:27,47`, `008_github.sql:21`, `009_workforce_intelligence.sql:35`, `010_spawned_agents.sql:4`).
- Unknown message types are lost, extra fields are stripped: discriminated unions at `packages/shared/src/protocol.ts:429,508,590`; the dashboard also drops silently (`packages/dashboard/app/composables/useWebSocket.ts:104-121`).
- The agent must resolve the project: `claude agents --json --all` returns only `cwd, kind, name, pid, sessionId, startedAt, status`, and `syncBgSessions` forwards every listed session whatever its cwd (`packages/agent/src/daemon.ts:714-740`).
- `startCronRunner` (`packages/hub/src/cron.ts:60`) has no caller. Migration number 025 is free (latest is `024_session_end_repair.sql`). No table, route or page named `projects` exists.
- Every existing file the design names exists, and the cited line ranges match apart from `db.ts:55`.
- `--bg`, `-w/--worktree`, `--model` and `--permission-mode` are all top-level flags in `claude --help` 2.1.346. Whether they combine is still untested; I did not start a session.

## High

### H1. `(projectId, machineId)` does not identify one directory

- Claim: the hub resolves `cwd` from `projectId` (Design:55,131) and the dialog has only Project and Machine (Design:64-65).
- Evidence: `project_locations` PK is `(machine_id, path)` (Design:18,107), so one project can have several rows on one machine. Two full clones of one repo share a key. Sibling worktrees are long-lived checkouts the user picks between: `~/Projects/membrik-worktrees/slot1..13+` all resolve to `membrik/.git`, and `signalslate-zoom-collector` is a worktree of `signalslate`.
- Fix: the start request carries `{projectId, machineId, path}`. The hub checks that `path` is a non-missing location of that project on that machine; it validates and never guesses. The dialog shows a "Checkout" select only when the machine has more than one location, main first.

### H2. A key that changes at a known location is unspecified

- Claim: projects are upserted by key; aliases hold "old keys after rename or merge" (Design:17).
- Evidence: keys change without user action. A remote is added (`root:` to `git:`), `git init` runs in a folder (`path:` to `root:`), a GitHub repo is renamed or origin is re-pointed at a fork (`git:` to another `git:`), or HEAD moves to an orphan branch (root sha changes). Nothing writes `project_aliases` until task 3.2. After a manual merge the agent still reports the old key every 5 minutes (Design:58), so an upsert that does not read aliases recreates the merged project.
- Fix: one lookup function over aliases and `projects.key`, or replace `projects.key` with `project_keys(key PK, project_id, is_primary)`. Rule when `(machine, path)` already belongs to project P and reports an unknown key: `path:` or `root:` to anything means P adopts the key; `git:` to a different `git:` means the location moves to the other project. Write the rule in Phase 1, since Phase 1 already persists keys.

### H3. Shared exports are missing and the normaliser is on the wrong side of the boundary

- Claim: task 1.1 touches `packages/shared/src/protocol.ts, types.ts`; task 1.2 puts "key normalisation" in `packages/agent/src/project-discovery.ts` (Design:138-139).
- Evidence: the dashboard imports only `@chq/shared/browser` (41 imports, none from `@chq/shared`). `packages/shared/src/browser.ts` is a hand-kept export list, and `index.ts` pulls in `config.ts`, which imports `node:fs`. Backfill step 1 (Design:120) normalises `repos.url` on the hub, and the hub may not import from the agent, so the normaliser would be written twice. Two normalisers that disagree produce duplicate projects.
- Fix: new `packages/shared/src/projects.ts` with pure string functions and the Zod record schemas, exported from both `index.ts` and `browser.ts`. Add a browser parity test like `packages/shared/src/__tests__/protocol-attention.test.ts:102-105` and one test-vector table used by agent and hub.

## Medium

### M1. The Phase 1 picker needs Phase 2 and 3 data

- Claim: rows are ordered "pinned, live, recent" and show a waiting count; Machine preselects last used, then `default_machine_id`; Options holds worktree, model, permission mode and "save as default" (Design:64-67).
- Evidence: `sessions.project_id` arrives in 026 (task 2.1); pin, defaults and last-used in 3.2; worktree and model in 3.3.
- Fix: Phase 1 dialog is Project (ordered by the agent's `lastUsedAt`), Machine (the only online location preselected), Checkout when needed, Prompt, and "Other folder...". No Options section and no waiting count.

### M2. Disabling "untrusted" locations rests on an unverified claim

- Claim: "Offline or untrusted locations are disabled with the reason" (Design:65).
- Evidence: `handleBgStart` starts sessions today with no trust check (`packages/agent/src/daemon.ts:861-880`). Repos found only by the scan have no `~/.claude.json` entry (3 here per the discovery note), so `trusted` is undefined for exactly the never-opened repos the scan exists to find. Trust may also come from a parent directory, which an exact-path lookup misses. Nobody has tested `claude --bg` in an untrusted directory.
- Fix: send `trusted?` as a hint and never disable on it. Test `claude --bg` in an untrusted directory by hand before gating anything.

### M3. Key normalisation is under-specified and partly wrong

- Claim: `git:<host>/<owner>/<repo>`, "normalised, lowercased" (Design:24).
- Evidence:
  - The discovery note (line 67) lowercases the path only for github.com and gitlab.com; lowercasing everything merges distinct repos on case-sensitive hosts.
  - Two path segments is an assumption. GitLab subgroups have more, and Azure DevOps https (`dev.azure.com/org/proj/_git/repo`) and ssh (`ssh.dev.azure.com:v3/org/proj/repo`) forms do not converge.
  - Local, relative and `file://` remotes give machine-local strings that look global, so two machines can collide.
  - A repo whose only remote is not called `origin` falls through to `root:`.
  - `config --get remote.origin.url` returns raw `insteadOf` shorthands and ssh host aliases.
- Fix: key is host plus full path, with path lowercased only for known case-insensitive hosts. Local and relative remotes count as no remote. Use the sole remote when there is exactly one. Ship the rules as test vectors in shared.

### M4. `root:<sha>` is not safe as an automatic key

- Claim: git repo with no remote gets `root:<root-commit-sha>` (Design:25).
- Evidence: the root commit is shared by forks and by template clones with the remote removed, so unrelated local repos on two machines merge silently. An empty repo has none. Merged histories have several. It follows HEAD onto orphan branches, and in a shallow clone it is the graft point.
- Fix: Phase 1 has two kinds, `git:` and `path:`. A repo with no remote is machine-local like a non-git folder; the root sha can later suggest a merge, not perform one.

### M5. No working backup before a migration on the live DB

- Claim: migrations 025 and 026 apply at startup (Design:87-116).
- Evidence: migrations are forward-only and run automatically (`packages/hub/src/db.ts:20,55-63`). `scripts/backup.sh:45` and `Makefile:34` run `sqlite3` inside the hub container, and `Dockerfile.hub` never installs it. 025 only creates tables; 026 alters `sessions`, `repos`, `queue`, `scheduled_tasks` and `templates`.
- Fix: first task of the plan is a DB copy before deploy (stop and copy, or `db.backup()` before pending migrations run). Required before 026.

### M6. Main-checkout derivation breaks on submodules and bare layouts

- Claim: the key comes "from the main checkout via `git rev-parse --git-common-dir`" (Design:22).
- Evidence: inside a submodule the common dir is `<super>/.git/modules/<name>`, so its parent is not a checkout and the session is attributed to the submodule's remote. In a bare repo with worktrees the common dir is the bare repo itself; the hub's own orchestrator builds that layout (`packages/hub/src/container-orchestrator.ts:140-146`).
- Fix: take the main checkout from the first entry of `git worktree list --porcelain` (it marks `bare`), climb with `rev-parse --show-superproject-working-tree`, and fall back to `--show-toplevel`.

### M7. Scan and drop rules have holes

- Claim: scan `defaultCwd` one level deep; drop `$HOME`, temp dirs, missing paths and anything outside the roots (Design:41-43).
- Evidence:
  - The root itself is never a candidate, yet container agents run with the checkout as root (`CHQ_AGENT_DEFAULT_CWD=/workspace`, `container-orchestrator.ts:155`).
  - `defaultCwd` is optional (`packages/shared/src/config.ts:12`); when unset every start is rejected (`daemon.ts:862-866`) and the picker would be empty with no explanation.
  - The root, or any non-git ancestor of other projects, is not dropped. If it has Claude history it becomes a `path:` project and rule 5 (Design:34) assigns it every otherwise unmatched session.
  - `isWithinRoot` compares real paths (`packages/agent/src/attach-pool.ts:37-41`) and Claude reports the process cwd. A readdir of a symlinked root gives unresolved paths, so prefix matching misses.
- Fix: realpath every reported path; never list a root or an ancestor of another location; report "no project root configured" per machine; leave container agents out of discovery and the picker.

### M8. Ephemeral worktree rows grow without bound and churn the snapshot

- Claim: worktrees are `kind='worktree'` rows; a missing location "gets `missing_since`, not deleted"; send "only when the snapshot changes" (Design:18,58).
- Evidence: background sessions isolate into `<repo>/.claude/worktrees/*` by default (`claude-code-docs.md:32`), so each one adds a permanent row and changes the snapshot twice. `lastUsedAt` and `promptCount30d` change on every prompt. Each change means a full upsert and a `projects:updated` broadcast.
- Fix: do not persist worktrees under the main checkout (the main path already prefix-matches them); keep only those outside it and inside a root. Delete rows missing for 30 days. Leave ranking fields out of change detection.

### M9. Capabilities and roots have nowhere to live

- Claim: `agent:register` gains `capabilities?` and `projectRoots?`; "Other folder..." is "limited to the machine's roots" (Design:51,68).
- Evidence: no column is proposed. `machines.meta` is overwritten by every heartbeat (`packages/hub/src/dal.ts:41-43`, `packages/hub/src/ws/agent-handler.ts:244-250`), and `machineRecordSchema.meta` is `{version, os, arch}` (`packages/shared/src/types.ts:71-75`).
- Fix: capabilities in memory per socket, cleared on close. Roots in a new `machines.project_roots` column in 025 with an optional field on `machineRecordSchema`, or returned per machine by `GET /api/projects`.

### M10. New fields on hot-path messages fail all-or-nothing

- Claim: `agentViewSessionSchema` gains `projectKey?`, `repoRoot?`; `agent:projects` carries `projects[]` (max 500) (Design:52,54).
- Evidence: one field that fails validation fails the whole union parse, and the message is only logged (`agent-handler.ts:78-79,161-163`). For `agent:bgsessions` that is up to 200 sessions every 5 s (`daemon.ts:48,780`). An over-long `agent:projects` is dropped and, being unchanged, never resent.
- Fix: loose field schemas with `.catch(undefined)`; truncate on the agent as `daemon.ts:780` does; resend on every reconnect and at least hourly.

### M11. Old agents silently ignore `worktree` (Phase 3)

- Claim: `hub:bg:start` gains `projectId?`, `worktree?`; "old agents work unchanged" (Design:55,129).
- Evidence: an old agent strips the unknown key (`ws-client.ts:83`, `protocol.ts:261-266`) and starts in the main checkout, which is the opposite of what was asked.
- Fix: gate on a capability and return 409 without it. Keep `projectId` off the wire; the agent has no use for it.

### M12. Rule 2 of session linking has no carrier (Phase 2)

- Claim: "Started from the dashboard: the hub knows `projectId`" (Design:31).
- Evidence: the start route writes no row (`packages/hub/src/routes/sessions.ts:355-422`). `agent:bg:started.sessionId` is optional (`protocol.ts:229`), `startBackgroundSession` returns `{}` when the id is ambiguous (`packages/agent/src/agent-view.ts:133-146`), and the route answers 202 on timeout.
- Fix: rely on rule 3 (the agent's key). A `requestId -> projectId` map is best effort only.

### M13. `project_id: null` would kill live session updates (Phase 2)

- Claim: `sessions` gains `project_id` (Design:20).
- Evidence: `session:updated` carries `sessionRecordSchema` (`protocol.ts:548-551`); its optional fields reject `null`, and the dashboard drops a message that fails to parse (`useWebSocket.ts:106-121`).
- Fix: emit the field only when set, as `parseSessionRow` does for `branch` (`dal.ts:664`).

### M14. "Background sessions now count" in costs is false

- Claim: Costs "by project" replaces "by repo"; "background sessions now count" (Design:80, task 2.2).
- Evidence: nothing outside tests inserts into `session_costs`; `packages/hub/src/server.ts:179-184` says the writer lands in a follow-up. Every cost view reads an empty table.
- Fix: drop costs from Phase 2, or schedule cost ingestion first.

### M15. Much of Phases 2 and 3 targets features the live install has off

- Claim: repos backfill, Repos as "Container settings", PRs and Schedule tabs, scheduled-task project column, tasks 2.5 and 3.4 (Design:74,81,120,147-152).
- Evidence: `deploy/unraid/docker-compose.yml:79-82` sets CONTAINERS, GITHUB, JOBS and SCHEDULER to false. Those nav items are hidden (`packages/dashboard/app/stores/features.ts:7-15`) and the job and scheduled routes are not registered (`server.ts:374-381`).
- Fix: gate that work behind the existing flags and move it last. Phase 2 core is 026, session linking, Sessions and Inbox filters, and nav.

### M16. The `sessions.cwd` fallback for old agents is noise

- Claim: a machine without the capability "gets picker entries from its `sessions.cwd` history" (Design:130).
- Evidence: cwd is overwritten on each sync (`dal.ts:122`), so history holds worktree and subdirectory paths. There are two agents, both upgraded by re-running `scripts/install-agent.sh`.
- Fix: cut it. An old agent gets "Other folder..." only.

## Low

- L1. Project `name` has no stated source. Folder names differ per machine (`brand-jepordy` is `lasswellt/brand-trivia`). Set it on insert from the repo name; snapshots never overwrite it.
- L2. Use the socket's registered machine id for `agent:projects`, as `handleSessionFacts` does (`agent-handler.ts:99,329`), not `msg.machineId`.
- L3. Units: wire timestamps are ms (`Date.now()`, `history.jsonl`), DB columns are seconds. Say where the conversion happens.
- L4. A stale path fails as `spawn claude ENOENT`, which reads as "claude is not installed". Stat the cwd on the agent first and reply "directory no longer exists".
- L5. `~/.claude.json` is undocumented and rewritten constantly; tolerate parse failure. The agent hardcodes `~/.claude` (`packages/agent/src/transcript.ts:106`) and ignores `CLAUDE_CONFIG_DIR`. `history.jsonl` is about 1 MB here; stat it before re-reading.
- L6. `terminal` sessions (tmux panes) will get projects; keep them out of waiting counts as Review does (`dal.ts:81`).
- L7. Background sessions already isolate in a worktree, so `default_worktree` and the "worktree" option need a definition that differs from the default.
- L8. `project_aliases`, `default_*`, `pinned`, `hidden` and `prompt_count_30d` are unused in Phase 1. Add them when used, unless H2's fix needs the alias table now.
- L9. 669 of 4047 history prompts here were launched in `$HOME`, which is dropped and outside the root. Hook sessions can also arrive with machine `unknown` and an empty cwd (`packages/hub/src/routes/hooks.ts:50-51`). "No project" will not be a small bucket.

## Missed by the design

- Rehost and `scripts/chq-hop.sh` assume identical paths on both machines; project locations could supply the target path. `moveHookSessionStmt` (`dal.ts:244-246`) must recompute an `auto` project when a session moves.
- Push notification labels use `basename(cwd)` (`packages/hub/src/attention/engine.ts:393`), which is a worktree name for background sessions. Use the project name in Phase 2.
- The command bar (`packages/dashboard/app/layouts/default.vue:126-135`) lists nav and sessions; projects belong there.
- Both handler switches must cover the new types (`agent-handler.ts:81-160`, agent `daemon.ts`), per the ws-protocol rule. Tests to extend: `packages/agent/src/__tests__/ws-client-register.test.ts`, `packages/shared/src/__tests__/protocol.test.ts`.
- Spawned container agents register as machines; their sessions link through `spawned_agents.repo_id`, not `job_id`. Design rule 4 covers jobs only.
- Directory names and remote URLs will cross the LAN to the hub over plain HTTP (`infra.md` S-3, not fixed).
