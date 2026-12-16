# Plan: wave4-data-trust

## Architecture

The work runs in four tracks, in dependency order: version, then auth, then history content, then costs.

### Version

- `shared/version.ts` holds `PROTOCOL_VERSION`, `MIN_AGENT_PROTOCOL` and the capability list.
- Register carries the protocol version, build id and arch.
- The hub records them in `machines.meta`, fixing the heartbeat overwrite, and answers with `hub:welcome`.
- `sendToAgentIfCapable` gates hub→agent messages.
- After register, the agent sends `agent:sessions:snapshot` and the hub reconciles hub-started sessions.

### Auth

- Migration 028: credentials, enrolment codes, `hub_settings`, `dashboard_sessions`.
- `machine-auth.ts` holds the token logic; tokens are stored as sha256 hashes, with lookup by hash.
- The `/ws/agent` handshake binds the socket to the token's machine.
- One hook-auth check replaces the three copies.
- Opaque, DB-backed dashboard cookies.
- The shared token coexists with per-machine tokens until a switch turns it off.

### History content

- Scrubber v2 lives in shared and is used on the agent (extract) and on the hub (re-scrub on read).
- Content moves by hub pull:
  - want → content → ack, one chunk in flight per machine;
  - a chunk is applied only when its start offset matches the stored offset (CAS);
  - `INSERT OR IGNORE` on `msg_key` makes replays harmless.
- Storage: migration 029, `session_messages` plus an external-content FTS5 table with the porter tokenizer.
- Only sockets bound to an enrolled credential get wants.
- Dashboard: a conversation store, the conversation view with hub source and agent fallback, and search in History, the project home and the command bar.

### Costs

- Migration 030: an append-only `cost_ledger` (source, `incurred_at`) plus new columns on `session_costs`.
- Transcript `cost-state` comes in with history ingest.
- An OTLP/HTTP JSON receiver under `/hooks/otlp/v1/metrics`.
- Budget readers use `liveSpendSince` (otel only).
- The agent sets the OTel env in `~/.claude/settings.json`; the token sits behind `otelHeadersHelper`.

### Alternatives rejected

- **Raw transcript upload:** larger, and not needed for search.
- **Trigram tokenizer:** 6× the index.
- **Agent push without acks:** would stall terminals.
- **Per-message usage sums as the cost source:** undercounts by 2–38%.
- **Refusing old agents outright:** breaks the rollout.
- **HMAC cookies with a revocation list:** more complex than server-side sessions.

## File map

### Shared

- `packages/shared/src/version.ts` (new): protocol constants and capabilities.
- `packages/shared/src/protocol.ts`:
  - register fields, `hub:welcome`, `agent:sessions:snapshot`;
  - history content messages;
  - cost fields on summaries.
- `packages/shared/src/scrub.ts`: rules v2.
- `packages/shared/src/config.ts`: content caps.

### Hub

- `dal.ts`: heartbeat meta merge, `reconcileHubSessions`.
- `ws/agent-handler.ts`: version policy, binding, resync, content scheduler.
- `ws/dashboard-handler.ts`: close on revoke.
- `server.ts`: build id in `/health`, `/ws/agent` binding, `maxPayload`, route registration.
- `auth.ts`: DB-backed sessions, relaxed config check.
- `machine-auth.ts` (new); `routes/machine-auth.ts` (new).
- `routes/hooks.ts` and `routes/approvals.ts`: unified hook auth.
- `retention.ts`: sessions, codes, content caps.
- Migrations `028_machine_auth.sql`, `029_session_messages.sql` and `030_cost_ingestion.sql` (all new).
- `history-content-dal.ts` (new); `history-dal.ts`: `head_hash`, transcript cost.
- `routes/history.ts`: messages, search, forget.
- `costs/cost-dal.ts` (new); `routes/otlp.ts` (new).
- Budget readers: `costs/hard-stop.ts`, `scheduler/enforcement.ts`, `scheduler.ts`.
- `routes/costs.ts`: `incurred_at` grouping, by-project.

### Agent

- `ws-client.ts`: register fields, close codes, `bufferedAmount`.
- `daemon.ts`: `parseError` log, snapshot, content sender.
- `cli.ts`: version.
- `session-snapshot.ts` (new).
- `transcript.ts`: scrubbing.
- `history-parse.ts` and `history-worker.ts`: content extractor, cost breakdown.
- `history-content-sender.ts` (new); `otel-env.ts` (new).
- `pty-pool.ts`: OTel env at spawn; `hooks-config.ts`: OTel settings.
- `approvals/canusetool-bridge.ts`: dead token code removed.

### Dashboard

- `utils/agentVersion.ts` (new); `MachineCard.vue`; `pages/machines/[id].vue`; `pages/projects/[id].vue`.
- `components/machine/EnrollDialog.vue` (new); `stores/machines.ts`.
- `pages/settings/security.vue` (new); `stores/auth.ts` (new); `layouts/default.vue` (nav entry).
- `composables/useWebSocket.ts`: 4401 → sign-in page.
- `stores/conversation.ts` (new); `ConversationPanel.vue`; `console/Conversation.vue`; `console/ToolCall.vue` (new).
- `pages/sessions/index.vue`, `stores/history.ts`, `console/CommandBar.vue`: search.
- `pages/costs/index.vue`; `pages/help/index.vue`.

### Infra and docs

- `Dockerfile.hub` and `deploy/unraid/docker-compose.yml`: build id.
- `scripts/install-agent.sh`: build-info.json, `--enroll`.
- `README.md`.

## Coverage

| Outcome          | shared       | hub DB / DAL     | hub routes / ws     | agent        | dashboard                    | docs         |
| ---------------- | ------------ | ---------------- | ------------------- | ------------ | ---------------------------- | ------------ |
| O1 versions      | T-001        | T-002            | T-002, T-004        | T-003, T-004 | T-007                        | T-039        |
| O2 reconnect     | T-001        | T-006            | T-006               | T-005        | n/a (existing session views) | T-039        |
| O3 enrolment     | n/a          | T-008            | T-009, T-010, T-011 | T-014, T-015 | T-017                        | T-014, T-039 |
| O4 sign-ins      | n/a          | T-008            | T-012, T-013        | n/a          | T-016, T-018                 | T-039        |
| O5 scrubbing     | T-019        | T-022 (re-scrub) | n/a                 | T-020, T-023 | n/a                          | T-039        |
| O6 conversations | T-021, T-027 | T-022, T-027     | T-025, T-026        | T-023, T-024 | T-028, T-029, T-030          | T-039        |
| O7 costs         | T-031        | T-033, T-034     | T-035, T-036, T-038 | T-032, T-037 | T-038                        | T-039        |

## Risks

- **Migrations 028, 029 and 030 on a 1.3 GB live DB.** The hub auto-snapshots before migrating; take a manual copy as well. They add tables and columns only (no table rewrite), plus one `UPDATE` on `session_costs` (empty in production).
- **Lock-out during enrolment.** Mitigated by the deploy order in spec §Assumptions. Rollback: put the port line back, or turn the shared token back on.
- **Disk growth.** About +90 MB a month per machine, after caps, with sdk-cli and subagent content excluded.
- **OTel `session.id` may not equal the transcript UUID.** Check once after deploy; the transcript total reconciles either way.
- **`ws.bufferedAmount` pacing.** Tested with a fake socket only; watch terminal latency after deploy.
- **Shared `dist` rebuilds.** Tasks that change shared must run `npx tsup`, or hub and agent tests see stale types (build conventions).
- **High fan-in.** `layouts/default.vue` has fan-in 262 (T-016 adds one nav entry only).
- **SPIDR.** Each task is one behaviour across its own layers. T-022 (migration plus DAL) and T-033 (migration plus DAL) are deliberately paired, because the DAL test needs the schema.

## Solutions consulted

- `docs/solutions/inbox-and-top-fixes.md`: no overlap with these files (no effect).
- `plan-defaults.sh match`: floor `fast`, no `verify` or `holdout` entries, no `review_classes`, so nothing was pre-checked.
- `docs/plans/BACKLOG.md`: absent.

## Research

- `docs/_research/2026-12-15_wave4-data-trust.md`
- `docs/_research/2026-12-15_wave4-data-trust/{version,auth,history,costs}.md`
