# Plan: projects-phase-2

## Architecture

Hub-side linking. A new `project-links.ts` holds one prepared UPDATE that sets `sessions.project_id` from the longest matching `project_locations` path on the same machine (no LIKE, so `_`/`%` in paths are safe), skipping `project_source='manual'` rows. It runs once at startup (backfill of existing rows) and, scoped, on every write that can change a link: session insert, agent-view upsert, hook-session create and move, project snapshot, history ingest. Reads stay cheap: `project_id` is a stored, indexed column.

Rejected: agent-reported `projectKey` per session (needs agent redeploy and a second resolution path; hub already has the locations). Computing the project on read (correlated subquery per row on every list; no index for filters). A `requestId -> projectId` map for dashboard starts (review M12: best effort only, the prefix rule already covers it).

`session:updated` stays parseable: `project_id` is emitted only when set (review M13).

Dashboard: a pure `utils/projectScope.ts` (`'' | 'none' | uuid`) drives client-side filtering of live lists (sessions store, attention store) and is passed as `?project=` to the history API. New pages `/projects` and `/projects/:id`. Resume from the project home reuses the session page's confirm strip via `?resume=1`, so the permission-mode wording lives in one place.

## File map

- packages/hub/src/migrations/027_session_projects.sql: new; project_id, project_source, index
- packages/shared/src/types.ts: SessionRecord.project_id?
- packages/hub/src/dal.ts: parseSessionRow emits project_id; link calls on session writes; project filter clauses
- packages/hub/src/project-links.ts: new; linkSessions, backfillProjectLinks
- packages/hub/src/server.ts: backfill at startup
- packages/hub/src/ws/agent-handler.ts: relink machine after snapshot
- packages/hub/src/history-dal.ts: relink ingested ids
- packages/hub/src/routes/sessions.ts, routes/history.ts: ?project=
- packages/hub/src/routes/attention.ts: projectId/projectName, ?project=
- packages/hub/src/attention/engine.ts: push label uses project name
- packages/hub/src/routes/projects.ts: stats, GET /api/projects/:id
- packages/dashboard/app/utils/projectScope.ts: new
- packages/dashboard/app/stores/projects.ts, history.ts, attention.ts: scope, stats, fetchProject
- packages/dashboard/app/pages/sessions/index.vue, components/console/SessionRow.vue: filter, label
- packages/dashboard/app/pages/inbox/index.vue, components/console/InboxFocusCard.vue: filter, label
- packages/dashboard/app/pages/projects/index.vue, [id].vue: new
- packages/dashboard/app/layouts/default.vue: nav, bottom nav
- packages/dashboard/app/components/session/NewBgSessionDialog.vue: initialProjectId
- packages/dashboard/app/pages/sessions/[id].vue: ?resume=1
- packages/dashboard/app/pages/help/index.vue, README.md

## Coverage

| Outcome | migration/types | linker | link wiring | APIs | stores | pages |
|---|---|---|---|---|---|---|
| O1 link + backfill | T-001 | T-002 | T-003 | - | - | - |
| O2 live relink | - | T-002 | T-003 | - | - | - |
| O3 filters, labels | T-001 | - | - | T-004, T-005 | T-007, T-009 | T-008, T-009 |
| O4 projects list, nav | - | - | - | T-006 | T-007 | T-010 |
| O5 project home | - | - | - | T-006 | T-007 | T-011, T-012 |
| O6 docs | - | - | - | - | - | T-013 |

## Risks

- Live DB is 1.3 GB; the startup backfill is one UPDATE over ~300 sessions and ~70 locations (cheap), but the pre-migration snapshot doubles disk use briefly.
- `dal.ts` is edited by T-001, T-003, T-004: sequential by dependency.
- "No project" will be large (sessions in `$HOME`, hook sessions without cwd; review L9). Expected, shown as a first-class filter.
- Resume via `?resume=1` inherits the unverified same-ID resume behaviour from projects-history-resume.
- tasks.sh risk: deep (35 files, sessions.ts fan-in 266).

## Solutions consulted

- docs/solutions/inbox-and-top-fixes.md: build fixtures from real row columns (link tests use real migrations on in-memory DBs); verify CLI assumptions on target (no new CLI use here).
- No BACKLOG.md. plan-defaults: floor fast, no holdouts, no review classes.

## Research

- docs/_research/2026-12-13_improvement-roadmap.md (Wave 3)
- docs/_research/2026-12-13_improvement-roadmap/project-design.md §1, §3, §4, §5 Phase 2
- docs/_research/2026-12-13_improvement-roadmap/project-design-review.md M12-M16, L6, L9, Missed by the design
