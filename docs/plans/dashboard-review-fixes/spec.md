---
status: active
priority: P1
created: 2026-12-13
ship: manual
risk: standard
---

# Dashboard review fixes (steps 1-3)

## Goal
Fix the defects from the 2026-12-13 dashboard review that are small or that the user feels most: unreadable Help code, wrong machine names on Costs, the session page not fitting the window, and session state that contradicts itself.

## Outcomes
- O1: Help code blocks, tooltips and snackbars are readable; Help shows only enabled features and the real install command (T-001, T-002, T-003).
- O2: Machine cards fit a 420px screen (T-003).
- O3: On the session page the input row is visible on load at desktop and phone sizes, for view-only and attachable sessions (T-005).
- O4: A running session never shows State "Ended"; the header button that opens the ssh instructions reads "Attach locally" (T-004, T-006).
- O5: Sessions marked finished carry an end time; existing rows are repaired by a migration without adding them to Review; plain terminal rows are not listed on Review (T-007).
- O6: Cost by Machine shows machine names (T-008).

## Out of scope
Dormant sessions as their own state, Inbox expiry, auto-attach, list order and titles, capacity count, real cost tracking (research F5-F9, F13).

## Assumptions
- Review policy: sessions that finished real work; not terminals. Rows the migration backfills are marked reviewed so the page does not flood (user was told this is the default).
- Layout is verified in a browser after deploy; Playwright has no chromium on this machine.

## Verification
Each task's verify[]; full typecheck, tests, lint and build; a browser check of the session page at desktop and phone widths after deploy.
