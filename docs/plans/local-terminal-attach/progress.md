## 2026-12-13T18:30:00Z plan created
Ruling: class=architectural tasks=13; crosses shared, agent, hub and dashboard with a migration and a new protocol field; design taken from the research doc on the user's "plan and build".
Ruling: plan-review round 1 REJECT pr-03 x2; fixed T-007 (kind is background, not bg; grep check added), T-010 (app id unique per machine/socket/target with fixed end token; dry-run probes added as verify). Advisory fixes: T-001 notes drop the ws-protocol.md edit (not in files[]), T-009 touch check, T-013 reconcile outside the sync try block.
Ruling: holdout lock includes untracked packages/hub/src/__tests__/zz-critic-heldout.test.ts (user-owned leftover from another plan); left in place, not owned by this plan.
Ruling: plan-review LGTM; 2 held-out checks. Advisory notes folded into T-010 (no notify-send in dry run), T-012 (report foreign client count), T-013 (agent pids from tmuxAttached; Fit resets when the last terminal leaves).
