---
status: active
priority: P1
created: 2026-12-15
ship: manual
risk: deep
---

# Wave 4: data and trust

## Goal

Roadmap Wave 4 (items 10–13). It has four parts:

- The hub and agents know each other's versions and stay in sync after a reconnect.
- Each machine has its own revocable credentials, and dashboard sign-ins can be revoked.
- Finished conversations are stored on the hub, scrubbed and searchable.
- Costs come from real data: transcript totals for history, OpenTelemetry for live spend.

Research: `docs/_research/2026-12-15_wave4-data-trust.md` and its four appendices.

## Outcomes

- **O1. Versions.** Each machine shows its agent's version and build. Out-of-date agents are tagged. Heartbeats no longer erase the version. The hub never sends an agent a message it can't handle. (T-001, T-002, T-003, T-004, T-007)
- **O2. Reconnect.** After a reconnect, hub-started sessions that ended during the drop are closed out and their inbox items resolve. (T-005, T-006)
- **O3. Enrolment.**
  - A machine is enrolled with a one-time code and gets its own agent and hook tokens.
  - A connection can only act as its own machine.
  - Credentials can be revoked from the machine page.
  - The shared token can be switched off once every machine is enrolled.

  (T-008, T-009, T-010, T-011, T-014, T-015, T-017)

- **O4. Sign-ins.** Dashboard sign-ins are listed and can be revoked one by one or all at once. A revoked browser goes to the sign-in page. There is a Log out button. (T-012, T-013, T-016, T-018)
- **O5. Scrubbing.** Conversation text is scrubbed of credentials before it leaves a machine, both in the on-demand view and in stored content. (T-019, T-020, T-023)
- **O6. Stored conversations.**
  - A finished session's conversation can be read with its machine offline.
  - Tool calls expand to show details.
  - Conversations can be searched from History, the project home and the command bar.

  (T-021 to T-030)

- **O7. Costs.**
  - Session cost comes from the transcript's `cost-state`, dated by the session's own time.
  - Live spend comes from OpenTelemetry.
  - Budgets count only live spend.
  - The Costs page reports by date and by project.

  (T-031 to T-038)

- **O8. Docs.** Help and the README describe all of the above. (T-039)

## Out of scope

- Raw transcript upload to the hub.
- Hook-driven history rescan.
- The agent's queue for messages sent while disconnected (the snapshot covers the case that matters).
- Subagent content, and content for `sdk-cli` (`-p`/SDK) sessions.
- Tailscale ACL changes.
- OTel log events (`claude_code.api_request`).

## Assumptions

Autonomous run; these are the decisions recorded in the research doc.

- **Storage limits:** stored content covers main transcripts of interactive sessions only. Tool-result heads are capped at 2 KiB and not indexed. Caps are 2 GB in total (oldest pruned first) and 8 MB per session.
- **Old agents:** `MIN_AGENT_PROTOCOL` = 1, so the hub flags old agents and never refuses them.
- **Shared token:** it stays on until both machines are enrolled. The switch refuses to turn it off while any machine seen in the last 7 days still uses it.
- **Re-sign-in:** old dashboard cookies stop working after deploy, so you sign in once.
- **Historical cost:** stamped with the session's last activity and never counted toward budgets.
- **Deploy order (auth.md §4):** hub first, then enrol each machine over `wss://…ts.net`, then move SWAG to the container network, then close LAN port 7700, then turn off the shared token. These are deploy steps, not tasks.

## Verification

- Every task passes its own checks through `tasks.sh verify`.
- Final sweep: `pnpm turbo build`, `tsc` for shared, hub and agent, `nuxt typecheck`, and the full test suites of all four packages.
- After deploy:
  - `/health` shows the build id.
  - Both machines are enrolled and online with `last_auth=enrolled`.
  - A conversation search returns a hit.
  - `/api/costs/summary` returns non-zero history cost.
  - One OTel metric arrives from a live session.
