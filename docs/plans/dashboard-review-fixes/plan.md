# Plan: dashboard review fixes (steps 1-3)

## Architecture
Three lanes with no shared files, run in parallel:
- Lane A (dashboard, misc): T-001 -> T-002 -> T-003.
- Lane B (session page): T-004 -> T-005. Both edit `pages/sessions/[id].vue`.
- Lane C (hub): T-006 -> T-007 -> T-008. T-006 and T-007 both edit `dal.ts`.

The hub keeps two writers of session state (snapshot upsert and attention engine). T-006 makes the upsert reset `attention_state` on revive; T-007 makes the engine's completion set `ended_at`. Rejected: storing dormant sessions as completed (conflicts with T-006; research Analysis).

## File map
- `packages/dashboard/app/plugins/vuetify.ts`: add `on-surface-variant`.
- `packages/dashboard/app/pages/help/index.vue`, `pages/index.vue`: feature gating, install command.
- `packages/dashboard/app/pages/machines/index.vue`, `components/machine/MachineCard.vue`, `components/console/Lanes.vue`: narrow-screen overflow, install command.
- `packages/dashboard/app/utils/sessionState.ts` (+ test): state readout rule.
- `packages/dashboard/app/pages/sessions/[id].vue`, `components/session/ConversationPanel.vue`, `composables/useTerminal.ts`: window-height layout.
- `packages/hub/src/dal.ts`, `attention/engine.ts`, `migrations/024_session_end_repair.sql` (+ tests): state reset, end time, repair, Review filter.
- `packages/hub/src/routes/costs.ts`, `packages/dashboard/app/pages/costs/index.vue`: machine names.

## Coverage
n/a: bounded.

## Risks
- Layout change can break xterm sizing; checked in a browser after deploy.
- Migration 024 edits live rows; the hub database is backed up before deploy.

## Solutions consulted
None on file.

## Research
docs/_research/2026-12-13_dashboard-review-fixes.md
