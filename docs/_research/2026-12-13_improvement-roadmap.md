---
title: 'Improvement roadmap: projects, session history and resume, and the gaps behind them'
date: 2026-12-13
tags: [roadmap, projects, history, resume, costs, security, ops, competitors, claude-code]
status: complete
related: [full-review, dashboard-review-fixes, move-sessions-to-devbox, local-terminal-attach]
packages: [agent, hub, dashboard, shared]
---

# Improvement roadmap: projects, session history and resume, and the gaps behind them

## Summary

claudeHQ's daily loop works: attach, inbox reply, continue, approvals. Around it, three things are missing that the owner asked for directly: sessions are started by typing a path instead of picking a project, nothing is organised by project, and a finished session cannot be resumed or read back in full. Underneath, several features the README advertises do nothing in production (costs, queue, scheduled tasks, replay, the Resume button), and the backup script cannot run.

The recommendation is to fix the broken basics first, then make projects the top-level entity, then build a hub-side history index with one-click resume. Both designs were reviewed adversarially against the code; each is safe to plan once the listed amendments are applied.

Supporting notes (full findings, file:line evidence, both designs and both reviews) are in `docs/_research/2026-12-13_improvement-roadmap/`.

## Research Questions

1. Which shipped features are half-wired, off, or broken in the real deployment?
2. How should claudeHQ become project-based, starting with the new-session dialog?
3. How can claudeHQ know every past session on every machine and resume any of them?
4. Which current Claude Code capabilities should it adopt or stop reimplementing?
5. What do competing tools ship that claudeHQ lacks, and what are the ops and security gaps?

## Findings

### 1. What works and what does not

Checked in code at `93102c1`.

| Feature                                               | State                                                             | Evidence                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------- |
| Attach, inbox reply, continue, approvals, diff counts | Works                                                             | `codebase.md`                                        |
| Header Resume button                                  | Broken: agent logs "Resume not yet implemented"                   | `packages/agent/src/daemon.ts:410-411`               |
| Costs, budgets, hard stop                             | No data: nothing outside tests writes `session_costs`             | `packages/hub/src/server.ts:179-184`                 |
| Scheduled tasks                                       | Never fire: `startCronRunner` has no caller                       | `packages/hub/src/cron.ts:60`                        |
| Queue                                                 | Items are never started                                           | `codebase.md`                                        |
| Replay                                                | Agent-view output is not recorded; the replay page is unreachable | `packages/agent/src/daemon.ts:341`                   |
| Dormant sessions                                      | Shown as running; opening one restarts it                         | `packages/dashboard/app/pages/sessions/[id].vue:106` |
| Events tab                                            | Always empty                                                      | `codebase.md`                                        |
| Two "New session" dialogs                             | The Overview one starts an old PTY session                        | `components/session/NewSessionModal.vue:35`          |
| Reply-needed browser alert                            | Missing; alerts fire for approvals only                           | `composables/useBrowserNotifications.ts:67`          |
| Backups                                               | Broken: `sqlite3` is not in the hub image                         | `scripts/backup.sh:45`, `Dockerfile.hub`             |

About 4,600 lines (hub scheduler, workforce, GitHub helpers, agent spawn paths, the stream-json parser) have unit tests but no runtime caller. `COMPLETENESS_SWEEP.md` counted them as done.

### 2. Project-centric model

Full design: `project-design.md`. Review: `project-design-review.md`.

**Today.** The dialog takes a machine and a typed path. Sessions have a `cwd` and no link to a repo. The `repos` table serves container jobs only, and those are switched off in production.

**Design.**

- **Identity.** A project is its normalised git remote (`git:<host>/<path>`). A folder with no remote, or no git, is a machine-local project (`path:<machine>:<path>`) that the user can merge later.
- **Tables.** New `projects` and `project_locations` (one row per machine and path). `repos` stays and gains `project_id`; five tables reference it, so merging is not worth the risk.
- **Discovery.** The agent scans its project root for git checkouts and ranks them from Claude Code's own history (`~/.claude/history.jsonl`, `~/.claude.json`: paths and timestamps only). It sends a snapshot on connect, every 5 minutes, and when the dialog opens.
- **Dialog.** Project, then Machine (hidden when only one has it), then Checkout (only when that machine has several), then Prompt. A typed path survives as a collapsed "Other folder…".
- **Rest of the product.** Sessions link to a project; Sessions and Inbox filter by it; Projects becomes the first nav item; each project gets a home page with waiting sessions, history and settings.

**Amendments the review requires before Phase 1 is planned.**

1. The start request carries the chosen path. Project plus machine does not name one directory: `membrik` has 13+ worktree slots on one machine.
2. State the rule for a location whose key changes (remote added, repo renamed), or a merged project is recreated by the next snapshot.
3. Put the key normaliser and record schemas in `packages/shared` and export them from `browser.ts`. One normaliser, one test-vector table.
4. Phase 1 picker uses only Phase 1 data: ordered by the agent's last-used time, no waiting count, no options section.
5. Never disable a location for being "untrusted"; that behaviour is untested.
6. Two key kinds only (`git:`, `path:`). The root-commit key merges forks and template clones silently.

Other findings worth carrying into the plan: do not persist the per-session worktrees under `.claude/worktrees`, realpath every reported path, and leave container agents out of discovery.

### 3. Session history and resume

Full design: `history-design.md`. Review: `history-design-review.md`.

**Today.** A session row keeps status, cwd and an outcome summary. The transcript is read on demand from the agent: the last 500 messages at most, and only while the machine is online and the session is still listed. Sessions started in a plain terminal are seen only while live. Claude Code deletes transcripts after 30 days by default.

**Measured on the dev machine.** 237 main transcripts, 732 MB, oldest 27 days. Subagent transcripts add 4.5 GB. 164 of the 237 are programmatic (`sdk-cli`) runs. 71 carry more than one `cwd`.

**Design.**

- **Index.** A scanner on the agent walks `~/.claude/projects/*/*.jsonl`, extracts metadata (title, first prompt, model, times, turns, cost from the transcript's own `cost-state`, lineage), and sends it to the hub. One row per Claude session UUID.
- **Content.** Later phase: a scrubbed, searchable copy of prompts and assistant text on the hub (FTS5 is available in the hub's SQLite), so a session stays readable when the machine is off or the file has been swept.
- **Resume.** Confirmed in Claude Code 2.1.346: `claude --resume <id>`, `--resume <id> --bg`, `--fork-session`. Actions: Open (still live), Resume, Continue with a prompt, Fork. Guards for a live session, an offline machine and a missing directory.
- **UI.** A History tab with filters and search, Resume on every ended row, a conversation view that renders tool calls collapsed and edits as diffs.

**Amendments the review requires.**

1. Split Phase 1. **1a** is read-only (index and History list). **1b** launches processes (Resume, Continue, then Fork).
2. One owner for migrations. The project thread takes 025 and 026 and owns `sessions.project_id`; history takes the next numbers.
3. Mark scan-discovered rows and keep them out of Review, the default session list and the WebSocket initial state. Hide programmatic runs by default.
4. Define "live" without relying on one CLI listing: a listed entry with a live pid, or a recently modified transcript. When unsure, allow only Fork. Two writers on one transcript lose messages.
5. A per-session lock on the agent. The reused tmux launcher currently starts a second copy when the tmux session already exists (`packages/agent/src/rehost.ts:154-160`).
6. Scrub prompts on the agent from Phase 1 and cap stored prompt text. Move the scrubber to `packages/shared`.
7. Run the scan off the daemon's event loop. Lines reach 2.6 MB.
8. Raw transcript upload waits for per-machine agent tokens. Today one shared token would let any holder read or overwrite every machine's transcripts.
9. Decide the permission mode on resume. A terminal resume restores the mode the session had, which can be `auto`.
10. Gate the new resume message on agent version, with a timeout. An old agent drops it silently.

### 4. Claude Code capabilities to adopt

Full notes: `claude-code-docs.md`. Docs read at v2.1.346.

1. **OpenTelemetry for costs.** Claude Code exports cost and token metrics tagged with `session.id`. A receiver in the hub fills the empty cost table and replaces the hand-written pricing tables. [Monitoring usage](https://code.claude.com/docs/en/monitoring-usage.md)
2. **Fuller approval answers.** Edit a command before approving (`updatedInput`), offer "always allow", interrupt on deny. [Hooks](https://code.claude.com/docs/en/hooks.md)
3. **More hook signals.** `agent_needs_input`, `agent_completed`, quota notifications, PostToolUseFailure.
4. **Subscription limits.** The status line input is the only documented source of 5-hour and 7-day usage. Unconfirmed for unattended background sessions. [Statusline](https://code.claude.com/docs/en/statusline.md)
5. **Supervisor commands.** `claude daemon status`, `claude logs`, `claude respawn`, `claude rm`. [Agent view](https://code.claude.com/docs/en/agent-view.md)
6. **Hooks without editing global settings.** Pass them with `--settings` for sessions claudeHQ launches.

Already done well: native `http` hooks, state from `claude agents --json`, PermissionRequest decisions.

To verify: the hooks docs say SessionStart accepts only `command` and `mcp_tool` hooks, yet `packages/agent/src/hooks-config.ts:38` registers it as `http`.

### 5. Competitors

Full notes and feature matrix: `competitors.md`. Crystal, Vibe Kanban, Terragon and open-source Omnara have shut down or are closing. The closest live matches are claude-code-remote and Emdash.

Features most often present elsewhere and absent here:

1. Inline diff comments sent back to the agent ([Conductor](https://www.conductor.build/llms-full.txt)).
2. Watch CI on a PR, fix failures, merge when green ([Claude Code desktop](https://claude.com/blog/preview-review-and-merge-with-claude-code)).
3. Subscription limit tracking with alerts ([usage monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor)).
4. Notifications that carry the question and take a one-tap reply ([Remote Control](https://code.claude.com/docs/en/remote-control), [Happy](https://happy.engineering/docs/)).
5. Several attempts at one task, compare and pick.
6. Transcript search across sessions ([Nimbalyst](https://nimbalyst.com/parallel-claude-code-sessions/)).

The recurring complaint in this category is the human as bottleneck: agents wait unnoticed, and alerts lack context ([issue 36885](https://github.com/anthropics/claude-code/issues/36885)). claudeHQ's multi-machine self-hosting, policy engine and local tmux attach remain uncommon.

### 6. Ops and security

Full notes: `infra.md`. Tests: 1,608 pass in about 6 s on Node 24.

1. **Backups cannot run.** Replace with an in-process `db.backup()` nightly and before each migration.
2. **Port 7700 is published to the LAN over plain HTTP** (`deploy/unraid/docker-compose.yml:38`). Agent and hook tokens cross in cleartext.
3. **One shared agent token; `machineId` is self-declared.** Any holder can register as another machine.
4. **No CI** and nothing pins Node 24.
5. **No version or protocol check.** Hub, agent and CLI all report `0.1.0`; mismatched sides drop each other's messages silently.
6. **Logout does not revoke** the 7-day cookie.
7. **No alert when the hub is down**, or when an idle machine goes offline.
8. **The agent drops messages while reconnecting** and does not resend live sessions on reconnect. This is a likely cause of stuck `running` rows.

## Analysis

**Order matters between the two designs.** History rows need a project, and the project page needs history. Projects go first: the picker is the smaller change, it fixes the reported problem, and it settles `project_id` and the migration numbers that history depends on.

**"Knows everything" has a hard limit.** A session on a machine with no agent, or swept before the scanner first ran, cannot be recovered. Until the hub stores content, a session older than Claude Code's cleanup window drops to metadata only. Raising `cleanupPeriodDays` on each machine is the cheap bridge.

**Costs block more than the Costs page.** "Costs by project" and per-session cost in history both need a writer. Transcript `cost-state` gives history a number immediately; OpenTelemetry gives live spend. Historical cost must not count toward today's budget.

**Security gates one feature.** Storing raw transcripts on the hub makes the shared agent token a much larger risk. Per-machine tokens come before that phase, not after.

**Honesty in the UI is cheap.** Hiding or labelling Costs, Queue, Scheduled and Replay takes hours and removes the largest source of "this looks broken".

## Recommendations

In order. Effort: S up to a day, M 2-4 days, L 1-2 weeks.

**Wave 0: basics (S each)**

1. Working backup, plus a snapshot before pending migrations. Required before any schema change below.
2. Hide or label pages with no data (Costs, Queue, Scheduled, Replay, Events tab). Update Help and README.
3. Show dormant sessions as dormant; do not restart one on page open.
4. One new-session dialog; remove the PTY one.
5. Browser notification and tab-title count when a session needs a reply.

**Wave 1: projects, Phase 1 (M)**

6. Agent discovery, `projects` and `project_locations`, `GET /api/projects`, project picker in the dialog. Apply the six amendments.

**Wave 2: history and resume (M + M)**

7. History 1a: scanner, index, History tab with filters.
8. History 1b: Resume, Continue with a prompt, Fork, with the lock and liveness rules. This replaces the broken Resume button.

**Wave 3: projects, Phase 2 (M)**

9. Link sessions to projects, filter Sessions and Inbox, Projects in the nav, project home with history and "Resume last session".

**Wave 4: data and trust (M to L)**

10. Cost ingestion: transcript `cost-state` for history, OpenTelemetry receiver for live.
11. Per-machine agent tokens with an enrolment flow; close LAN port 7700; revocable dashboard sessions.
12. History Phase 2: hub-side scrubbed content, full-text search, full conversation view.
13. Version and protocol check between hub and agent; resend live sessions on reconnect.

**Wave 5: reach (M to L each)**

14. Subscription limit tracking.
15. Diff view with inline comments sent back to the session.
16. Installable web app with push that carries the question and a reply box.
17. CI, Node pin, and deletion of the 4,600 unused lines.

**Decisions needed from the owner**

1. Is a project its git remote, with worktrees and every machine's checkout folded into one? Recommended: yes.
2. Index sessions from every directory, or only under the allowed roots? Recommended: index every directory, launch only under the roots.
3. List programmatic (`-p`, SDK) runs? Recommended: indexed, hidden behind a toggle.
4. Permission mode on resume? Recommended: always ask, approvals routed to claudeHQ.
5. Store raw transcripts on the hub? Recommended: yes for main transcripts, after per-machine tokens; raise `cleanupPeriodDays` meanwhile.

## Risks

| Risk                                                       | Severity | Mitigation                                                     |
| ---------------------------------------------------------- | -------- | -------------------------------------------------------------- |
| Schema change on the live DB with no working backup        | High     | Wave 0 item 1 first; manual copy before deploy                 |
| Two processes writing one transcript after a double resume | High     | Agent-side lock; Fork only when liveness is unsure             |
| Prompt text with secrets stored on the hub                 | High     | Scrub on the agent from the first history phase; cap length    |
| Raw transcripts behind a shared agent token                | High     | Per-machine tokens before any raw upload                       |
| Backfilled rows flood Review, lists and the WebSocket      | Medium   | Mark scan-discovered rows; bound default lists                 |
| Duplicate projects from two normalisers                    | Medium   | One normaliser in `shared` with test vectors                   |
| Old agent drops new messages silently                      | Medium   | Capability and version gating; deploy the hub first            |
| Historical cost trips today's budget                       | Medium   | Stamp cost with the session's time; keep it out of enforcement |
| Scan stalls the agent's terminal traffic                   | Medium   | Worker thread or chunked stream                                |

## Sources

- [Claude Code: monitoring usage](https://code.claude.com/docs/en/monitoring-usage.md): OpenTelemetry metrics and events
- [Claude Code: hooks](https://code.claude.com/docs/en/hooks.md): events, decision fields
- [Claude Code: agent view](https://code.claude.com/docs/en/agent-view.md): background sessions, supervisor commands
- [Claude Code: CLI reference](https://code.claude.com/docs/en/cli-reference.md): resume and fork flags
- [Claude Code: statusline](https://code.claude.com/docs/en/statusline.md): rate-limit fields
- [Claude Code: remote control](https://code.claude.com/docs/en/remote-control): mobile notifications
- [Claude Code: checkpointing](https://code.claude.com/docs/en/checkpointing): rewind
- [Agent SDK: sessions](https://code.claude.com/docs/en/agent-sdk/sessions.md): session listing and resume
- [Conductor docs](https://www.conductor.build/llms-full.txt): workspaces, diff comments, previews
- [Vibe Kanban README](https://raw.githubusercontent.com/bloopai/vibe-kanban/main/README.md): board, diff review, sunset notice
- [Preview, review and merge with Claude Code](https://claude.com/blog/preview-review-and-merge-with-claude-code): CI fix and merge
- [Happy docs](https://happy.engineering/docs/): mobile client
- [Nimbalyst: parallel sessions](https://nimbalyst.com/parallel-claude-code-sessions/): cross-session search
- [Claude Code Usage Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor): limit tracking demand
- [claude-code issue 36885](https://github.com/anthropics/claude-code/issues/36885): agents waiting unnoticed
- [What breaks with 5 parallel agents](https://dev.to/stravukarl/what-actually-breaks-when-you-run-5-claude-code-agents-in-parallel-1lbd): user pain points
- [Simon Willison: parallel coding agents](https://simonwillison.net/2025/oct/5/parallel-coding-agents/): review as the bottleneck

Further sources (SQLite backup, OWASP, Tailscale, systemd) are cited in `infra.md`.

## Appendix

### A. Not verified

- Whether `--bg` combines with `--worktree`, `--model`, `--permission-mode` and `--session-id` in one command. The flags exist separately.
- Whether `claude --bg` starts in an untrusted directory.
- Whether the status line command runs for unattended background sessions.
- Whether programmatic runs appear in `claude agents --json` or write `~/.claude/sessions/<pid>.json`.
- Whether the hook token, readable by every session, can affect approvals.
- Competitor claims marked "(unverified)" or "(vendor)" in `competitors.md`.

### B. Supporting files

`docs/_research/2026-12-13_improvement-roadmap/`:

| File                                                                      | Content                                                     |
| ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `codebase.md`                                                             | Feature inventory, dead code, test gaps                     |
| `infra.md`                                                                | Ops and security findings, status of the 11-28 review items |
| `claude-code-docs.md`                                                     | Claude Code capabilities and current usage                  |
| `competitors.md`                                                          | About 30 tools, feature matrix, user complaints             |
| `project-current-model.md`, `project-discovery.md`, `project-patterns.md` | Inputs to the project design                                |
| `project-design.md`, `project-design-review.md`                           | Design and adversarial review                               |
| `history-current.md`, `history-claude-code.md`, `history-patterns.md`     | Inputs to the history design                                |
| `history-design.md`, `history-design-review.md`                           | Design and adversarial review                               |
