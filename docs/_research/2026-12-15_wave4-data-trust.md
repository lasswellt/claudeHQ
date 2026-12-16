---
title: 'Wave 4: data and trust (costs, per-machine tokens, history content, version check)'
date: 2026-12-15
tags:
  [costs, opentelemetry, auth, enrolment, history, fts5, scrubbing, protocol, version, reconnect]
status: complete
related: [2026-12-13_improvement-roadmap]
packages: [agent, hub, dashboard, shared]
---

# Wave 4: data and trust

## Summary

Roadmap items 10–13 (`docs/_research/2026-12-13_improvement-roadmap.md:183-188`) are all buildable, and each has a concrete design in the appendices. Build order: version check (13), per-machine tokens (11), history content (12), then costs (10). Content upload needs tokens first, and both of those need the version gate so old agents fail loudly instead of silently. Before this research, step 0 found and fixed three live bugs in the resume and reply path (commits df7745a, a96f631, 027ef48).

Appendices (file:line evidence and task breakdowns):

- [version.md](2026-12-15_wave4-data-trust/version.md): item 13
- [auth.md](2026-12-15_wave4-data-trust/auth.md): item 11
- [history.md](2026-12-15_wave4-data-trust/history.md): item 12
- [costs.md](2026-12-15_wave4-data-trust/costs.md): item 10

## Research questions

1. How do the hub and an agent agree on what each understands, and what is lost when the connection drops?
2. How can each machine get its own credentials without locking the agents out during rollout, and how can port 7700 be closed?
3. How do we store searchable, scrubbed conversation content on the hub, and what will it cost in disk?
4. Where does real cost data come from, and how do we keep historical cost out of today's budget?

## Findings

### Step 0: resume and reply, checked by hand (fixed)

- **Resume replies were dropped.** The hub's agent message switch had no case for `agent:bg:resumed`, so every dashboard resume timed out after 30 s, even when it worked. Fixed in df7745a, with a test that goes through the real `AgentHandler`.
- **Wrong "last session".** A project's last resumable session could be a zero-turn ghost row with no transcript. Fixed: it now requires `message_count > 0` (df7745a).
- **Replies never sent.** Inbox replies to background sessions were typed but never submitted. The text and CR were written in one burst, which Claude Code reads as a paste, so the reply sat in the input box while the agent reported success. Fixed in a96f631: the agent pauses 150 ms, then sends Enter as its own write.
- **Agent build failed.** `install-agent.sh` failed on machines with no `pnpm` binary, because turbo needs one on PATH. Fixed in 027ef48.
- **Verified end to end on devbox.** The whole chain works: resume, then reply, then a permission prompt in the Inbox (`awaiting_approval`), then approve from the hub, then the command runs.

### Item 13: version and reconnect (version.md)

- `agent:register` already carries `version` and `capabilities`, but the version is a hard-coded `'0.1.0'` while every `package.json` says `1.0.0`.
- The hub never compares versions.
- **Bug:** every heartbeat overwrites `machines.meta`, so version and OS are lost after 30 s, and the machine page shows "Unknown" (`dal.ts:72-73`).
- **Silent failures:**
  - The agent drops hub messages it can't parse, through an `emit('parseError')` that has no listener.
  - It also drops messages it sends while disconnected.
- **Stale sessions.** On reconnect the agent resends its agent-view snapshot and projects, but not the sessions the hub started (PTY). A session that ended during the drop stays `running` on the hub forever.

### Item 11: per-machine tokens (auth.md)

- One shared agent token is used, and `machineId` is self-declared at register, so any holder can replace another machine's connection (`agent-handler.ts:262`).
- The hook token check is copied three times, and the machine comes from a header.
- The dashboard cookie is a stateless HMAC with a 7-day life. It can't be revoked, and there is no logout button.
- Port 7700 is published on the LAN, and devbox talks to it over plain `ws://`. Devbox is already on the tailnet, so `wss://claudehq.<tailnet>.ts.net` works today. SWAG proxies to the LAN IP and has to move to the container network before the port closes.

### Item 12: history content (history.md)

- The finished-session view fetches the last 2 MiB of the transcript from the agent on demand. It fails when the machine is offline, and it is **not scrubbed today** (a live leak).
- The scrubber misses URL credentials, JWTs, Google keys, `gho_`/`ghu_`/`ghr_` tokens and lowercase or JSON `key: value` forms.
- FTS5 is compiled into the hub's SQLite (3.51.3).
- Main transcripts on this machine are 771 MB a month. Capped and indexed with the porter tokenizer, they come to about 88 MB (9 MB of that is the FTS index): about +7% a month on the 1.3 GB database. Subagent transcripts would be about 4× that.

### Item 10: costs (costs.md)

- 236 of 241 transcripts end with a `cost-state` entry: cumulative `totalCostUSD` plus a per-model `modelUsage` breakdown that includes cache tokens.
- The agent already parses it and sends it; the hub drops it (`history-dal.ts:21`).
- Adding up per-message `usage` undercounts by 2–38%.
- OpenTelemetry (`claude_code.cost.usage`, `claude_code.token.usage`, tagged with `session.id`) gives live spend. It needs `http/json` set explicitly, and the variables go in user `settings.json`, because background sessions may not inherit the agent's environment.
- Every budget query sums by `created_at`, so a backfill stamped "now" would trip today's budget.

## Recommendations

1. **Version (13).**
   - Add `PROTOCOL_VERSION` and a capability list to shared, and a git-sha build id to the hub image and the agent install.
   - The hub records the version, flags out-of-date agents with a dashboard badge, and skips messages an agent can't handle.
   - Fix the heartbeat overwrite.
   - Add a live-session snapshot on reconnect, which the hub reconciles.
2. **Tokens (11).**
   - A one-time enrolment code (10 minutes) is exchanged by `install-agent.sh --enroll` for per-machine agent and hook tokens; the hub stores only sha256 hashes.
   - The connection is bound to the token's machine.
   - Dashboard sessions are stored server-side and can be revoked one by one or with "Log out everywhere".
   - The shared token keeps working until both machines are enrolled; a setting then turns it off.
   - Deploy order (auth.md §4) never locks agents out: hub, then enrol over `wss://…ts.net`, then move SWAG, then close the port, then turn off the shared token.
3. **History content (12).**
   - Scrubber v2, and scrub the on-demand path now.
   - The hub pulls content chunk by chunk with an offset check and acks, so terminal traffic always wins.
   - Store it in `session_messages` with an external-content FTS5 table.
   - A conversation view that keeps working when the machine is offline.
   - "Search conversations" on the History tab and the project home.
   - Gated on enrolled tokens and the `history-content` capability.
4. **Costs (10).**
   - The `cost_ledger` gets `source` (transcript or otel) and `incurred_at`.
   - Transcript cost is dated by the session's own time.
   - An OTLP/HTTP JSON receiver goes under `/hooks/otlp/v1/metrics`.
   - Budgets count only `otel` rows by time incurred.
   - Add a by-project cost view.

## Decisions taken (owner may override)

- **Content storage:** only main transcripts are stored. No subagent content. No content for `sdk-cli` (`-p`/SDK) sessions, which are about 69% of files, so growth roughly halves.
- **Tool calls:** tool-result heads are kept, capped at 2 KiB and not indexed.
- **Content caps:** 2 GB in total, oldest sessions pruned first; 8 MB per session.
- **Historical cost:** stamped with the session's last activity and never counted toward budgets.
- **Rollout:** `MIN_AGENT_PROTOCOL` starts at 1, so the hub flags old agents and never refuses them.
- **Dashboard login:** after the auth deploy, you sign in once more; old cookies stop working.
- **Out of scope:** raw transcript upload, the hook-driven rescan, and the agent's queue for messages sent while disconnected (the reconnect snapshot covers the important case).

## Risks

| Risk                                                     | Severity | Mitigation                                                                                                                   |
| -------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Enrolment or port change locks agents out                | High     | Shared token stays on until both machines are enrolled and checked; the port closes last; rollback = put the ports line back |
| Secrets stored in hub content                            | High     | Scrubber v2 on the agent, scrubbed again on read, 2 GB cap, per-session delete                                               |
| Content backfill stalls terminals                        | Medium   | Hub pull, one chunk in flight, acks, pause while terminal traffic is active                                                  |
| OTel `session.id` ≠ transcript UUID                      | Medium   | Check against one real session after deploy; the transcript total reconciles either way                                      |
| Backfilled cost trips today's budget                     | Medium   | Budgets read only `otel` ledger rows by `incurred_at`                                                                        |
| DB growth (+7% a month) and larger pre-migrate snapshots | Medium   | Caps, retention pruning, old backups removed by hand                                                                         |

## Sources

- [Claude Code: monitoring usage](https://code.claude.com/docs/en/monitoring-usage.md): OTel env, metrics, attributes
- [OTLP JSON encoding](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding): int64 as strings, temporality
- [SQLite FTS5](https://www.sqlite.org/fts5.html): external content, tokenizers, snippet()
