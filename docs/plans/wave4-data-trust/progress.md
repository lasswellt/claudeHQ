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
