# Claude Code session storage and resume — findings for claudeHQ history/resume

Date: 2026-12-13. Ground truth machine: Linux, `claude --version` = 2.1.346.
Legend: **[DOC]** = official docs fetched today, **[LOCAL]** = observed read-only on this machine (shapes only, no contents), **[UNVERIFIED]** = inferred or not confirmed.

Sources

- Sessions: https://code.claude.com/docs/en/sessions
- ~/.claude directory + retention: https://code.claude.com/docs/en/claude-directory
- Background sessions / agent view: https://code.claude.com/docs/en/agent-view
- Hooks reference: https://code.claude.com/docs/en/hooks
- OpenTelemetry: https://code.claude.com/docs/en/monitoring-usage
- Agent SDK sessions: https://code.claude.com/docs/en/agent-sdk/sessions
- Agent SDK session stores: https://code.claude.com/docs/en/agent-sdk/session-storage
- Agent SDK TS reference: https://code.claude.com/docs/en/agent-sdk/typescript
- Checkpointing: https://code.claude.com/docs/en/checkpointing
- Remote Control: https://code.claude.com/docs/en/remote-control
- Cloud sessions / teleport: https://code.claude.com/docs/en/claude-code-on-the-web
- Changelog: https://code.claude.com/docs/en/changelog (not read in depth; version gates below come from the doc pages)

The parallel project-design notes file (`/tmp/claude-1000/s/171573457760/scratchpad/project-design.md`) did not exist when this was written.

---

## 1. On-disk session store

### Layout

[DOC] `~/.claude/projects/<project>/<session-id>.jsonl`. `<project>` = absolute cwd with every non-alphanumeric char replaced by `-` (`/home/u/Projects/claudeHQ` -> `-home-u-Projects-claudeHQ`). Names over 200 chars are truncated to 200 + a hash of the full path. The mapping is lossy (`/a/b-c` and `/a/b/c` collide), so never derive cwd from the slug; read `cwd` from the entries.
[DOC] Relocation: `CLAUDE_CONFIG_DIR` moves everything; `CLAUDE_CODE_PROJECT_DIR_NAME` (v2.1.234+, only with `CLAUDE_CONFIG_DIR`) pins the project dir name.
[DOC] `/cd` moves a session's transcript to the new directory's project storage.

Per-session sidecars [DOC + LOCAL]:
| Path | Contents |
|---|---|
| `projects/<p>/<sid>.jsonl` | main transcript |
| `projects/<p>/<sid>.orphaned-<ts>-<sfx>.jsonl`, `<sid>.jsonl.superseded-<ts>` | set-aside earlier transcripts; not in picker |
| `projects/<p>/<sid>/subagents/agent-<id>.jsonl` + `agent-<id>.meta.json` | subagent transcripts, same format. [LOCAL] also `subagents/workflows/wf_<id>/agent-<id>.jsonl` |
| `projects/<p>/<sid>/tool-results/` | large tool outputs spilled to files (`toolu_*.txt`, `b*.txt`) |
| `projects/<p>/<sid>/workflows/` [LOCAL] | workflow run JSON + scripts |
| `projects/<p>/<sid>/mcp-tasks/` | MCP task resume state |
| `projects/<p>/memory/` | auto memory (not session data, not swept) |
| `file-history/<sid>/<hash>@vN` | pre-edit file snapshots for /rewind |
| `session-env/<sid>/`, `tasks/session-<sid8>/`, `plans/`, `paste-cache/`, `uploads/<sid>/` | misc per-session state |
| `sessions/<pid>.json` | one file per RUNNING session (liveness), removed on exit |
| `jobs/<shortid>/state.json`, `daemon/roster.json`, `daemon.log` | background-session supervisor state; docs say not a stable interface, use `claude agents --json --all` |
| `history.jsonl` | every typed prompt: keys `display, pastedContents, project, sessionId, timestamp` [LOCAL]; kept until deleted (not swept) |

No sqlite/index file exists [LOCAL: no `*.sqlite`/`*.db` under `~/.claude` depth 2]. The picker/`listSessions()` scan the JSONL files. `stats-cache.json` (aggregated /usage totals) is documented but absent here.

subagent `meta.json` keys [LOCAL]: `agentType, isBuiltIn, description, toolUseId, spawnDepth, requestShape, requestNonInteractive, model, modelNotNamed, pickedEffortModel, finished`.
`sessions/<pid>.json` keys [LOCAL]: `pid, sessionId, cwd, startedAt, procStart, version, kind, entrypoint, name, nameSource, nameSince, status, updatedAt, statusUpdatedAt, sessionSince, formerNames[{name,until,sessionId}], bridgeSessionId, messagingSocketPath, peerProtocol, peerFeatures`.

### Entry types [LOCAL, v2.1.332–2.1.346, 237 main transcripts]

Docs warn: "The entry format is internal to Claude Code and changes between versions, so scripts that parse these files directly can break on any release." Parse defensively (Zod `.passthrough()`, unknown `type` -> keep raw, never throw).

Conversation entries (carry the common envelope `uuid, parentUuid, timestamp (ISO), sessionId, cwd, gitBranch, version, isSidechain, userType, entrypoint` plus sometimes `slug`, `session_id`):

- `user` — `message{role,content}`; content is a string (typed prompt) or blocks `text | tool_result | image`. Extra: `promptId, toolUseResult, sourceToolAssistantUUID, permissionMode, isMeta, isCompactSummary, isVisibleInTranscriptOnly, origin, promptSource, scheduledTaskId, invokedSkill`.
- `assistant` — `message{id, model, role, content[text|thinking|tool_use], stop_reason, usage{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, cache_creation, service_tier, server_tool_use, iterations, speed...}}`, `requestId, requestedModel, effort, isApiErrorMessage, apiErrorStatus`.
- `system` — `subtype`: `compact_boundary` (`compactMetadata{trigger, preTokens, postTokens, cumulativeDroppedTokens, durationMs, preservedSegment{headUuid,anchorUuid,tailUuid}, preservedMessages}`, `parentUuid:null`, `logicalParentUuid`), `turn_duration` (`durationMs, messageCount`), `stop_hook_summary`, `away_summary`, `local_command`, `scheduled_task_fire`, `informational`, `bridge_status`, `agents_killed`.
- `attachment` — injected context (instruction files, hook output, etc.), 23% of bytes.

Metadata entries (keyed by `sessionId`, no uuid chain; last one wins):

- `ai-title{aiTitle}` — generated title. `agent-name{agentName}` — display name. Custom title: docs say `renameSession()` "append[s] a custom-title entry"; **no `custom-title`, `summary` or `tag` entries exist in any local transcript [UNVERIFIED shape]** — on this machine no session was renamed.
- `last-prompt{lastPrompt, leafUuid}`, `mode{mode}`, `permission-mode{permissionMode}`, `tools-used{tools}`.
- `cost-state{totalCostUSD, totalAPIDuration, totalToolDuration, totalDuration, totalLinesAdded, totalLinesRemoved, startTime, modelUsage{<model>:{inputTokens, outputTokens, thinkingTokens, cacheReadInputTokens, cacheCreationInputTokens, webSearchRequests, costUSD}}}` — present in only ~150 of 237 files' recent sample, so fall back to summing `assistant.message.usage`.
- `derived-from{sessions:[{type:'claude_code_session', id, via}]}` — parent link. `via` values seen: `compact`, `clear`, `subprocess`, `resume`, `launch`. This is the lineage edge for /clear successors and forks.
- `session-owner{accountUuid, organizationUuid, via}` — account that owns the session.
- `pr-link{prNumber, prUrl, prRepository, timestamp}` — powers `--from-pr`.
- `bridge-session{bridgeSessionId, ...}` — Remote Control linkage. `frame-link`, `artifact-*` — artifacts.
- `file-history-snapshot{messageId, snapshot, isSnapshotUpdate}`, `file-history-delta{...}` — checkpoint index pointing into `file-history/<sid>/`.
- `queue-operation{operation, timestamp, content}` — queued prompts.
- `api-request`, `api-request-blob`, `api-request-shape`, `api-request-route` — records of the requests sent to the model, including **system prompt and tool definitions** (docs confirm). 24% of bytes; skip for the UI, and note they contain instruction-file text.
- `data-flow-records`, `data-flow-incomplete`, `atis-latch` — internal.

Observations [LOCAL]:

- One file = one `sessionId`; filename always equals the sessionId (0 exceptions in 237).
- `isSidechain` is never true in main files now; subagents live in separate files. Older versions inlined sidechains [UNVERIFIED for this machine].
- `entrypoint` values: `cli`, `sdk-cli`. Useful to label "started outside claudeHQ".
- Sizes: main transcripts 695 MB total, median 0.9 MB, p95 15 MB, max 65 MB. **Subagent transcripts: 4,790 files, 4.3 GB** (6x the main transcripts). `tool-results/`: 59 MB.
- Byte share in main files: user 27% (mostly tool_result), attachment 23%, assistant 19%, api-request\* 24%.

### Fields usable for a hub index

`sessionId` (filename), `cwd` (may change mid-file via /cd or worktree), `gitBranch`, `version`, first/last `timestamp`, `entrypoint`, `message.model`, `usage` tokens, `cost-state.totalCostUSD`, `aiTitle` / custom title / `agentName`, first user string prompt, `lastPrompt`, `derived-from` parents, `pr-link`, `session-owner.accountUuid`, compaction count, subagent count (list `subagents/`), file size + mtime.
The SDK's `SDKSessionInfo` exposes a stable subset: `sessionId, summary, lastModified, fileSize, customTitle, firstPrompt, gitBranch, cwd, tag, createdAt`.

### Retention

[DOC] `cleanupPeriodDays` in `settings.json`: default **30**, minimum 1, `0` is a validation error. Sweep deletes transcripts, subagents, tool-results, `file-history/`, plans, paste-cache, session-env, tasks, etc. once older than the cutoff. Not swept: `history.jsonl`, auto memory, `sessions/`. Sweep is skipped in `--bare` mode and paused if settings can't be parsed; managed settings win. Desktop/Cowork transcripts are kept at any age unless `desktopSessionCleanupPeriodDays` is set (v2.1.248+).
[LOCAL] `cleanupPeriodDays` is unset here; oldest transcript is 27 days old while `history.jsonl` reaches back 169 days. **Sessions older than 30 days are already gone on this machine.** For "know everything about past sessions" either raise `cleanupPeriodDays` on every machine (e.g. 3650) or have the agent ship transcripts to the hub before the sweep. Changing the setting is a user-config change on each machine; needs the owner's consent.
[DOC] `claude purge [path] [--all] [--dry-run] [-y]` deletes a project's transcripts, tasks, file-history, history lines (was `claude project purge` before v2.1.288).
[DOC] Suppress persistence: `CLAUDE_CODE_SKIP_PROMPT_HISTORY`, `--no-session-persistence` (with `-p`), SDK `persistSession:false`. Such sessions never reach disk and cannot be indexed or resumed.

### Checkpoints

[DOC] File edits by Claude's edit tools are snapshotted per prompt into `file-history/<sid>/`; 100 most recent checkpoints kept; survive resume; swept with `cleanupPeriodDays`. Bash-only changes and most subagent edits are not tracked. `/rewind` (alias `/undo`) restores code and/or conversation. A hub copy of a transcript without `file-history/` can be resumed but cannot rewind code.

---

## 2. Resume mechanics

### CLI [DOC + `claude --help` on 2.1.346]

| Command                                          | Behaviour                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `claude -c` / `--continue`                       | most recent session in cwd (skips `-p`, SDK and `/loop` sessions unless `-p --continue`)                                                                                                                                                                   |
| `claude -r` / `--resume`                         | picker; `Ctrl+A` all projects, `Ctrl+W` all worktrees, `Ctrl+B` branch filter, `Ctrl+R` rename, Space preview                                                                                                                                              |
| `claude --resume <session-id>`                   | works from **any directory**: looks in current project + worktrees, then every other project on the machine (v2.1.223+). Resolves cross-project only if exactly one project holds that ID, so a duplicated copy => `No conversation found with session ID` |
| `claude --resume <name>`                         | by custom name or generated title, within current repo + worktrees                                                                                                                                                                                         |
| `claude --resume <abs path to .jsonl>`           | resumes the transcript file at that path                                                                                                                                                                                                                   |
| `claude --from-pr <n                             | url>`                                                                                                                                                                                                                                                      | picker filtered to sessions linked to a PR |
| `--fork-session`                                 | with `--resume`/`--continue`: new session ID, original untouched                                                                                                                                                                                           |
| `--session-id <uuid>`                            | choose the ID for a new session                                                                                                                                                                                                                            |
| `-n/--name`, `/rename`, `/clear <name>`          | custom name; usable as a resume handle                                                                                                                                                                                                                     |
| `/resume [name                                   | id]`, `/branch [name]`                                                                                                                                                                                                                                     | in-session switch / fork                   |
| `-p --resume <id> "prompt" --output-format json` | headless follow-up to an old session (e.g. "summarize what we changed")                                                                                                                                                                                    |
| `--allow-account-switch`                         | needed (print mode only) to continue a session started under another account/API key                                                                                                                                                                       |
| `--desktop --resume <id>`                        | open in Claude Desktop                                                                                                                                                                                                                                     |

Restored on resume: history (post-compaction chain), model, permission mode (rules vary by path; `bypassPermissions` is NOT restored), active goal, session cron tasks. Not restored: `--mcp-config`, `--plugin-dir`, `--add-dir`, `--settings`, `--tools`/`--allowedTools`, background bash/subagents. Pass them again.
A "Resume this conversation?" usage-estimate dialog can appear on Pro/Max/Ultra for long conversations after a break — an interactive prompt that a tmux-hosted resume must expect.

### Background sessions (verified in `claude --help`)

`--bg` help text: "With --resume <session-id>, continues that session in the background under the same ID, or starts a copy and says so when the session is already running".
[DOC] `claude --resume <uuid> --bg "prompt"` continues in place (v2.1.257+) or prints a `note:` and starts a copy. `--bg` with `--continue`, bare `--resume`, a name, or a file path ALWAYS starts a copy; add `--fork-session` to make that explicit. `--bg` + `-p` is rejected. Output: `backgrounded · <shortid> · <name>`.
`claude agents --json [--all] [--cwd <p>]` fields: `cwd, kind (interactive|background), startedAt`, `id` (short, bg only), `state` (working|blocked|done|failed|stopped), `pid`, `status` (busy|waiting|idle), `waitingFor`, `sessionId` (full UUID for --resume), `name`. This is the supported liveness source.
`claude attach|logs|stop|rm|respawn <shortid>`; `rm` and `stop` keep the transcript; `claude --resume` on a still-running bg session attaches to it instead of loading the transcript (v2.1.285+), unless config/output flags are passed, in which case it exits 1.
Idle bg processes are stopped after about an hour unattached; conversation stays on disk. Machine reboot stops running sessions.
claudeHQ already uses both: `/home/lasswellt/Projects/claudeHQ/packages/agent/src/agent-view.ts` (`claude agents --json`, `claude --resume <id> --bg -- <text>`) and `/home/lasswellt/Projects/claudeHQ/packages/agent/src/rehost.ts` (`tmux new-session ... claude --resume <id>`).

### Different cwd / another machine

[DOC] Same machine: `--resume <id>` from any directory. If the original project dir no longer exists, the picker resumes in the current directory.
[DOC] Another machine: "Session files are local to the machine that created them." Supported route: copy `<sid>.jsonl` "inside any directory under `~/.claude/projects/` on the new host before calling resume" (pre-v2.1.223 it had to be the matching `<encoded-cwd>` dir). Copy `<sid>/subagents/` too if subagent context matters.
[UNVERIFIED] Which cwd a moved session runs in, and how absolute paths baked into the history behave when the repo lives at a different path; safest is to place the file under the slug of the target cwd and launch from that cwd. To make it show in the picker and `--continue` it must sit in the matching slug dir.
[DOC] SDK alternative: `sessionStore` adapter; store key derives from cwd, so resume from a matching cwd.
[DOC] Docs' own advice: "Don't rely on session resume ... capture results as application state and pass them into a fresh session" is often more robust than shipping transcripts.

### Teleport / Remote Control

[DOC] `claude --teleport [id]`, `/teleport` (`/tp`): pulls a **cloud** session into the terminal as a local copy. One-way (cloud -> terminal); needs claude.ai auth, clean git state, same repo, pushed branch. `--cloud` creates a cloud session; an existing local session cannot be pushed to the cloud.
[DOC] Remote Control (`claude remote-control`, `--remote-control [name]`, `/remote-control`): the session keeps running locally; claude.ai/mobile steer it. Subscription only (no API key). While connected, the transcript is also stored on Anthropic servers. Server mode `--spawn same-dir|worktree|session`, `--capacity` (default 32). Neither feature moves a local session between two of the owner's machines.

### Agent SDK (names verified in docs; SDK is NOT a dependency of claudeHQ today)

TypeScript `@anthropic-ai/claude-agent-sdk`:

- Options: `resume: string`, `resumeSessionAt: string` (message UUID), `continue: boolean`, `forkSession: boolean`, `sessionId: string`, `persistSession: boolean`, `sessionStore: SessionStore`, `enableFileCheckpointing: boolean`.
- `listSessions(options?: {dir?, limit?, includeWorktrees?}): Promise<SDKSessionInfo[]>`
- `getSessionMessages(sessionId, {dir?, limit?, offset?, includeSystemMessages?}): Promise<SessionMessage[]>` — returns the **post-compaction chain**, not raw history. `SessionMessage{type: user|assistant|system, uuid, session_id, message, parent_tool_use_id, parent_agent_id}`.
- `getSessionInfo(sessionId, {dir?})` (SDK v0.3.326+), `renameSession(sessionId, title)`, `tagSession(sessionId, tag|null)`, `forkSession(sessionId, {dir?, upToMessageId?, title?}) -> {sessionId}`.
- `deleteSession()`, `listSubagents()`, `getSubagentMessages()` are named on the session-storage page; signatures not read [UNVERIFIED].
  Python `claude_agent_sdk`: `resume`, `continue_conversation`, `fork_session`, `session_store`; `list_sessions()`, `get_session_messages()`, `get_session_info()`, `rename_session()`, `tag_session()`; `*_from_store` / `*_via_store` variants.
  `SessionStore`: `append(key, entries)`, `load(key)` required; `listSessions`, `listSessionSummaries`, `delete`, `listSubkeys` optional; `SessionKey{projectKey, sessionId, subpath?}`. Mirror is best-effort (3 attempts, then a `mirror_error` system message), dedupe by `entry.uuid`. Reference adapters: S3, Redis, Postgres (examples, not packages). It only mirrors sessions run through the SDK `query()`, so it does not capture plain-terminal sessions.

---

## 3. Hooks for history capture [DOC]

Common input on every event: `session_id, transcript_path, cwd, permission_mode, hook_event_name`, plus `prompt_id`, `scratchpad_dir` (v2.1.257+), `effort`, and `agent_id`/`agent_type` inside subagents.

| Event                            | Extra fields                                                                                   | Notes                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionStart`                   | `source`: `startup                                                                             | resume                                          | clear  | compact           | fork`; `model`(optional);`agent_type`; `session_title`(custom titles only); on resume/fork v2.1.251+:`seconds_since_last_response, context_tokens, prompt_cache_likely_expired, estimated_cache_write_usd` | supports only `command` and `mcp_tool` hook types (no `http`); gets `CLAUDE_ENV_FILE`                                                                                        |
| `UserPromptSubmit`               | `prompt`, `session_title`                                                                      | 30 s default timeout; exit 2 blocks             |
| `Stop`                           | `stop_hook_active, last_assistant_message, background_tasks[], session_crons[]`                | fires per turn; best "session went idle" signal |
| `StopFailure`                    | `error` (rate_limit, authentication_failed, billing_error, server_error, ...), `error_details` |                                                 |
| `SubagentStart` / `SubagentStop` | `agent_id, agent_type`; Stop adds `agent_transcript_path, last_assistant_message`              |                                                 |
| `PreCompact`                     | `trigger`: `manual                                                                             | auto`, `custom_instructions`                    |        |
| `PostCompact`                    | `trigger`, `compact_summary`                                                                   |                                                 |
| `SessionEnd`                     | `reason`: `clear                                                                               | resume                                          | logout | prompt_input_exit | other`                                                                                                                                                                                                     | default **1.5 s** total budget; raise with per-hook `timeout` (up to 60 s) or `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`; `command`, `http`, `mcp_tool` types; output ignored |
| `CwdChanged`                     | `old_cwd, new_cwd`                                                                             |                                                 |

Hook types: `command`, `http` (POSTs the JSON; `headers` with `allowedEnvVars`), `mcp_tool`, `prompt`, `agent`; `async: true` for command hooks. 35 events exist in total.
Caveats: `--bare` skips user hooks; `/clear` ends one session ID (`SessionEnd reason=clear`) and starts another (`SessionStart source=clear`) — the old transcript stays and is resumable. A crash or SIGKILL fires no `SessionEnd`, so hooks are a low-latency trigger, never the only capture path. This machine's `~/.claude/settings.json` already registers hooks for SessionStart, SessionEnd, Stop, StopFailure, PreCompact, UserPromptSubmit, Notification, SubagentStart/Stop, Pre/PostToolUse, PermissionRequest [LOCAL, keys only]; hub side is `/home/lasswellt/Projects/claudeHQ/packages/hub/src/routes/hooks.ts`.

---

## 4. OpenTelemetry [DOC]

Enable: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_ENDPOINT`. Traces (beta): `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_TRACES_EXPORTER`.
Metrics: `claude_code.session.count`, `.token.usage` (type input/output/cacheRead/cacheCreation), `.cost.usage` (USD), `.lines_of_code.count`, `.commit.count`, `.pull_request.count`, `.code_edit_tool.decision`, `.active_time.total`.
Events: `claude_code.user_prompt`, `.assistant_response`, `.tool_result`, `.tool_decision`, `.api_request` (model, cost_usd, tokens, duration_ms), `.api_error`, `.api_refusal`, `.api_request_body`/`.api_response_body`, `.subagent_completed`, `.mcp_server_connection`, `.plugin_loaded`, `retention_sweep` (attributes not read [UNVERIFIED]).
Attributes: `session.id` (replaced by `/clear`), `user.account_uuid`, `organization.id`, `user.email`, `terminal.type`; `app.version` only with `OTEL_METRICS_INCLUDE_VERSION=true`; events carry `prompt.id`, `event.sequence`, `message.uuid` (matches the transcript entry uuid), `request_id`.
Content is redacted by default; opt in with `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT` (needs tracing), `OTEL_LOG_RAW_API_BODIES`.
Assessment: good for live cost/tokens/activity across every session on a machine including plain-terminal ones (hub already has `/home/lasswellt/Projects/claudeHQ/packages/hub/src/costs/telemetry.ts`). It is a forward-only stream: no backfill of past sessions, no resumable artifact, lossy if the hub is down. Not a substitute for the JSONL. That `session.id` equals the transcript UUID is not stated outright in the docs [UNVERIFIED, likely].

---

## 5. Pitfalls

1. **Resuming a live session.** Two processes on one session ID both append to one transcript and "messages from one of them can be missing" later [DOC]. Before resuming, check `claude agents --json --all` and `~/.claude/sessions/*.json` on the owning machine; if live, attach instead, or use `--fork-session`. With `--bg`, Claude Code itself falls back to a copy and prints a `note:`; parse the printed ID, since the session the dashboard ends up on may not be the one requested. No cross-machine lock exists: if the hub copies a transcript to machine B while machine A still runs it, the histories diverge under one ID. Fork on cross-machine resume.
2. **Format/version skew.** Internal format, 9 CLI versions in 27 days here. Newer transcripts on an older CLI (machine B behind machine A) may fail or drop entries [UNVERIFIED]. Store `version`, keep raw lines, tolerate unknown types, and surface a version mismatch before a cross-machine resume.
3. **Compaction.** The file keeps pre-compaction messages; `compact_boundary` has `parentUuid:null` + `logicalParentUuid`, followed by a `user` entry with `isCompactSummary`. Resume and `getSessionMessages()` only see the post-compaction chain (docs: 503 raw entries -> 18 messages). A history viewer should read the raw file and render boundaries; a "what Claude remembers" view should use the chain.
4. **/clear.** Creates a new session ID and file; the old one stays resumable. `derived-from` (`via: clear`) on the new file links back. Index both and show them as a chain. OTel `session.id` also changes.
5. **Size.** Main files up to 65 MB; subagent transcripts are 6x the main volume (4.3 GB here); 5.1 GB total for 27 days. Index incrementally by byte offset (append-only, but files can be replaced: watch for `.superseded-*` / `.orphaned-*` and for size shrinking), store metadata + searchable text in SQLite (FTS5), and ship raw bytes compressed and lazily. Skip `api-request*`, `data-flow-records`, `attachment` for search. The agent's current reader caps at 2 MB (`/home/lasswellt/Projects/claudeHQ/packages/agent/src/transcript.ts`).
6. **Secrets.** Docs: transcripts are plaintext; "If a tool reads a `.env` file or a command prints a credential, that value is written to" the transcript, along with the system prompt, tool definitions, CLAUDE.md, pasted text. `history.jsonl` and `tool-results/` likewise. Uploading to a hub centralises all of it: keep raw transcripts on the machine by default and upload only an index, or redact on the agent before upload (redaction breaks byte-faithful resume, so a redacted copy is for reading only), encrypt at rest, gate behind auth, and honour `claude purge` / deletion.
7. **Retention.** 30-day sweep deletes transcripts, subagents and file-history. Anything not captured by then is gone; only `history.jsonl` prompts survive.
8. **Sessions that never hit disk or the picker.** `-p`/SDK/`/loop` sessions are hidden from the picker and `--continue` but exist on disk and resume by ID. `--no-session-persistence` / `CLAUDE_CODE_SKIP_PROMPT_HISTORY` sessions leave nothing. Sessions started inside another session are hidden unless `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`.
9. **Account ownership.** `session-owner.accountUuid` is recorded; continuing under another account needs `--allow-account-switch` (print mode only). Matters if machines are logged in to different accounts.
10. **Resume is not a full restore.** MCP config, plugins, add-dirs, tool allowlists, bypass-permissions mode must be re-passed; background tasks are gone; a usage-estimate dialog may block an unattended tmux resume; prompt cache is cold, so the first turn of a long old session is expensive (`estimated_cache_write_usd` is in the SessionStart hook payload).
11. **Custom names.** Not seen locally; generated titles (`ai-title`) are appended repeatedly, last wins. `-p` runs get no generated title.

---

## Implications for claudeHQ (brief)

- Source of truth for "every past session, including ones started outside claudeHQ" = an agent-side scanner over `~/.claude/projects/*/*.jsonl` (+ `subagents/`), reconciled with `claude agents --json --all` for liveness. Hooks (`SessionStart`, `Stop`, `SessionEnd`, `PostCompact`) only tell the agent when to rescan a given `transcript_path`; OTel supplies live cost.
- Identity: `(machineId, sessionId)`; project = `cwd`/git remote from entries, never the slug.
- Resume actions the dashboard can offer per session: attach (if live), resume in tmux (`claude --resume <id>`, existing `rehost.ts`), resume in background with a prompt (`claude --resume <id> --bg -- <text>`, existing `agent-view.ts`), fork (`--fork-session`), ask headlessly (`claude -p --resume <id> --output-format json`). Cross-machine resume = copy JSONL then fork; treat as an explicit, warned action.
- Using the Agent SDK's `listSessions()`/`getSessionMessages()` in the agent package would replace hand parsing for the stable fields, at the cost of a new dependency and of hiding pre-compaction history.
