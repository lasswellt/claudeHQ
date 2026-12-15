---
status: active
priority: P1
created: 2026-12-14
ship: manual
risk: deep
---

# Projects, Phase 2: sessions belong to projects

## Goal

Every session (live, background, terminal or found by the history scan) belongs to the project whose checkout holds its folder. Sessions, History and Inbox filter by project, Projects is the first nav item, and each project has a home page with its checkouts, live sessions, history, "New session here" and "Resume last session". Roadmap Wave 3 (item 9).

## Outcomes

- O1. A session whose folder is inside a known checkout on its machine shows that project; others are in **No project**. Existing sessions are linked at hub startup. (T-001, T-002, T-003)
- O2. New, moved and history-scanned sessions and fresh project snapshots update links without a restart. (T-003)
- O3. Sessions (both tabs) and Inbox filter by project, kept in the URL; rows show the project name; push notifications use it. (T-004, T-005, T-007, T-008, T-009)
- O4. /projects lists projects with machines, live and waiting counts; Projects is first in the nav and in the mobile bottom nav. (T-006, T-010)
- O5. /projects/:id shows checkouts per machine, live sessions and history, and offers New session here (project preselected) and Resume last session (confirm strip states permissions). (T-006, T-011, T-012)
- O6. Help and README describe projects. (T-013)

## Out of scope

- Costs by project (no cost writer exists; review M14). Queue, Scheduled, Repos, Jobs project columns (features off on the live install; review M15).
- Manual "Move to project", pin/hide, defaults, worktree/branch on start, project switcher in the app bar (Phase 3).
- Agent-side `projectKey` on synced sessions (design rule 3): hub-side prefix matching covers both agents; no agent change or redeploy of agents needed.

## Assumptions

- User said "plan and build wave 3" with no overrides; recommended defaults from the roadmap and design review apply.
- Linking rule: longest `project_locations.path` prefix of `(machine_id, cwd)`; `manual` links are never overwritten; a purged location keeps the old link (COALESCE).
- Background-session worktrees live inside the main checkout or are recorded as `kind='worktree'` locations, so the prefix rule finds them.
- Hook sessions with machine `unknown` or empty cwd stay in No project (review L9).
- Waiting counts exclude `terminal` sessions, matching Review (review L6).
- Migration 027 is additive (two nullable columns and an index); the hub snapshots the DB before applying it.

## Verification

Each task's `verify[]` via `tasks.sh verify`; then full sweep: `pnpm turbo build`, tsc in shared/hub, `nuxt typecheck`, all four vitest suites. Post-deploy: count linked sessions per machine on the live DB and open /projects.
