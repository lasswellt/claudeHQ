## 2026-12-14T20:01:13-05:00 plan created
Ruling: class=architectural tasks=13; Wave 3 of the roadmap: hub-side session-project linking (migration 027), project filters on Sessions/History/Inbox, Projects nav, list and home pages. Costs, queue, scheduled and repos dropped per review M14/M15.
## 2026-12-14T20:02:40-05:00 build T-001 done
Ruling: spec-defect; verify #2 grepped TS syntax but SessionRecord is a Zod schema; check replaced with the Zod form (T-001, round 1)
## 2026-12-14T20:03:51-05:00 build T-002 done
## 2026-12-14T20:04:59-05:00 build T-003 done
## 2026-12-14T20:06:25-05:00 build T-004 T-005 T-006 done (run together; disjoint files)
Ruling: T-005 touched server.ts (2 lines) to pass the project-name lookup to the notifier; accepted as Tier-2 (T-005, round 1)
## 2026-12-14T20:07:42-05:00 build T-007 done
## 2026-12-14T20:09:41-05:00 build T-008 T-009 T-010 T-011 done (run together; disjoint files)
Ruling: T-011 found ?resume=1 already handled in [id].vue by projects-history-resume T-026; no change needed (T-011, round 1)
## 2026-12-14T20:12:53-05:00 build T-012 T-013 done; build complete 13/13
Ruling: sweep green (turbo build 4/4; tsc shared/hub/agent + nuxt typecheck clean; tests shared 270, hub 842, agent 413, dashboard 310; eslint clean on changed .ts). Dry run of the link SQL on an extract of the live DB: apoapsis 52/246, devbox 47/59 linked; largest unlinked group is a deleted folder (membrik-audit, 157 sdk-cli runs) and $HOME. Not deployed.
