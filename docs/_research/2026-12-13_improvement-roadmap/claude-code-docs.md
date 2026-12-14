# Claude Code / Agent SDK capabilities vs claudeHQ (researched 2026-12-13)

Docs base: https://code.claude.com/docs/en/ (index: https://code.claude.com/docs/llms.txt).
Latest Claude Code per changelog: **2.1.346 (2026-12-11)** — https://code.claude.com/docs/en/changelog.md
claudeHQ comments reference Claude Code 2.1.332 (agent-view.ts).
"UNVERIFIED" = not confirmed in the pages I read (pages were often truncated by the fetcher).

---

## 0. Headline finding in claudeHQ (code, not docs)

**The cost pipeline is dead code.** Nothing in production writes `session_costs`:

- `grep "INTO session_costs"` hits only tests (hub/src/**tests**/_, hub/src/costs/**tests**/_).
- hub/src/server.ts:179-187 says the consumer "lands with the stream-json parser integration (follow-up)".
- packages/agent/src/stream-json/parser.ts is not imported by anything outside its tests.
- hub/src/costs/telemetry.ts is an OTLP _exporter_ (hub -> collector), not a receiver.
- hub/src/costs/{pricing,formula}.ts reimplement a price table that Claude Code already computes.
  So budgets (budget-enforcer.ts, hard-stop.ts, scheduler/enforcement.ts), /api/costs/\* and the costs dashboard run on empty data for agent-view sessions. OpenTelemetry (section 4) is the direct fix.

---

## 1. Background sessions / agent view

Source: https://code.claude.com/docs/en/agent-view.md, https://code.claude.com/docs/en/cli-reference.md

Commands: `claude agents [--cwd <path>] [--json [--all]]`, `claude attach <id|name>`, `claude logs <id|name>`, `claude stop <id>` (alias `kill`), `claude respawn <id> | --all`, `claude rm <id>` (+ `--discard-unpushed`, `--force-remove-worktree`), `claude daemon status|logs|run|stop --any [--keep-workers]`. `claude daemon status` exits 1 if supervisor isn't running.

`claude agents --json` fields: `cwd`, `kind` (interactive|background), `startedAt` (ms); `id` (short id, background); `state` (working|blocked|done|failed|stopped); `pid` + `status` (busy|waiting|idle) when alive; `waitingFor` (permission prompt|input needed|sandbox request|worker request|dialog open); `sessionId`, `name`. Docs explicitly say `~/.claude/jobs/<id>/` is NOT a stable interface; poll `claude agents --json --all`.
No HTTP/socket API for the supervisor is documented (only CLI + Notification hook).

`--bg` notes: prompt positional; `--bg` + `-p` rejected; `--resume <id> --bg` with name/path/continue always copies; `--fork-session` to copy deliberately. Supervisor stops idle unattached sessions after ~1h (changelog 2.1.341: "usually stay ready for up to 4 hours"). Pinning (`Ctrl+T`) keeps them alive. Worktree isolation under `.claude/worktrees/` by default; `worktree.bgIsolation: "none"` disables. Env: `CLAUDE_JOB_DIR`, `CLAUDE_CONFIG_DIR` (separate supervisor), `CLAUDE_CODE_DISABLE_AGENT_VIEW`.
`--session-id <uuid>` exists as a global flag (cli-reference). Whether it combines with `--bg` to preassign the id: **UNVERIFIED**.

claudeHQ today (packages/agent/src/agent-view.ts):

- Uses `claude agents --json [--all] [--cwd]`, `claude --bg`, `claude stop`, `claude --resume <id> --bg` — good, documented interface.
- Scrapes: parses `backgrounded · <short id>` from stdout and diffs before/after lists to find the new session id; regex-scrapes `started a copy ... as <short>` on follow-up. Schema (`agentSessionSchema`) does not declare `id` (the documented short id) — `cliSessionRef` derives it by slicing the UUID.
- `status` default 'starting' when null; daemon.ts:741 does forward `waitingFor` to the hub attention engine (good).
- Not used: `claude logs`, `claude respawn`, `claude rm`, `claude daemon status` (agent/src/cli.ts:34 has a TODO for daemon status).
- Replies to bg sessions: bg-reply.ts attaches a PTY (`claude attach`) and types bracketed-paste keystrokes; falls back to `--resume --bg` (forks). That is terminal-driving, not an API.

## 2. Hooks

Source: https://code.claude.com/docs/en/hooks.md

34 events: SessionStart, Setup, UserPromptSubmit, UserPromptExpansion, PreSkillShellCommand, PreToolUse, PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, PostToolBatch, Notification, MessageDisplay, SubagentStart, SubagentStop, TaskCreated, TaskCompleted, Stop, StopFailure, Interrupt, TeammateIdle, InstructionsLoaded, ConfigChange, CwdChanged, DirectoryAdded, FileChanged, WorktreeCreate, WorktreeRemove, PreCompact, PostCompact, PreModelSwitch, PostModelSwitch, Elicitation, ElicitationResult, SessionEnd.

Hook types: `command`, `http`, `mcp_tool`, `prompt`, `agent` (experimental). `async: true` / `asyncRewake: true` for command hooks. HTTP hooks: `url`, `headers`, `allowedEnvVars`, `onFailure`; 2xx empty = success, 2xx JSON = decision, else non-blocking error. Managed policy `allowedHttpHookUrls`, `httpHookAllowedEnvVars`. Default timeout 600s for http. With Bash sandbox on, hook host must be in `sandbox.network.allowedDomains` (changelog 2.1.339).

Common input: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `permission_mode`, `effort`, `hook_event_name`, `agent_id`, `agent_type`; tool events add `tool_name`, `tool_input`, `tool_use_id`. Changelog 2.1.345: `model` and `context_window.context_window_size` added to tool, permission and Stop hook input.

PermissionRequest output: `hookSpecificOutput.decision = { behavior: allow|deny, updatedInput?, updatedPermissions? (allow), message?, interrupt? (deny) }`; input has optional `permission_suggestions`; no `tool_use_id`; exit 2 not a decision.
PreToolUse: `permissionDecision` allow|deny|ask|defer (+ `permissionDecisionReason`, `updatedInput`, `additionalContext`); `defer` requires `-p`.
Notification matcher values: permission_prompt, idle_prompt, auth_success, auth_storage_failure, elicitation_dialog, elicitation_url_dialog, elicitation_complete, elicitation_response, **agent_needs_input, agent_completed**, quota_auto_resume_fired/stale/disabled, plugin_notification. permission_prompt notification fires only after ~6s wait.
SessionStart input: `source` (startup|resume|clear|compact|fork), `model`, `agent_type`, `session_title`; on resume/fork also `seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired`, `estimated_cache_write_usd` (v2.1.251+). Output: `additionalContext`, `initialUserMessage`, `sessionTitle`, `watchPaths`, `reloadSkills`.
PostToolUse(+Failure): `duration_ms`. PostToolBatch: `tool_calls[]`.
Stop/SubagentStop/Notification/SessionEnd/StopFailure/Interrupt input field details: UNVERIFIED (truncated) — claudeHQ already parses `last_assistant_message`, `notification_type`, `reason`, `error`.

claudeHQ today: agent/src/hooks-config.ts installs **http** hooks (good, native) for 12 events: SessionStart, Stop, Notification, PreToolUse, PostToolUse, SubagentStart, SubagentStop, PreCompact, StopFailure, SessionEnd, UserPromptSubmit, PermissionRequest (300s). hub/src/routes/approvals.ts returns `decision.behavior` allow/deny + `message`; does not use `updatedInput`, `updatedPermissions`/`permission_suggestions`, or `interrupt`. hub/src/routes/hooks.ts pre-tool-use always returns `{status:'ok'}` ("approval system comes in EPIC-016") — note a 2xx JSON body is parsed with the hook schema; `{status:'ok'}` has no recognised fields so is harmless but noisy. Not installed: PermissionDenied, PostToolUseFailure, Interrupt, Elicitation, PostCompact, TaskCreated/Completed, CwdChanged, WorktreeCreate/Remove, Pre/PostModelSwitch. Hooks are written into the user's global ~/.claude/settings.json (could instead be passed per-session via `--settings` for sessions claudeHQ launches).

## 3. Remote Control, channels, cross-session messaging, cloud/teleport

- Remote Control — https://code.claude.com/docs/en/remote-control.md: `claude remote-control` (server mode, alias `claude rc`; `--spawn same-dir|worktree|session`, `--capacity N` default 32, `--session-id`, `--continue`, `--remote-control-session-name-prefix`), `claude --remote-control [name]` / `--rc`, `/remote-control`, setting `remoteControlAtStartup`. Needs claude.ai login (Pro/Max/Ultra/Team/Enterprise; API keys not supported). Mobile push notifications when active. Interaction with agent-view `--bg` sessions: not mentioned on the page (UNVERIFIED).
- Channels (research preview) — https://code.claude.com/docs/en/channels.md, https://code.claude.com/docs/en/channels-reference.md: an MCP server that pushes events into a running session; `claude --channels plugin:<name>@<marketplace>`; custom ones need `--dangerously-load-development-channels server:<name>` during preview or an org `allowedChannelPlugins` entry; optional **permission relay capability** lets the channel answer permission prompts remotely; managed `channelsEnabled`. Exact capability name / wire schema: see channels-reference (not fetched — UNVERIFIED).
- Cross-session messaging — https://code.claude.com/docs/en/cross-session-messaging.md: every session (incl. background and `-p`, not `--bare`) binds an inbox Unix socket; path in `CLAUDE_CODE_MESSAGING_SOCKET`, token in `CLAUDE_CODE_MESSAGING_TOKEN`, auth line `{"type":"auth","token":"..."}`; idle sessions start a new turn on delivery; settings `crossSessionInbound` accept|hold|refuse, `dialogExpiry`, `isolatePeerMachines`. Messages from peers cannot approve permission prompts and slash commands don't execute. The message line format after auth: UNVERIFIED (not shown). A process that is not a child of the session is treated as a peer.
- Cloud / teleport: `--cloud` (new cloud session, or queue a message into an existing one with `-p`), `--teleport` (pull cloud session local) — cli-reference.

claudeHQ today: none of these used. It implements its own mobile/remote dashboard, notifications, and keystroke-based reply.

## 4. OpenTelemetry

Source: https://code.claude.com/docs/en/monitoring-usage.md
Enable: `CLAUDE_CODE_ENABLE_TELEMETRY=1`; `OTEL_METRICS_EXPORTER` (otlp|prometheus|console|none), `OTEL_LOGS_EXPORTER` (otlp|console|none), `OTEL_TRACES_EXPORTER` (beta, also needs `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`), `OTEL_EXPORTER_OTLP_PROTOCOL` grpc|http/json|http/protobuf, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, intervals (`OTEL_METRIC_EXPORT_INTERVAL` 60000 default, `OTEL_LOGS_EXPORT_INTERVAL` 5000), `otelHeadersHelper` setting, `OTEL_RESOURCE_ATTRIBUTES` (e.g. machine id), `OTEL_RESOURCE_INCLUDE_HOST=1`.
Metrics: claude_code.session.count (start_type incl. agents_view), lines_of_code.count, pull_request.count, commit.count, **cost.usage** (USD; model, query_source, agent/skill/plugin/mcp attribution), **token.usage** (input/output/cacheRead/cacheCreation), code_edit_tool.decision, active_time.total.
Events (logs): claude_code.user_prompt, assistant_response, tool_result (tool_name, success, duration_ms, decision_type/source), **api_request** (model, cost_usd, input/output/cache tokens, duration_ms, ttft_ms), api_error, api_refusal, tool_decision, subagent_completed, etc. Every metric/event carries `session.id` (on by default); events carry `prompt.id`.
Changelog 2.1.345 added per-request cost and context window size to telemetry; 2.1.346 more span attrs.
=> A hub OTLP/HTTP-JSON receiver (POST /v1/logs, /v1/metrics) keyed by `session.id` replaces transcript/stream-json cost parsing and the local pricing table for every session kind, including agent-view. Agent installs the env via settings.json `env` block (agent-view doc recommends settings `env` for bg sessions since they inherit the dispatching shell env only partly).

## 5. Agent SDK (TypeScript) — `@anthropic-ai/claude-agent-sdk`

- Sessions: https://code.claude.com/docs/en/agent-sdk/sessions.md — `query({prompt, options})`, options `continue`, `resume`, `forkSession`, `persistSession:false`, `sessionStore`; helpers `listSessions()`, `getSessionMessages()`, `getSessionInfo()`, `renameSession()`, `tagSession()`. V2 `createSession()` API removed in 0.3.142.
- Approvals: https://code.claude.com/docs/en/agent-sdk/user-input.md — `canUseTool(toolName, input, {signal, suggestions, suppressAlwaysAllowRule...})` -> `{behavior:'allow', updatedInput, updatedPermissions}` | `{behavior:'deny', message}`; AskUserQuestion via same callback with `answers`; callback may pend indefinitely; for long waits use PreToolUse `defer`.
- Cost: https://code.claude.com/docs/en/agent-sdk/cost-tracking.md — result `total_cost_usd`, `usage`, `modelUsage` (per-model costUSD, costBasis); per-step usage dedupe by message id; estimates only.
- Also: streaming input https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode.md, hooks in SDK https://code.claude.com/docs/en/agent-sdk/hooks.md, file checkpointing https://code.claude.com/docs/en/agent-sdk/file-checkpointing.md, OTel https://code.claude.com/docs/en/agent-sdk/observability.md, hosting/secure deployment pages (not read in detail).
- Rate-limit event in SDK stream: UNVERIFIED.

claudeHQ today: SDK is **not a dependency** (no package.json hit). agent/src/approvals/canusetool-bridge.ts and hub/src/services/agent-sdk-client.ts are stubs/re-implementations ("The official SDK is not yet a dependency... filesystem fallback reads ~/.claude/projects/_.jsonl"). agent/src/transcript.ts scans every `projects/_`dir for`<id>.jsonl`—`getSessionMessages()` does this. node-pty is a dependency (pty-pool.ts, attach-pool.ts).

## 6. Settings, permissions, statusline, usage

- Statusline stdin JSON — https://code.claude.com/docs/en/statusline.md: `session_id`, `session_name`, `prompt_id`, `transcript_path`, `model`, `workspace.*`, `cost.total_cost_usd`, `cost.total_duration_ms`, `cost.total_lines_added/removed`, `context_window.*` (used_percentage etc.), **`rate_limits.five_hour.used_percentage/resets_at`, `rate_limits.seven_day.used_percentage/resets_at`**, spend_limit (gateway), `prompt_cache`, `pr.*`, `worktree.*`, `version`. This is the only documented source of subscription 5h/7d rate-limit percentages I found. Whether the statusline runs for unattached background sessions: UNVERIFIED (likely only while rendered).
- `/usage` runs immediately in agent view replies (agent-view.md); no machine-readable `/usage` output found (UNVERIFIED).
- Permission modes: default, plan, acceptEdits, auto, dontAsk, bypassPermissions (hooks.md common input; https://code.claude.com/docs/en/permission-modes.md). `-p` flags: `--permission-prompts none`, `--permission-prompt-tool mcp__s__t`, setting `permissions.denyInsteadOfPrompting` (https://code.claude.com/docs/en/headless.md).
- Managed settings: https://code.claude.com/docs/en/managed-settings.md, sandbox https://code.claude.com/docs/en/sandboxing.md, plugins/marketplaces https://code.claude.com/docs/en/plugins/overview.md — not researched in depth. A claudeHQ **plugin** (hooks + channel + statusline) distributed via a marketplace would be cleaner than editing ~/.claude/settings.json (idea; mechanics UNVERIFIED).

claudeHQ today: no statusline, no rate-limit tracking; container-pool.ts uses `--dangerously-skip-permissions`.

## 7. Checkpoints, worktrees, headless

- `--worktree/-w [name|#PR]` creates `<repo>/.claude/worktrees/<name>` (cli-reference; https://code.claude.com/docs/en/worktrees.md). Background sessions isolate automatically. claudeHQ has its own git-ops.ts / container-worktree.ts.
- Checkpointing: https://code.claude.com/docs/en/checkpointing.md (not read; UNVERIFIED details).
- Headless: `--output-format json|stream-json`, `--input-format stream-json`, `--include-partial-messages`, `--json-schema`, `--max-budget-usd` (print mode only), `--bare`, `system/init` `capabilities[]`, `system/api_retry` events, `permission_denials` in result (https://code.claude.com/docs/en/headless.md). No JSON-RPC server mode documented other than the SDK's own stream-json control protocol (UNVERIFIED as public contract).

---

## Ranked integration opportunities

1. **OTLP receiver in hub for cost/tokens/tool events** — fixes the dead session*costs pipeline for all session kinds; drop pricing.ts/formula.ts reimplementation. Docs: monitoring-usage.md. Touch: new hub/src/routes/otlp.ts, hub/src/costs/\*, hub/src/server.ts:179; agent hooks-config.ts (also write `env` block: CLAUDE_CODE_ENABLE_TELEMETRY, OTEL*\*\_EXPORTER=otlp, OTEL_EXPORTER_OTLP_PROTOCOL=http/json, endpoint=hub, OTEL_RESOURCE_ATTRIBUTES=chq.machine=...).
2. **Stop scraping `claude --bg` stdout** — add `id` to agentSessionSchema; try `--session-id <uuid>` with `--bg` to preassign (verify), use `--name`. agent-view.ts.
3. **Richer PermissionRequest decisions** — updatedInput (edit command before approve), updatedPermissions from permission_suggestions ("always allow"), interrupt on deny; AskUserQuestion answers. hub/src/routes/approvals.ts, shared protocol, dashboard approvals UI.
4. **Use more hook signals** — Notification `agent_needs_input`/`agent_completed`/quota\_\*; PermissionDenied, PostToolUseFailure, Interrupt, Elicitation, PostCompact; `model`+`context_window_size` on tool/Stop inputs; SessionStart `context_tokens`. hooks-config.ts EVENTS, hub/src/routes/hooks.ts, attention engine.
5. **Rate-limit/usage visibility via statusLine command** posting stdin JSON (rate_limits.five_hour/seven_day, context %, cost) to hub. New agent script + hooks-config.ts; hub route; dashboard.
6. **Supervisor lifecycle commands** — `claude daemon status` for health (cli.ts:34 TODO, health.ts), `claude respawn` after updates/auth issues, `claude logs` as cheap peek without attaching, `claude rm` for cleanup. agent-view.ts, health.ts.
7. **Replace keystroke-injection replies** with the session inbox socket (CLAUDE_CODE_MESSAGING_SOCKET) or a claudeHQ channel. Caveat: peer messages are not user consent; wire format UNVERIFIED. bg-reply.ts, attach-pool.ts.
8. **claudeHQ channel MCP server with permission relay** — push hub/dashboard messages and remote approvals into sessions (research preview; needs dev flag or org allowlist). New package piece in agent; agent-view.ts adds `--channels`.
9. **Adopt the TS Agent SDK for headless jobs** — replace stream-json/parser.ts, canusetool-bridge.ts stub, agent-sdk-client.ts filesystem scan, transcript.ts lookup with `query()`, `canUseTool`, `total_cost_usd/modelUsage`, `listSessions/getSessionMessages`. agent/src/session.ts, approvals/, hub/src/services/agent-sdk-client.ts.
10. **Ship as a plugin / per-session `--settings`** instead of mutating ~/.claude/settings.json; use managed `allowedHttpHookUrls`; optionally offer Remote Control (`--remote-control`/`remoteControlAtStartup`) for users who want the official mobile app alongside the dashboard. hooks-config.ts, agent-view.ts.
