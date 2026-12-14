# Adversarial review: history-design.md (session history + resume)

Reviewed 2026-12-13 against `/home/lasswellt/Projects/claudeHQ` (main, clean), Claude Code 2.1.346 (`claude --help`, `claude agents --help`, `claude agents --json --all`, all read-only), official docs (cli-reference, sessions, hooks), and `~/.claude/projects` on this machine (counts and shapes only). Nothing in the repo was edited; no session was started, stopped or resumed.

H = `packages/hub/src`, A = `packages/agent/src`, D = `packages/dashboard/app`, S = `packages/shared/src`.

## Verdict

Phase 1 is not safe to plan as written. It is safe once it is split and nine points are fixed.

- **Split.** Phase 1 bundles a scanner, a new inventory protocol, a migration, a server-paged History tab, three resume actions with guards and a protocol rewrite, and a transcript-gate change. By the design's own scale that is L (1-2 weeks), not M.
  - **1a, read-only:** index and History list. Needs findings 1, 2, 6, 10, 11, 12 fixed.
  - **1b, launches processes:** Resume and Continue on the origin machine, then Fork. Needs findings 3, 4, 9 fixed, plus 20 and 21.
- **Owner decisions first:** index every cwd or only allowed roots; whether `-p`/SDK sessions are listed (69% of transcripts here); permission mode on resume; whether to raise `cleanupPeriodDays`.
- **Phase 2 raw upload is blocked** on per-machine agent tokens (finding 5).

The design's facts mostly held: the CLI flags exist, the file and line references are right, FTS5 works, and the volume numbers match.

## Measured on this machine (numbers only)

| What                                               | Value                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Project folders                                    | 24                                                                                                       |
| Main transcripts (`projects/*/*.jsonl`)            | 237 files, 732,304,375 bytes                                                                             |
| Largest main transcript                            | 65,018,505 bytes                                                                                         |
| Subagent transcripts                               | 4,811 files, 4,497,286,175 bytes (84% of all bytes)                                                      |
| Everything under `projects/`                       | 10,795 files, 5,364,414,664 bytes                                                                        |
| Oldest main transcript                             | 27 days (`cleanupPeriodDays` unset, so the 30-day default applies)                                       |
| `<uuid>.jsonl.moved` files                         | 8                                                                                                        |
| `.orphaned-*` / `.superseded-*` files              | 0                                                                                                        |
| Longest line                                       | 2,596,547 bytes; 16 lines over 1 MiB, 63 over 512 KiB (47 `user`, 15 `api-request-blob`, 1 `attachment`) |
| First-prompt entrypoint                            | `sdk-cli` 164, `cli` 73                                                                                  |
| Transcripts with more than one distinct `cwd`      | 71 of 237                                                                                                |
| `cost-state` present                               | 232 of 237                                                                                               |
| `ai-title` present                                 | 69 of 237 (`agent-name` 3, `custom-title` 0)                                                             |
| `derived-from` present                             | 57 files; `via`: compact 29, clear 28, subprocess 26, resume 3, launch 3                                 |
| user/assistant `uuid` values in more than one file | 0 of 61,853                                                                                              |
| Filename differs from entry `sessionId`            | 0                                                                                                        |
| Files with a secret-shaped string anywhere         | `*SECRET/TOKEN/API_KEY/PASSWORD=` 13, private-key header 1, `AKIA…` 1                                    |
| Typed prompts with a secret-shaped string          | 1 (private-key header)                                                                                   |
| `claude agents --json --all`                       | 2 sessions, both interactive with a pid; `~/.claude/sessions/*.json` also 2                              |

Secret-shaped means a pattern match; I did not read the values, so some may be examples.

## Findings

Severity: high = must fix before the phase that contains it; medium = fix in the plan; low = note for implementation.

### High

**1. Migration collision with the project thread.**

- Claim: history takes migration 025 and adds `sessions.project_id`.
- Evidence: `project-design.md` also claims `025_projects.sql`, and its `026_project_links.sql` runs `ALTER TABLE sessions ADD COLUMN project_id`. Two `ADD COLUMN project_id` statements give "duplicate column name". Each migration runs in a transaction at startup (`H/db.ts:55-61`), so the hub fails to boot.
- Fix: one owner for `project_id` (the project thread). History takes the next free number and never adds that column. Agree the sequence before either plan is written.

**2. Scanner rows as `source='agent_view'` flood every existing surface.**

- Claim: scanner rows reuse `source='agent_view'`; the History tab is server-paged.
- Evidence:
  - Review digest selects `status IN ('completed',…) AND ended_at >= ? AND reviewed_at IS NULL` (`H/dal.ts:76-83`), default window 7 days (`H/routes/review.ts:48`). Backfilled rows land in it.
  - `GET /api/sessions` has no default limit (`H/dal.ts:435-468`) and the store loads all of it (`D/stores/sessions.ts:98`).
  - The dashboard WebSocket sends one frame per session on subscribe (`H/ws/dashboard-handler.ts:287`).
  - 164 of the 237 rows here are `sdk-cli` runs.
- Fix: mark scan-discovered rows (a `discovered_via` column), set `reviewed_at` on backfill (migration 024 is the precedent), and in the same phase bound the default list and the WebSocket initial state to live plus recent rows. Hide `sdk-cli` by default in every list, not only History.

**3. The liveness guard is wrong in both directions.**

- Claim: "listed by `claude agents` means attach".
- Evidence:
  - Listed is not live. `--all` "also include[s] completed background sessions"; the repo already treats `failed`/`stopped` as ended and `done` without a pid as dormant (`A/agent-view.ts:163-182`).
  - Not listed is not ended. `--json` prints "active sessions (interactive and background)"; `-p`/SDK runs are not documented as listed, and they are 69% of transcripts here.
  - Docs (sessions page): two processes on one session "both write to one transcript… messages from one of them can be missing". There is no lock.
- Fix: live = a listed entry whose pid is alive, or a `~/.claude/sessions/<pid>.json` naming the session with a live pid, or a transcript modified in the last N seconds. When unsure, allow only Fork.
- Not verified: whether `-p` runs write `sessions/<pid>.json`.

**4. The reused tmux launcher allows a double resume.**

- Claim: Resume reuses `rehost.ts:150-222` as `launchResumeInTmux()`, with "one in-flight resume per session ID".
- Evidence: when `chq-<sid8>` already exists, the code appends a random suffix and launches anyway (`A/rehost.ts:154-160`). The hub row only flips to `running` on the next 5-second snapshot, and a session waiting at the trust or "Resume this conversation?" dialog may not be listed yet. A second click in that window starts a second writer. The design does not say where the lock lives or when it releases.
- Fix: a per-session mutex on the agent; an existing `chq-<sid8>` tmux session means return that pane, never launch. The hub holds a `resuming` state until a snapshot shows the session or a timeout passes, and the button is disabled from that state.

**5. Raw transcripts behind one shared agent token (Phase 2 and later).**

- Claim: `PUT /api/agent/transcripts/:sid` with `x-agent-token`, unredacted; agents pull raw for restore.
- Evidence:
  - One `CHQ_AGENT_TOKEN` for every agent (`H/server.ts:288-299`); `machineId` is self-asserted (`S/protocol.ts:37-44`).
  - The same token is injected into spawned job containers (`H/container-orchestrator.ts:148-158`).
  - So any token holder could read every machine's transcripts, or overwrite one that is later restored and resumed with the owner's permissions.
  - The hub binds `0.0.0.0:7700` over plain HTTP (`docker-compose.yml:6-10`) with a single dashboard token.
  - The route as written cannot work: every `/api/*` path needs the dashboard cookie (`H/auth.ts:76-82`, `117-120`).
- Fix: per-machine tokens bound to `machineId` before any raw upload. Append-only writes that require `offset == stored size`. No history access for container agents. A route outside `/api` with its own token check. Consider keeping raw on the machine by default.

### Medium

**6. Phase 1 already ships unscrubbed prompt text.**

- Claim: Phase 1 adds `first_prompt`, `last_prompt`, `title`; the scrubber work is Phase 2.
- Evidence: `A/scrubber.ts` has 8 patterns and is used only for PTY output (`A/session.ts`). None covers the three classes found here (see the table). First prompts reach 2,585 characters.
- Fix: move the scrubber and the new patterns into Phase 1, scrub on the agent, cap both prompt fields at about 500 characters.
- Already true today: `session_events` stores raw hook payloads, prompts included, forever.

**7. Package boundary.**

- Claim: the scrubber stays in `A/scrubber.ts`, and the hub "scrubs on the way out".
- Evidence: the hub would need the agent's scrubber and transcript normaliser; hub → agent imports are forbidden.
- Fix: move both to `packages/shared` as pure functions. Deleting `H/routes/session-discovery.ts` also means removing `H/services/agent-sdk-client.ts` and the imports at `H/server.ts:37,39`.

**8. `SessionStart.source` never reaches the hub.**

- Claim: `derived-from` and `SessionStart.source` fill lineage; the design left the hook type "to verify".
- Evidence: hooks docs, SessionStart: "Only `type: "command"` and `type: "mcp_tool"` hooks are supported." claudeHQ registers it as `http` (`A/hooks-config.ts:38`), and the installed `~/.claude/settings.json` has it as `http`.
- Fix: take lineage from `derived-from` only, and leave `subprocess` and `launch` out of chain collapsing (29 of the 89 edges here). No `fork` value was observed, so fork lineage is unproven. Changing SessionStart to a command hook is a per-machine user-config change that needs consent.

**9. Permission mode contradicts itself.**

- Claim: open question 4 defaults to "ask"; the Resume command passes no flag.
- Evidence: docs: a terminal `claude --resume <session-id>` "restores the permission mode the session was in" (`auto` and `acceptEdits` included; bypass is not restored). A dashboard click can therefore reopen a session in `auto`. Passing a config flag to a still-running background session makes the CLI exit 1.
- Fix: decide. To force asking, pass `--permission-mode manual` (valid in 2.1.346) only when the session is not running, and show the mode in the `ConfirmStrip`.

**10. "One row per session UUID" breaks for hub-spawned rows and for two copies.**

- Evidence: `source='hub'` rows have a random `id` and keep the UUID in `claude_session_id` (migration 002, 019 comment). `upsertAgentView` looks up by `id` only (`H/dal.ts:152-154`), so the scanner would add a second row for the same conversation. When two machines hold a copy, nothing says which one feeds the row, so `machine_id` and counts flap.
- Fix: resolve with `id = ? OR claude_session_id = ?` (the pattern at `H/dal.ts:63-65`). The winning copy is the one with the latest `last_message_at`.

**11. `cwd` is ambiguous.**

- Evidence: 71 of 237 transcripts carry more than one `cwd`. The live upsert also overwrites `sessions.cwd` on every snapshot (`H/dal.ts:123`).
- Fix: store `launch_cwd` (first entry; used for project matching and for `tmux -c`) and `last_cwd` separately.

**12. The scanner would run on the daemon's event loop.**

- Evidence: the daemon is single-threaded and carries attach terminal traffic; nothing in `A/` uses `worker_threads`. The backfill is 732 MB with lines up to 2.6 MB. My full pass (parse plus pattern checks, Python) took 33 s; the design quotes 4 s.
- Fix: a worker thread, or a chunked stream that yields, one file at a time. Advance the offset only to the last newline. Detect in-place rewrites with a head fingerprint, not only "file shrank" (`CLAUDE_CODE_TRANSCRIPT_LOCAL_GC` trims `-p`/SDK transcripts).

**13. Incremental cursor is not idempotent as described.**

- Evidence: hub-owned offsets with additive counts drift if a batch is lost or repeated across a reconnect.
- Fix: for Phase 1, the agent keeps the state and sends absolute per-file summaries. Hub cursors can wait for message content in Phase 2, applied only when `fromOffset == indexed_offset`.

**14. Phase 1 is too large.** See the verdict.

**15. Retention conflicts with "knows everything".**

- Evidence:
  - Phase 1 stores no content; machines sweep at 30 days, so sessions fall to index-only until Phase 2 ships.
  - Subagent transcripts (84% of bytes) are never uploaded in any phase.
  - `tool-results/` and `file-history/` are not archived, so a restored session has dangling tool-result references and cannot rewind.
  - `claude purge` and the sweep both look like `state='swept'`, so the hub keeps what the user deleted.
  - `session_messages` has no cap; raw copies in host backups outlive the 20 GB cap.
- Fix: decide on `cleanupPeriodDays` in Phase 1, show "expires in N days", define how a local delete propagates, cap `session_messages`.

**16. Cost backfill can trip budgets (Phase 2).**

- Evidence: `session_costs.created_at` defaults to now (migration 009). The budget enforcer, hard stop and scheduler all sum by `created_at` (`H/costs/budget-enforcer.ts:74-79`, `H/costs/hard-stop.ts:46-52`, `H/scheduler.ts:28-31`). Historical cost would count as today's spend.
- Fix: set `created_at` from the session's last message time, and keep transcript-derived cost out of enforcement until the owner opts in. The table has one `model` column but `modelUsage` is per model.

### Low

**17. The WebSocket limit claim is wrong.** `ws` 8.19.0 defaults to 100 MiB (`websocket-server.js:68`); `@fastify/websocket` 11.2.0 sets none. The 512 KiB chunk rule is fine; set an explicit `maxPayload`, since the hub parses each frame synchronously.

**18. FTS5 works but the query path needs care.** Verified in the hub's better-sqlite3: SQLite 3.51.3, `ENABLE_FTS5`, trigram available. Raw input to `MATCH` throws on `dal.ts`, `c++` and `foo AND`, so quote user input. `porter unicode61` has no substring match (`upsertAgent` does not find `upsertAgentView`).

**19. The glob misses and over-matches.** `projects/*/*.jsonl` skips the 8 `.jsonl.moved` files although the schema has a `moved` state. Filter basenames by UUID so `.orphaned-*.jsonl` files never become sessions.

**20. Finding the fork ID by diffing is racy.** Two starts on one machine in the same window are indistinguishable, and a blocking dialog delays the listing. Map the tmux pane pid to the `pid` in `claude agents --json` (the daemon already does this at `A/daemon.ts:725`). Not verified: whether `--session-id` combines with `--fork-session`.

**21. No version or capability gating.** `agent:register` carries `version` (`S/protocol.ts:40`) but the design does not use it. An old agent fails to parse the reshaped `hub:session:resume` (`S/protocol.ts:474-480`) and drops it silently (`A/ws-client.ts:83-86`), so the request hangs. Gate on version, return 409 "agent too old", time out, and deploy the hub first.

**22. History list details.** Keyset on `last_message_at` alone breaks on ties and on NULL for rows never scanned; use a `(sort_at, id)` pair. No indexes are proposed. `sessions.pr_url` duplicates the value joined from jobs (`H/dal.ts:66-73`). `parseSessionRow` maps columns one by one (`H/dal.ts:639-674`), so every new column needs a mapping. `archived_at` is in the Phase 1 migration but the feature is Phase 4.

**23. Project resolution disagrees with the project thread.** It says the agent must resolve the project key, because a hub-side prefix match misses `/tmp` worktrees; history uses the hub prefix match. Ended sessions whose worktree is gone need a rule based on `launch_cwd`.

**24. On-demand transcript after dropping the "must be listed" gate.** The root check uses the listed cwd (`A/daemon.ts:1031-1033`), so it must read the cwd from the transcript instead. The reader is still a 2 MiB tail of at most 500 messages (`A/transcript.ts:10,107`), so "readable" in Phase 1 means the tail. `A/transcript.ts:106` ignores `CLAUDE_CONFIG_DIR`. Indexing every cwd widens the agent's current single-root limit and is an owner decision.

## What the design missed

- Scan-discovered rows need to be told apart from live-discovered ones everywhere, not only in History.
- A definition of "live" that does not depend on one CLI listing.
- What an existing `chq-<sid8>` tmux session means for Resume.
- Agent identity: per-machine tokens before the hub stores anything a machine can later be told to run.
- Deletion: `claude purge` or a user request to forget a session.
- Subagent transcripts, `tool-results/` and `file-history/` in the archive story.
- The Review queue, the budget enforcer and the dashboard WebSocket as side-effect surfaces of a backfill.
- Event-loop isolation for the scan, partial trailing lines, in-place rewrites.
- Escaping for FTS queries and for LIKE in Phase 1.
- Version gating for agents and a timeout on resume requests.
- Machines with no agent, or offline past the 30-day sweep: those sessions cannot be known at all.

## Refutation attempts that failed (the design holds)

- `--resume <id> --bg`, `--fork-session`, `--session-id`, `claude agents --json --all` exist in 2.1.346; `--resume <absolute .jsonl path>` is documented.
- Line references checked and correct: `A/daemon.ts:410-412`, `724`, `1030-1032`; `H/routes/sessions.ts:223-270`; `H/dal.ts:113-143`; `A/rehost.ts:150-222`; `H/server.ts:269`; `D/stores/sessions.ts:98`. `ActionBar`, `ConfirmStrip`, `Conversation`, `SessionRow`, `CommandBar` exist under `D/components/console/`.
- Volume figures match (237 files, 732 MB); the subagent total has grown to 4.50 GB since the design was written.
- The message dedupe key holds on this data: no user or assistant `uuid` appears in two files, and every filename equals its `sessionId`.
- `cost-state` is present in 232 of 237 files, better than the notes' estimate.
- A resumed background session that is still running is attached, not double-written (docs, "Resume a running background session").
