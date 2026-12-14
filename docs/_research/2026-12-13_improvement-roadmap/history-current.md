# claudeHQ: what it knows about past sessions today (read-only audit, 2026-12-13)

Paths relative to /home/lasswellt/Projects/claudeHQ. H = packages/hub/src, A = packages/agent/src,
D = packages/dashboard/app, S = packages/shared/src.

## 0. Headline

claudeHQ is a live-session console. Its history is a by-product: a `sessions` row survives after a
session ends, but the content (conversation) never leaves the machine, and a session is only ever
noticed while `claude agents --json --all` lists it or while a hook fires for it.
Measured on this workstation: `~/.claude/projects` holds 237 top-level transcript files in 24 project
folders (5.1 GB); `claude agents --json --all` lists 2 sessions (both live interactive). So the
discovery source sees roughly 1% of what is on disk. Nothing scans the transcript directory on agents.

## 1. Storage

### sessions table (columns, by migration)
- H/migrations/002_sessions.sql:1-19: id, machine_id, prompt, cwd, flags, status, pid, exit_code,
  claude_session_id ("for --resume follow-ups"), parent_session_id ("links resume chains"),
  started_at, ended_at, last_activity_at, recording_path/size/chunk_count, created_at.
- 005_enhanced_schema.sql:2-7: tags, timeout_seconds, max_cost_usd, cost_usd, tokens_used, created_by.
- 019_agent_view_sessions.sql:7-11: source ('hub'|'agent_view'), kind, display_name, agent_status, attachable.
- 020_attention.sql:26: attention_state. 022_session_facts.sql:2-8: branch, head_sha, diff_files,
  diff_insertions, diff_deletions, outcome_summary, reviewed_at. 023_attach_target.sql:2: tmux_target.
- 024_session_end_repair.sql:6-9: one-off backfill of ended_at for finished rows (marked reviewed).

### What is actually populated for an agent-view (claude --bg / interactive) session
- Upsert: H/dal.ts:113-143. `prompt` = the agent-view `name` (H/dal.ts:157), NOT the first prompt.
  claude_session_id = id. status forced 'running'. No model, no title beyond name, no transcript path,
  no message count, no token/cost, no git remote/repo id.
- First seen through a hook: H/dal.ts:238-242 inserts with prompt '' and cwd from the hook.
- Facts: branch + head_sha at first sight, diff stats when it disappears (A/daemon.ts:691-712,
  A/session-facts.ts:36-54). Start sha is kept in agent memory only (startShas map), so an agent
  restart loses the end diff.
- outcome_summary: last assistant message from Stop/StopFailure hook, capped 2000 chars
  (H/routes/hooks.ts:32, 84-88, 96, 112). Overwritten each turn; only the last survives.
- session_events: raw JSON of every hook payload (H/migrations/003_queues_notifications.sql:31-39,
  H/routes/hooks.ts:43-58). Hook schemas are `.passthrough()` (S/protocol.ts:152-193) so
  `transcript_path`, user prompts (UserPromptSubmit), tool inputs (Pre/PostToolUse) do land here,
  but only for sessions on machines with claudeHQ hooks installed (A/hooks-config.ts:37-51), only
  from the time hooks were installed, unindexed (index is session_id, received_at only), no search API.
- parseSessionRow (H/dal.ts:639-674) does not return cost_usd / tokens_used / max_cost_usd /
  parent_session_id-dependent data to the dashboard (parent_session_id is read but never written).

### End of a session
- Agent-view: a row is marked `completed` when it is missing from one snapshot
  (H/dal.ts:147-149, 183-192; two consecutive empty snapshots needed, H/ws/agent-handler.ts:263-266).
  Agent drops `failed`/`stopped` before sending (A/daemon.ts:724, A/agent-view.ts:162-167), so the hub
  cannot tell failed from stopped from "exited normally": all become `completed`, exit_code NULL.
- Lost at end: live agent_status is left stale, tmux_target stale, the conversation (never uploaded),
  terminal output (never recorded for agent-view), the real stop reason.
- Hub PTY sessions: status/exit_code/claude_session_id/ended_at (H/ws/agent-handler.ts:357-372).

### Retention
- H/retention.ts:10-71: deletes only recording `*.jsonl` files (older than recordingsMaxAgeDays=30,
  then oldest-first above recordingsMaxSizeGb=10; S/config.ts:40-41), every 6 h (H/server.ts:411-424).
  It does not clear sessions.recording_path, so a row can point at a deleted file.
- No `DELETE FROM sessions` or `session_events` anywhere: rows and hook events are kept forever
  (session_events grows unbounded; one row per tool call).
- Other sweeps: policy approval history (H/approvals/history-retention.ts:21), machine health history.

## 2. Discovery

- Only source of truth on agents: `claude agents --json --all` every 5 s (A/daemon.ts:48, 714-789;
  A/agent-view.ts:87-113). Covers background (--bg) sessions and interactive sessions that Claude Code
  currently lists, including ones started in a plain terminal outside claudeHQ. Capped at 200 per
  snapshot (A/daemon.ts:787). Plus bare tmux panes as kind 'terminal' (A/daemon.ts:756-780).
- A session that ended while the agent was down, or before the agent was installed, or that Claude
  Code no longer lists, is never seen. No backfill.
- Second path: hooks create a row on first event (H/dal.ts:247-267), machine from `x-chq-machine`.
- `/api/sessions/discover` (H/routes/session-discovery.ts:23-45) merges the hub table with a
  filesystem scan of `~/.claude/projects` (H/services/agent-sdk-client.ts:60-182). It runs ON THE HUB
  (H/server.ts:386), whose container mounts only data/db, data/recordings, docker.sock, repos
  (docker-compose.yml:20-24), so the scan is empty in production; it reads the whole file to get the
  first line (agent-sdk-client.ts:70), caps at 500, and no dashboard code calls it
  (grep "discover" in D: no hits). Effectively dead code.
- Transcript JSONL: read only on demand by the agent (A/transcript.ts:101-146), never uploaded or
  stored by the hub, never indexed. Request path: GET /api/sessions/:id/transcript
  (H/routes/sessions.ts:575-631) -> hub:session:transcript -> A/daemon.ts:1020-1040. Limits:
  agent_view rows only (579); agent must be connected (584); session must still be in
  `claude agents --all` (daemon.ts:1030-1032) and its cwd inside the agent's defaultCwd (1033);
  last 2 MiB of the file only (transcript.ts:10, 117-119); at most 500 messages, default 100
  (transcript.ts:107); text capped at 8000 chars, tool calls reduced to one 300-char field, tool
  results, thinking, sidechain (subagent) and meta entries dropped (transcript.ts:54-92).
  File lookup is by `<id>.jsonl` across project folders (transcript.ts:25-43), so a session moved by
  chq-hop (`.jsonl.moved`) is not found on the source.

## 3. Resume / continue / rehost / fork / hop

| Feature | Code | What it does | Limits |
|---|---|---|---|
| Resume (hub) | H/routes/sessions.ts:223-270 | New `queued` row, sends hub:session:resume | Agent handler is a stub: `log.info('Resume not yet implemented')` (A/daemon.ts:410-412). parent_session_id never written (TODO sessions.ts:246). The row stays `queued` forever. UI still shows the button. |
| Continue | H/routes/sessions.ts:633-704, A/daemon.ts:1001-1018, A/bg-reply.ts:44-, A/agent-view.ts:210-230 | Types a reply into the attach PTY; falls back to `claude --resume <id> --bg -- <text>` which continues or forks a copy | agent_view only; needs the session known to the agent; fork fallback requires cwd inside project root; no route rejects ended sessions, behaviour then depends on attach failing and the fork fallback |
| Rehost ("Restart in claudeHQ") | H/routes/sessions.ts:706-769, A/rehost.ts:111-222 | SIGTERMs a live plain-terminal Claude process and runs `claude --resume <id>` in `tmux -L chq` | Live interactive sessions only (rehost.ts:116-131: needs a running pid, not already in tmux, cwd in root). Cannot reopen an ended session. |
| chq-hop | scripts/chq-hop.sh:1-33, 181-221 | Manual CLI: copies repo state + transcript + memory folder to another host and starts `claude --resume` in tmux there | Not exposed in hub or dashboard; same absolute paths required; source transcript renamed `.jsonl.moved`. Hub follows the move via hooks (H/dal.ts:257-265). |

There is no "resume this ended session" that works: nothing can start `claude --resume <id>` (interactive,
in tmux -L chq) for a session with no live process, although rehost.ts:170-187 already contains exactly
that launch step.

UI exposure: D/pages/sessions/[id].vue:342-358 (Replay + Resume buttons when status is completed/failed),
309-327 (resume call), 196-243 and 465-495 (continue form, Restart in claudeHQ for view-only sessions).

## 4. Dashboard

- Sessions list: D/pages/sessions/index.vue:49-55 tabs Active / Waiting / Running / Finished / All;
  machine filter; search is client-side substring over prompt, id, machine_id, display_name only
  (124-133). Store loads every row via GET /api/sessions with no limit (D/stores/sessions.ts:98;
  hub supports machineId/status/tag/limit/offset only, H/dal.ts:435-468, ordered by created_at).
  No cwd/project/branch/date filter, no content search, no grouping by project.
- Command bar "Search pages and sessions" (D/components/console/CommandBar.vue:98): same in-memory list.
- Session detail tabs: conversation (agent_view, non-terminal only), terminal, events
  (D/pages/sessions/[id].vue:50, 67, 535-590). Readout: state, elapsed, machine, branch (180-194).
- Review page: finished + unreviewed since last visit (default 7 days), H/routes/review.ts:45-49,
  H/dal.ts:76-83, D/stores/review.ts:47. A triage queue, not history.
- Replay page: D/pages/sessions/[id]/replay.vue + D/composables/useReplay.ts:44 (GET .../recording),
  events markers from /api/sessions/:id/events (useReplay.ts:76). A Replay link is rendered on every
  row (D/components/console/SessionRow.vue:93-99) and for every finished session, though agent-view
  sessions have no recording.

A session that ended last week, as seen by a user: a row in Finished/All with name-as-prompt, machine,
cwd, branch, diff counts, last assistant message (if hooks were on), elapsed, and the hook event list.
Conversation tab works only if the agent is online AND Claude Code still lists that session; otherwise
502 "session not found". Terminal tab has nothing to attach to. Replay 404s. Resume creates a dead
queued row. If the session ran while the agent was down, or on a machine without an agent, it does not
exist in claudeHQ at all.

## 5. Recordings

- A/recorder.ts is created only in handleSessionStart for hub-spawned PTY sessions (A/daemon.ts:643-650)
  and fed from the PTY pool (229-231). Attach output for agent-view sessions is forwarded live and not
  recorded (A/daemon.ts:342-344). Hub appends chunks to `<recordingsPath>/<sessionId>.jsonl`
  (H/recordings.ts:15-23, H/ws/agent-handler.ts:374-379); recording_path is set only in
  handleSessionStarted (agent-handler.ts:313).
- Since day-to-day use is agent-view (New session in the list uses /api/machines/:id/bg-sessions,
  D/pages/sessions/index.vue:89), recordings/ stays empty: consistent with the earlier review.
- A terminal recording is the wrong artefact for history anyway (TUI redraw bytes, not searchable).

## 6. Costs

- session_costs table (H/migrations/009_workforce_intelligence.sql:2-15) is read by
  H/routes/costs.ts:14-38, 142-179, scheduler.ts:28-31, costs/budget-enforcer.ts:74-78,
  costs/hard-stop.ts:50, scheduler/enforcement.ts:76. Nothing in non-test code inserts into it
  (grep INSERT INTO session_costs: tests only). H/server.ts:179-184 says the writer "lands with the
  stream-json parser integration (follow-up)".
- sessions.cost_usd / tokens_used (005:5-6) are never updated and not returned by parseSessionRow.
- So per-session cost is zero/absent for every session, new or old; the Costs page and budget hard-stop
  operate on an empty table. The transcript JSONL carries per-message `usage` and model, which is the
  only place real token data exists; A/transcript.ts ignores it.

## 7. Gaps against "knows everything about past sessions, resumable"

1. No inventory of transcripts on disk: agents never scan `~/.claude/projects/*/*.jsonl`; history =
   what `claude agents` lists while the agent is running (2 of 237 here).
2. No backfill of sessions from before the agent was installed or while it was offline.
3. Conversation content is never stored on the hub: unreadable when the machine is off, after Claude
   Code prunes the file, or after a hop.
4. On-demand transcript is a 2 MiB / 500-message tail, lossy (no tool results, thinking, subagents),
   and gated on the session still being listed by `claude agents`.
5. No full-text search (no FTS table); search is client-side over four metadata fields.
6. Metadata missing per session: first prompt, AI title/summary, model, message/turn counts, token
   usage, cost, transcript path + size + mtime, git remote/repo identity, Claude Code version, real end
   reason, files touched, subagent sessions, compaction/fork lineage.
7. `prompt` for agent-view rows holds the session name, and '' for hook-created rows.
8. Resume is a stub end to end: agent ignores hub:session:resume; rows stick in `queued`;
   parent_session_id never set; the button is shown regardless.
9. No way to reopen an ended session in tmux from the dashboard; rehost only moves a live one.
10. No cross-machine resume from UI (chq-hop is a manual script); no check that the cwd/branch/commit
    still exists before resuming.
11. Ended agent-view sessions are all `completed` with no exit reason; failed/stopped are filtered out
    on the agent before the hub sees them.
12. No project entity: sessions carry cwd + branch only; nothing maps cwd to repo/project, so
    "all sessions for project X across machines" cannot be asked. `repos`/`jobs` exist but are joined
    only for pr_url (H/dal.ts:67-74).
13. Costs pipeline has no writer; nothing survives because nothing is recorded.
14. Recordings exist only for the legacy hub-PTY path; Replay links shown for sessions that have none;
    retention leaves stale recording_path.
15. `/api/sessions/discover` scans the hub's own home (empty in Docker) and is unused.
16. Session list has no pagination/date/project filters and loads the full table; session_events is
    unbounded and unindexed for search.
17. Agent restart loses start shas (no end diff) and the 200-session snapshot cap silently ends rows
    beyond it (markMissingEnded treats absent as ended).
18. Transcript access is limited to sessions under the agent's single defaultCwd root.

Note: /tmp/claude-1000/s/171573457760/scratchpad/project-design.md did not exist at the time of writing.
