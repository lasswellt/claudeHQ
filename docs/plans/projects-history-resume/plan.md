# Plan: projects-history-resume

## Architecture

Three waves, ordered so each lands on a safe base.

**Wave 0 (T-001 to T-006): basics.** An in-process backup (`db.backup()` nightly, `VACUUM INTO` before pending migrations) lands before any schema change. Features with no data are switched off by flags rather than deleted, so the code stays for the later cost and queue work.

**Wave 1 (T-007 to T-014): project picker.** The agent discovers projects, since it alone can read git and Claude Code's history and resolve worktrees. It sends a snapshot. The hub stores `projects`, `project_keys` and `project_locations` without touching `sessions`. The dialog picks from them, and the start request carries the chosen path, which the hub validates against the project's locations.

- Rejected: merging into `repos`. Five foreign keys point at it and it belongs to features that are off in production.
- Rejected: hub-side discovery from `sessions.cwd`, which misses worktrees and holds subdirectories.

**Wave 2 (T-015 to T-026): history and resume.** A scanner in an agent worker thread parses `~/.claude/projects/*/<uuid>.jsonl` into scrubbed summaries, sent as absolute values per file. The hub folds them into `sessions` (same id as live agent-view rows; lookup by `id OR claude_session_id`), marked `discovered_via='scan'` so Review, default lists and the WebSocket snapshot are not flooded. Resume runs `claude --resume <id> --bg` with a liveness check, an agent-side lock, a hub-side lock, capability gating and a 30 s timeout.

- Rejected: launching resumes in tmux. 2.1.346 resumes in the background under the same id.
- Rejected: hub-owned byte cursors. Absolute summaries are idempotent across reconnects.

**Compatibility.** Every new protocol field is optional and loose (`.catch(undefined)`). New message types are only sent to agents that advertise the capability, and new agent messages are dropped harmlessly by an old hub. Deploy order: hub first, then agents.

## File map

| Path                                                                                                                 | Change                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| packages/hub/src/backup.ts                                                                                           | new: snapshot before migrations, nightly backup, retention                                                              |
| packages/hub/src/db.ts                                                                                               | call the pre-migration snapshot                                                                                         |
| packages/hub/src/server.ts                                                                                           | backup schedule; costs/queue gating; register projects, history, resume routes                                          |
| packages/shared/src/config.ts                                                                                        | featuresCosts, featuresQueue                                                                                            |
| packages/dashboard/app/stores/features.ts                                                                            | costs and queue route gating                                                                                            |
| packages/dashboard/app/pages/help/index.vue, README.md                                                               | honest feature descriptions                                                                                             |
| packages/dashboard/app/utils/sessionState.ts                                                                         | isDormant                                                                                                               |
| packages/dashboard/app/pages/sessions/[id].vue                                                                       | no auto-attach for dormant; drop Events and Replay; Resume/Fork                                                         |
| packages/dashboard/app/components/console/SessionRow.vue                                                             | Replay link becomes Resume                                                                                              |
| packages/dashboard/app/components/session/NewBgSessionDialog.vue                                                     | new: the one dialog; project picker                                                                                     |
| packages/dashboard/app/components/session/NewSessionModal.vue, SessionEventsTab.vue                                  | deleted                                                                                                                 |
| packages/dashboard/app/composables/useBrowserNotifications.ts, layouts/default.vue                                   | reply-needed alert, title count                                                                                         |
| packages/shared/src/projects.ts                                                                                      | new: key normaliser, snapshot schemas                                                                                   |
| packages/shared/src/scrub.ts                                                                                         | new: scrubber patterns moved from the agent, plus caps                                                                  |
| packages/shared/src/protocol.ts                                                                                      | capabilities, project roots, agent:projects, hub:projects:refresh, agent:history:index, hub:bg:resume, agent:bg:resumed |
| packages/agent/src/project-discovery.ts, project-sync.ts                                                             | new: discovery and snapshot cadence                                                                                     |
| packages/agent/src/history-parse.ts, history-scanner.ts, history-worker.ts                                           | new: transcript summaries off the event loop                                                                            |
| packages/agent/src/resume.ts                                                                                         | new: liveness, lock, resume command                                                                                     |
| packages/agent/src/daemon.ts, ws-client.ts, transcript.ts, scrubber.ts                                               | wiring; ended-session transcripts; shared scrubber                                                                      |
| packages/hub/src/migrations/025_projects.sql, 026_session_history.sql                                                | new tables and columns                                                                                                  |
| packages/hub/src/projects-dal.ts, history-dal.ts                                                                     | new: snapshot apply with key-change rule; history ingest                                                                |
| packages/hub/src/ws/agent-handler.ts, ws/dashboard-handler.ts, dal.ts                                                | message handling; bounded default lists                                                                                 |
| packages/hub/src/routes/projects.ts, history.ts, resume.ts                                                           | new APIs                                                                                                                |
| packages/hub/src/routes/sessions.ts                                                                                  | path validation on start; legacy resume route removed                                                                   |
| packages/dashboard/app/stores/projects.ts, history.ts, utils/projectChoices.ts, components/project/ProjectPicker.vue | new                                                                                                                     |
| packages/dashboard/app/pages/sessions/index.vue, stores/sessions.ts                                                  | History tab; dialog extraction; resume actions                                                                          |

## Coverage

| Outcome           | shared       | agent               | hub DB   | hub API/WS   | dashboard store/util | dashboard UI | tests        |
| ----------------- | ------------ | ------------------- | -------- | ------------ | -------------------- | ------------ | ------------ |
| O1 backup         | —            | —                   | T-001    | T-001        | —                    | —            | T-001        |
| O2 honest pages   | T-002        | —                   | —        | T-002        | T-003                | T-003, T-004 | T-002, T-003 |
| O3 dormant        | —            | (exists)            | (exists) | (exists)     | T-004                | T-004        | T-004        |
| O4 one dialog     | —            | —                   | —        | —            | —                    | T-005        | T-005        |
| O5 reply alert    | —            | —                   | —        | (exists)     | T-006                | T-006        | T-006        |
| O6 project picker | T-007, T-008 | T-009, T-010        | T-011    | T-011, T-012 | T-013                | T-014        | each         |
| O7 history        | T-015, T-016 | T-017, T-018, T-019 | T-020    | T-020, T-021 | T-022                | T-022        | each         |
| O8 resume         | T-023        | T-024               | —        | T-025        | T-026                | T-026        | each         |

## Risks

- **Live DB migration.** 025 creates tables; 026 alters `sessions`. T-001 lands first, and a manual copy is taken before the first deploy. Migrations are forward-only.
- **CLI behaviour drift.** `--resume --bg` same-id behaviour is read from `claude --help` 2.1.346, not exercised. It is checked on devbox after deploy; if a copy is started, the result is reported as a fork, not hidden.
- **Unverified flag combination.** `--permission-mode manual` with `--resume --bg` is untested. If the CLI rejects it, T-024 drops the flag and the confirm strip says the previous mode is restored.
- **Backfill volume.** About 240 main transcripts per heavy machine (732 MB, lines up to 2.6 MB). The scan runs in a worker; summaries are batched under 512 KiB.
- **Secrets in prompts.** Scrubbed on the agent and capped; the hub never receives raw transcript content in this plan.
- **Scope.** 26 tasks. Waves are independent enough to ship separately: Wave 0 and Wave 1 can deploy before Wave 2 completes.
- **Dashboard typecheck time.** `nuxt typecheck` is slow; its checks carry a 600 s timeout.
- **Plan defaults:** `plan-defaults.sh match` returned no defaults, holdouts or review classes for these paths.

## Solutions consulted

- `docs/solutions/inbox-and-top-fixes.md`: on 2.1.332, `claude --resume <id> --bg` started a copy, and CLI assumptions must be verified on the target machine. Effect: resume reads `--help` on 2.1.346, reports forks honestly, and carries a post-deploy devbox check.
- `docs/plans/BACKLOG.md`: absent.

## Research

- `docs/_research/2026-12-13_improvement-roadmap.md`
- `docs/_research/2026-12-13_improvement-roadmap/project-design.md`, `project-design-review.md`
- `docs/_research/2026-12-13_improvement-roadmap/history-design.md`, `history-design-review.md`
- `docs/_research/2026-12-13_improvement-roadmap/codebase.md`, `infra.md`, `claude-code-docs.md`
