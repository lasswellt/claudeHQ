# Roadmap item 10: cost ingestion (research, 2026-12-15)

Scope: why `session_costs` is empty, what the transcripts and OpenTelemetry offer, and a design sized into tasks.
Paths are relative to repo root unless absolute. [LOCAL] = measured on this machine's `~/.claude/projects` (structure and numbers only, no content). [DOC] = code.claude.com. [UNVERIFIED] = inferred.

## TL;DR

- Transcripts already carry an authoritative per-session cost: a `cost-state` entry with `totalCostUSD` and a per-model `modelUsage` map that includes cache tokens. 236 of 241 local transcripts have one. The agent scanner already parses it (`packages/agent/src/history-parse.ts:109-110,166-179`), ships `costUsd/inputTokens/outputTokens` in `HistorySummary` (`packages/shared/src/protocol.ts:500-502`), and the hub then **drops it** (`packages/hub/src/history-dal.ts:21`, "History cost is not written to session_costs").
- OTel gives live spend: `claude_code.cost.usage` and `claude_code.token.usage`, delta temporality by default, 60 s interval, tagged with `session.id` and `model`. The hub has an OTLP _exporter_ (`packages/hub/src/costs/telemetry.ts:67-86`), not a receiver.
- The budget code reads `session_costs.created_at` everywhere. A naive history backfill stamped "now" would trip today's budget. Fix: a cost ledger with `incurred_at` and a `source` column; budget queries count only `source='otel'`.
- Plan: migration 028 (ledger + new columns), hub ingest of transcript cost, hub OTLP/HTTP-JSON metrics receiver under `/hooks/otlp/`, agent sets OTel env at spawn and in `~/.claude/settings.json`, budget queries switch to the ledger. 9 tasks.

## 1. Transcripts (`~/.claude/projects/*/*.jsonl`)

### 1.1 `cost-state` entry [LOCAL]

241 files; 236 contain `cost-state`; 283 entries total; at most 5 per file, median 1. Position: mostly the last line (written at session exit; extra ones appear mid-file at resume points). `totalCostUSD` never decreased across consecutive entries in a file (47/47), so it is **cumulative: last entry wins**. `sessionId` equals the filename UUID in 283/283.

Keys (types):

- `type`, `sessionId` (str)
- `totalCostUSD` (float; int `0` in 12 cases), `modelCallCostUSD` (float, only 71/283, newer versions)
- `totalAPIDuration`, `totalAPIDurationWithoutRetries`, `totalToolDuration`, `totalDuration` (int ms)
- `totalLinesAdded`, `totalLinesRemoved` (int)
- `startTime` (int, epoch **ms**, e.g. 1.79e12)
- `hasUnknownModelCost` (bool; false in all 283)
- `modelUsage` (dict model-id -> object). Per-model keys, all int except costUSD:
  `inputTokens, outputTokens, thinkingTokens, cacheReadInputTokens, cacheCreationInputTokens, cacheCreationEphemeral5mInputTokens, cacheCreationEphemeral1hInputTokens, webSearchRequests, costUSD (float)`.
  Models seen: claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5, claude-fable-5-2, claude-fable-5-1 (several per session: side queries and subagents use other models).

### 1.2 Per-message `usage` [LOCAL]

`type:"assistant"` entries: `message.id`, `message.model`, `message.usage` with `input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens` (int), `cache_creation` (dict), `server_tool_use` (dict), `service_tier, inference_geo, speed` (str), `output_tokens_details` (dict), `iterations` (list), `fallback_credit` (null). No USD per message. Streamed chunks repeat `message.id` (dedupe by id, as the parser does).
There are also `api-request` entries (keys: `querySource, params, shapeHash, requestDigest, cacheControl, tail, thread, ...`): request metadata, no usage or cost.

### 1.3 Which is the session total

- Cost USD: `cost-state.totalCostUSD` (last entry). Tokens: sum over `modelUsage`. Models: keys of `modelUsage`.
- Summing `assistant.message.usage` in the main file **undercounts**: output tokens were 2–8% below `cost-state` for sessions with no subagents and 38% below for one with 43 subagent files. Even adding `<uuid>/subagents/*.jsonl` (main+subs 873k vs cost-state 996k) leaves a gap, so `cost-state` also counts side queries (titles, compaction, etc.). Use the summed fallback only when `cost-state` is missing (5 local files), mark it `estimated`, and never derive USD from it here (the hub's `pricing.ts` would be needed).
- `/clear` makes a new session id and file, so cost per file = cost per Claude session.

### 1.4 What the agent scanner does today

- `packages/agent/src/history-scanner.ts` walks transcripts; `history-worker.ts:39` `summarizeFile` streams each file; oversize lines (>1 MiB) are skipped unless they are a needed small type, and `cost-state` is in that list (`history-worker.ts:15-22`).
- `HistoryAccumulator` (`history-parse.ts:38`): `costState()` (`:166-179`) keeps `totalCostUSD` and sums only `inputTokens + outputTokens` from `modelUsage`; the fallback (`:151-160, 234-241`) sums only `input_tokens/output_tokens`. Cache, thinking, per-model and `startTime` are dropped.
- Wire: `historySummarySchema` (`packages/shared/src/protocol.ts:478-505`) has `costUsd`, `inputTokens`, `outputTokens` only. Hub: `agent-handler.ts:251` -> `ingestHistory` (`history-dal.ts:22`), which writes session metadata and **ignores cost** (`:21`).

Needs: (a) parser keeps cache-read/cache-creation/thinking totals, a per-model array `{model, costUsd, input, output, cacheRead, cacheCreation}` (cap ~8 entries), `costSource: 'cost-state'|'usage'`, and fixes the fallback to include cache tokens; (b) schema fields (all `.optional().catch(undefined)` like the rest); (c) `ingestHistory` writes the cost (section 4).

## 2. OpenTelemetry [DOC: https://code.claude.com/docs/en/monitoring-usage.md]

- Enable: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp` (also console|prometheus|none), `OTEL_LOGS_EXPORTER=otlp` (optional; only needed for events such as `claude_code.api_request`).
- Protocol: `OTEL_EXPORTER_OTLP_PROTOCOL` = `grpc` | `http/json` | `http/protobuf`; **default `http/protobuf`** for an http(s) endpoint (v2.1.323+), so `http/json` must be set explicitly. Per-signal: `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_HEADERS` (merged with `OTEL_EXPORTER_OTLP_HEADERS`). Same for LOGS and TRACES (beta).
- Temporality: `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` = `delta` (default) | `cumulative`.
- Intervals: `OTEL_METRIC_EXPORT_INTERVAL` 60000 ms default; `OTEL_LOGS_EXPORT_INTERVAL` 5000 ms.
- Metrics: `claude_code.cost.usage` (USD) with attrs `model, query_source, speed, effort, agent.name, skill.name, plugin.name, marketplace.name, mcp_server.name, mcp_tool.name`; `claude_code.token.usage` (tokens) with `type` = `input|output|cacheRead|cacheCreation` plus the same attrs. Others: `session.count` (`start_type` fresh|resume|continue|agents_view), `lines_of_code.count`, `commit.count`, `pull_request.count`, `code_edit_tool.decision`, `active_time.total`.
- Standard attrs: `session.id` and `ccr.session.id` (on; `OTEL_METRICS_INCLUDE_SESSION_ID=false` removes both), `user.account_uuid`/`user.account_id` (on), `app.version` (off; `OTEL_METRICS_INCLUDE_VERSION`), `app.entrypoint` (off), keys from `OTEL_RESOURCE_ATTRIBUTES` (on), always `organization.id, user.id, user.email, terminal.type`.
- Event `claude_code.api_request`: `model, cost_usd, cost_usd_micros, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cache_creation_5m_tokens, cache_creation_1h_tokens, duration_ms, ttft_ms, request_id, query_source, ...`.
- Where env may be set: shell/launching env, user `~/.claude/settings.json` `env`, managed settings, `--settings` file. **Project `.claude/settings*.json` is ignored for OTEL exporter vars**; managed settings override developer-set endpoint/credentials. `otelHeadersHelper` setting (script that prints headers) exists per prior research (`docs/_research/2026-12-13_improvement-roadmap/claude-code-docs.md:74`).
- `session.id` is "Claude Code's own session ID, which `/clear` replaces". The docs do not say it equals the transcript UUID [UNVERIFIED, very likely: transcript `cost-state.sessionId` == filename]. Task 5's test should confirm it once against a real session.

### 2.1 Minimum OTLP/HTTP JSON receiver

- `POST /hooks/otlp/v1/metrics`, `Content-Type: application/json`, body = `ExportMetricsServiceRequest` in OTLP JSON: `resourceMetrics[].resource.attributes[]`, `.scopeMetrics[].metrics[]` -> `{name, unit, sum:{aggregationTemporality (1=delta,2=cumulative), isMonotonic, dataPoints[]}}`; data point `{attributes:[{key, value:{stringValue|intValue|doubleValue}}], startTimeUnixNano, timeUnixNano, asDouble | asInt}`. Note `asInt`/`intValue`/`*TimeUnixNano` are int64 and arrive as **JSON strings**. Spec: https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding.
- Keep only `claude_code.cost.usage` and `claude_code.token.usage`; read attrs `session.id`, `model`, `type`. Ignore other metrics. Respond `200 {}` (an empty `ExportMetricsServiceResponse`), `400` on a schema failure. Zod-parse a loose schema (passthrough for unknown fields).
- Mount under `/hooks/` so it reuses the hook token check and the 6000/min hook rate limit (`packages/hub/src/server.ts:148-172`) and the JSON parser (`server.ts:342`). Use the per-signal endpoint var, which is used verbatim: `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=<hub>/hooks/otlp/v1/metrics`. Auth: `OTEL_EXPORTER_OTLP_METRICS_HEADERS=x-hook-token=<token>,x-chq-machine=<id>`.
- Skip `/v1/logs` in v1: metrics are enough for cost and tokens. Add logs later for per-request `api_request` rows.
- Delta handling: each data point = spend between `startTimeUnixNano` and `timeUnixNano`. Insert a ledger row per (session, model, interval); dedupe on `(session_id, model, metric, start_ns, end_ns)` with `INSERT OR IGNORE` so an exporter retry is harmless.

### 2.2 Can the agent set the env?

- PTY sessions (`claude -p ...`): `packages/agent/src/pty-pool.ts:53-66` builds `PtySessionOptions` without `env`; `PtySession.spawn` already merges `env` via `childEnv(process.env, env)` (`packages/agent/src/session.ts:88-96`). Adding OTel vars there is one line. `CHQ_HOOK_TOKEN` is kept in child envs (`child-env.ts:7`), so the header can be built at spawn and never written to disk.
- `claude --bg` (`agent-view.ts:126-137`, follow-ups `:210-233`, resume `resume.ts`): run via `runClaudeCli` with `env: childEnv()` (`agent-view.ts:67`). The backgrounded session runs under Claude's supervisor; whether it inherits the dispatching env is [UNVERIFIED]. Prior research says bg sessions inherit the shell env only partly and recommends the settings `env` block (`claude-code-docs.md:78`).
- Attach (`attach-pool.ts:80-108`) runs `claude attach <id>`: a client to an existing process, so env set here does nothing.
- Therefore set OTel in **user settings `env`** too: `hooks-config.ts:152` already edits `~/.claude/settings.json` at daemon start (`daemon.ts:241`). Write non-secret vars there (enable flag, exporter, protocol, endpoint, `OTEL_METRIC_EXPORT_INTERVAL=15000`), and put the token behind `otelHeadersHelper` pointing at an agent-installed script that reads a 0600 token file. Never write the token into settings.json (same rule as the hooks, `hooks-config.ts:148-150`). `removeHooksConfig` must also strip the env keys it owns.
- Missed sessions: sessions on machines without the agent; sessions where managed settings or the launching shell override the vars; sessions started before the settings change (env is read at startup); any session while the hub is unreachable (OTel is lossy, no backfill). Transcript `cost-state` covers all of these after the fact, so the session total is always reconciled; only _live_ budget enforcement is affected. Very short `-p` runs depend on an exit flush [UNVERIFIED]; `cost-state` covers them too.

## 3. Hub today

- Schema: `session_costs` (`packages/hub/src/migrations/009_workforce_intelligence.sql:2-15`), one row per `session_id` (PK, FK -> `sessions(id)`, `foreign_keys=ON` in `db.ts:18`), columns model, input/output/thinking/cache_read/cache_write tokens, cost_usd, duration_ms, num_turns, stop_reason, `created_at DEFAULT unixepoch()`. `budget_config` (`009:18-25`; `hard_stop` from `015_budget_hard_stop.sql:7`), `budget_threshold_events` (`014_budget_threshold_events.sql:7`). `sessions.max_cost_usd` (per-session cap, set via `routes/sessions.ts:63,189`). Latest migration is `027_session_projects.sql`, so the next is **028**.
- Writers: none in production. Only tests insert into `session_costs` (roadmap `claude-code-docs.md:12-19`).
- Readers, all keyed on `created_at`:
  - `routes/costs.ts:13-41`: `/api/costs/summary`, `/by-repo` (via jobs -> repos; history/attach sessions have no job, so they never show here), `/by-machine`, `/daily`, `/export` (`:130-160`). `/budget` GET/PUT (`:90-117`), `/estimate` (`:119`, token counter).
  - `costs/hard-stop.ts:29-65`: monthly sum vs `global_daily_usd*30`; called by `POST /api/sessions` (`routes/sessions.ts:151-162`, 402). The **only live budget gate**.
  - `scheduler/enforcement.ts:72-115`: per-session `SUM(cost_usd) > max_cost_usd` kills a running session (sweeper started in `server.ts:415`).
  - `scheduler.ts:26-31,98-132` `checkBudget` and `costs/budget-enforcer.ts:67` (threshold notifications): **no production callers** (grep).
- Routes are behind `featuresCosts` (default false, `packages/shared/src/config.ts:48`; `server.ts:403`). Dashboard: `packages/dashboard/app/pages/costs/index.vue:22-48` fetches summary/by-repo/by-machine/daily; the nav hides it unless the feature is on (`dashboard/app/stores/features.ts:15,35`).
- `costs/pricing.ts`, `formula.ts`, `token-counter.ts` reimplement pricing; not needed once Claude Code's own USD is ingested (keep `token-counter` for `/estimate`).

Keeping history out of today's budget: all budget queries sum `created_at >= periodStart`. If history ingest writes with `created_at = now`, the first scan puts months of spend into today. Rule: **budgets count only live telemetry (`source='otel'`) by when it was incurred**; transcript cost is stamped with the session's own time and never counted.

## 4. Recommendation

### 4.1 Data model (migration `028_cost_ingestion.sql`)

```sql
-- Append-only ledger. No FK: OTel may arrive before the session row exists.
CREATE TABLE cost_ledger (
  id INTEGER PRIMARY KEY,
  claude_session_id TEXT NOT NULL,     -- OTel session.id / transcript uuid
  machine_id TEXT,                     -- x-chq-machine header or scan machine
  model TEXT NOT NULL DEFAULT 'unknown',
  source TEXT NOT NULL CHECK (source IN ('otel','transcript')),
  start_ns TEXT, end_ns TEXT,          -- OTel interval, dedupe key
  incurred_at INTEGER NOT NULL,        -- epoch s: OTel timeUnixNano / transcript last_message_at
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  UNIQUE (claude_session_id, model, source, start_ns, end_ns)
);
CREATE INDEX idx_cost_ledger_budget ON cost_ledger(source, incurred_at);
CREATE INDEX idx_cost_ledger_session ON cost_ledger(claude_session_id);
ALTER TABLE session_costs ADD COLUMN source TEXT NOT NULL DEFAULT 'otel';  -- otel | transcript | usage-estimate
ALTER TABLE session_costs ADD COLUMN incurred_at INTEGER;                 -- session's last activity, epoch s
ALTER TABLE session_costs ADD COLUMN models TEXT;                          -- JSON [{model,costUsd,...}]
UPDATE session_costs SET incurred_at = created_at WHERE incurred_at IS NULL;
```

- Transcript rows: one ledger row per model with `start_ns = end_ns = NULL`. SQLite treats NULLs as distinct in UNIQUE, so replace them with `DELETE ... WHERE source='transcript' AND claude_session_id=?` then insert, in one transaction.
- `session_costs` stays the per-session rollup the dashboard reads. Rule: a `cost-state` total replaces the row (`source='transcript'`, final); OTel deltas add to it only while `source != 'transcript'`. `session_costs.session_id` = `sessions.id` resolved by `id = ? OR claude_session_id = ?` (same lookup as `history-dal.ts:32-34`); unresolved OTel stays in the ledger and is rolled up when the session row appears (history ingest or session start).

### 4.2 Who writes what

- Agent scanner -> `HistorySummary` cost fields -> hub `ingestHistory` -> `cost_ledger(source='transcript')` + `session_costs` upsert (incurred_at = `lastMessageAt`).
- Claude Code -> OTLP/HTTP JSON -> hub `/hooks/otlp/v1/metrics` -> `cost_ledger(source='otel')` + `session_costs` increment.
- Budget readers (`hard-stop.ts`, `enforcement.ts`, `scheduler.ts checkBudget`, `budget-enforcer.ts`) -> `SUM(cost_usd) FROM cost_ledger WHERE source='otel' AND incurred_at >= ?` (per-session: `AND claude_session_id = ?`). Reporting routes (`routes/costs.ts`) -> `session_costs` grouped by `COALESCE(incurred_at, created_at)` with an optional `?source=` filter; add `/api/costs/by-project` (via `sessions.project_id` from migration 027).

### 4.3 Tasks (1–3 files each)

1. **T1 shared schema.** `packages/shared/src/protocol.ts`: add to `historySummarySchema` `cacheReadTokens, cacheCreationTokens, thinkingTokens, costSource ('cost-state'|'usage'), modelCosts: array(max 8) of {model, costUsd, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens}`, all `.optional().catch(undefined)`. Shared tests.
2. **T2 agent parser.** `packages/agent/src/history-parse.ts` (+ test): keep the last `cost-state` per-model breakdown and cache/thinking totals; fallback sums cache tokens per model from `message.usage` and sets `costSource:'usage'` (no USD). Fixture with two `cost-state` lines asserts last wins.
3. **T3 migration.** `packages/hub/src/migrations/028_cost_ingestion.sql` as in 4.1 (+ migration test).
4. **T4 cost DAL.** New `packages/hub/src/costs/cost-dal.ts` (+ test): `recordTranscriptCost(db, sessionRowId, claudeId, machineId, summary)` (transaction: delete+insert transcript ledger rows, upsert `session_costs` source='transcript'), `recordOtelDelta(...)` (INSERT OR IGNORE + rollup unless final), `liveSpendSince(db, since, {machineId?, claudeSessionId?})`.
5. **T5 history ingest.** `packages/hub/src/history-dal.ts` (+ test): call `recordTranscriptCost` when `costUsd` or tokens are present; drop the `:21` comment. Test: backfilled history with `lastMessageAt` 30 days ago leaves `checkHardStop` and `liveSpendSince(today)` at 0.
6. **T6 OTLP receiver.** New `packages/hub/src/routes/otlp.ts` + register in `server.ts` (+ test): Zod loose OTLP JSON schema, filter the two metrics, string int64 parsing, `cumulative` points rejected or treated by replacing (log once), machine from `x-chq-machine`, 200 `{}`. Not gated on `featuresCosts` (data should accumulate even while the page is hidden).
7. **T7 budget readers.** `costs/hard-stop.ts`, `scheduler/enforcement.ts`, `scheduler.ts` (3 files, + tests): switch sums to `liveSpendSince`. Per-session cap joins via `sessions.claude_session_id`.
8. **T8 agent env.** `packages/agent/src/pty-pool.ts` (pass `env` with OTel vars and headers built from `CHQ_HOOK_TOKEN`/machine id), `hooks-config.ts` (write/remove the owned non-secret `env` keys plus `otelHeadersHelper` script path), new `packages/agent/src/otel-env.ts` (one function building the var set; also writes the 0600 token file and helper script). Tests.
9. **T9 reporting + page.** `packages/hub/src/routes/costs.ts` (group by `incurred_at`, `by-project`, `source` column in export) and `packages/dashboard/app/pages/costs/index.vue` (by-project card, "live" vs "from transcripts" label). Then consider defaulting `featuresCosts` on and updating Help/README.

Order: T1 -> T2; T3 -> T4 -> {T5, T6, T7}; T8 after T6; T9 last. T1–T5 alone give history and per-project cost; T6–T8 give live budgets.

### 4.4 Risks

- `session.id` != transcript UUID: then OTel rows would never join a session. T6 test plus one manual check against a real session; fallback key: `OTEL_RESOURCE_ATTRIBUTES=chq.session=<chq id>` for PTY sessions.
- Double counting: OTel increments, then the transcript total replaces the rollup. Ledger keeps both; only `otel` rows feed budgets and only `session_costs` feeds reports.
- Exporter retries: dedupe key on `(session, model, source, start_ns, end_ns)`.
- Writing to user settings affects every Claude session on the machine (intended); it must be reversible via `removeHooksConfig`, and it fails safe when managed settings override.
