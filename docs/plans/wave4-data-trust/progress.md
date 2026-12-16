## 2026-12-15T20:55:00Z plan created

Ruling: class=architectural tasks=39; roadmap Wave 4 items 10-13 from docs/\_research/2026-12-15_wave4-data-trust.md, ordered version -> auth -> history content -> costs (content gated on enrolled tokens, rollout gated on the version check).
Ruling: reset-verify T-003, T-011, T-016, T-028 before any attempt; grep patterns with embedded single quotes lost their quotes when generated, so they could never match (fixed to [(]'...' form).
## 2026-12-16T01:38:02Z build wave 1 start: T-001 T-008 T-019
## 2026-12-16T01:39:19Z build wave 1 3/3 done (T-001 6f0ac77, T-008 008e7aa, T-019 140c19f)
Ruling: T-019 ReDoS budget 200 ms not 50 ms, and gh*/xox*/sk-ant- rules have no minimum length to keep existing assertions; accepted Tier 2 (T-019, round 1)
Ruling: T-008 resolveMachineAuth takes db first; accepted Tier 2 (T-008, round 1)
## 2026-12-16T01:39:20Z build wave 2 start: T-002 T-003 T-004 T-011
## 2026-12-16T01:40:51Z build wave 2 4/4 done (T-002 b9982fb, T-003 962f45f, T-004 25f68dc, T-011 2ccd067)
Ruling: T-011 left server.ts hookRoutes without db and the rate-limit copy of the token check; folded into T-010 notes + 2 added checks (T-011, round 1)
Ruling: T-007 scope+packages/shared/src/types.ts to widen MachineRecord.meta (T-002 concern)
## 2026-12-16T01:40:51Z build wave 3 start: T-005 T-006 T-007 T-009
## 2026-12-16T01:42:44Z build wave 3 4/4 done (T-005 4edd775+fix, T-006 42f38a0, T-007 4dd37b0, T-009 4613f04)
Ruling: T-005 needed ws-client.ts to advertise 'resync'; main thread made the one-line change (capabilities from AGENT_CAPABILITIES) (T-005, round 1)
Ruling: T-006 marks lost sessions failed with a 'Lost:' outcome_summary (no 'lost' status in shared); accepted Tier 2 (T-006, round 1)
Ruling: T-009 revoke-closes-socket and last_auth folded into T-010 with scope+routes/machine-auth.ts and 2 added checks
## 2026-12-16T01:42:44Z build wave 4 start: T-010 T-014 T-015 T-017
## 2026-12-16T01:44:33Z build wave 4 4/4 done (T-010 51295ed+test, T-014 7ec7d8b, T-015 d70024f+test, T-017 413da55)
Ruling: T-010 auth.test.ts asserted CHQ_HOOK_TOKEN required; spec makes shared agent/hook tokens optional, assertion updated on main thread (T-010, round 1)
Ruling: T-015 canusetool-bridge test asserted X-Agent-Token sent; spec removes it, test inverted to never-sent (T-015, round 1)
## 2026-12-16T01:44:33Z build wave 5 start: T-012 T-020 T-021
## 2026-12-16T01:45:53Z build wave 5 3/3 done (T-012 964213e, T-020 624e558, T-021 3aa48bb+exports)
Ruling: T-021 left new protocol symbols out of index.ts; main thread added the named re-exports (T-021, round 1)
Ruling: T-012 server.ts wiring (registerAuth db/audit) folded into T-013 notes + 1 added check
## 2026-12-16T01:45:54Z build wave 6 start: T-013 T-016 T-022 T-023
## 2026-12-16T01:48:03Z build wave 6 4/4 done (T-013 c8e176f, T-016 d81c7e5, T-022 f6d8329+fix, T-023 5db2c7f)
Ruling: T-022 role CHECK lacked 'system' which T-023 emits for oversize-line skipped rows; widened on main thread before 029 ships (T-022, round 1)
## 2026-12-16T01:48:03Z build wave 7 start: T-018 T-024 T-025 T-026
## 2026-12-16T01:50:26Z build wave 7 4/4 done (T-018 a945423, T-024 ddcf5c6+fix, T-025 fea6e89, T-026 0614504+wiring)
Ruling: T-026 server.ts historyRoutes lacked db; main thread wired it + added check (T-026, round 1)
Ruling: T-024 refusal chunks carry headHash ''; hub DAL now keeps stored head_hash on '' to avoid a re-pull loop (T-024, round 1)
## 2026-12-16T01:50:26Z build wave 8 start: T-027 T-028 T-030 T-031
## 2026-12-16T01:52:39Z build wave 8 4/4 done (T-027 dfca2c3, T-028 fb2cbfa, T-030 02de1c2, T-031 ebe4ea3)
Ruling: T-030 ?message deep link folded into T-029 notes + 1 check; parseSnippet test deferred to integration pass
## 2026-12-16T01:52:39Z build wave 9 start: T-029 T-032 T-033
## 2026-12-16T01:56:36Z build wave 9 3/3 done (T-029 dd66b11, T-032 f9b829b+90f0900, T-033 1844017)
Ruling: T-033 added metric column to cost_ledger unique key so OTel token types in one interval do not collide; accepted Tier 2 (T-033, round 1)
Ruling: T-029 deep link pages forward until the target loads (no 'around' route); accepted for now (T-029, round 1)
## 2026-12-16T01:56:36Z build wave 10 start: T-034 T-035 T-036
## 2026-12-16T01:58:06Z build wave 10 3/3 done (T-034 b15a955, T-035 13012f3, T-036 7255183)
Ruling: T-034 removed history-dal test assertion 'no session_costs after ingest'; spec now records transcript cost, so the assertion was contradicted, not weakened (T-034, round 1)
Ruling: T-036 per-session cap falls back to non-transcript session_costs when claude_session_id is unknown; accepted Tier 2 (T-036, round 1)
## 2026-12-16T01:58:06Z build wave 11 start: T-037 T-038
## 2026-12-16T01:59:47Z build wave 11 2/2 done (T-037 28f1b7e, T-038 ff6a346)
Ruling: T-037 OTel token read from CHQ_HOOK_TOKEN env (set by install-agent incl. --enroll) via a 0600 headers-helper file; accepted Tier 2 (T-037, round 1)
## 2026-12-16T01:59:47Z build wave 12 start: T-039
## 2026-12-16T02:02:13Z build wave 12 1/1 done (T-039 a3f7271)
Ruling: integration pass: hard-stop test fixture moved to OTel ledger (T-036 left it on session_costs); parseSnippet/searchContent tests added; HistoryModelCost exported; Forget button added (route had no UI)
## 2026-12-16T02:13:02Z deployed dc6305d
Ruling: deploy: hub on dc6305d (migrations 028-030 applied, backup backup-pre-wave4-20261215-210644); both agents enrolled (last_auth=enrolled, protocol 2); live checks pass: 47k messages stored, FTS search hits, transcript cost on 273 sessions, OTel delta ingested
Ruling: deploy: agents stay on ws://10.10.50.220:7700, not the tailnet name; Claude Code 2.1.348 blocks HTTP hooks to 100.64/10, so tailnet URL broke hooks (~3 min outage, reverted)
Ruling: defer; LAN port 7700 stays open (hooks need the LAN address; SWAG is on br0 macvlan) and shared tokens stay allowed until Claude supervisors restart with the per-machine hook token; both are user decisions
