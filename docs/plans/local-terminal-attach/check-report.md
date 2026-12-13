---
result: CONDITIONAL
ts: 2026-12-13T17:53:51Z
ref: 22e6cb76c0f914d4ef8e3c7d14771e6ad7de3017
scope: plan
plan: local-terminal-attach
filed: []
---

# Check: local-terminal-attach

## Gates
| Gate | Result |
|---|---|
| typecheck (shared, agent, hub, dashboard) | pass |
| tests (vitest, all projects) | pass: 133 files, 1582 tests |
| lint | pass: 0 errors, 8 warnings that predate this plan |
| build | pass |
| task verify (T-001..T-013) | pass: 13/13 |
| plan-review held-out checks | pass: 2/2 |
| scripts/test-chq-open.sh | pass |

Not run: registry detector rows, ratchet, security posture rows, mutation.

## Review (backend, security, frontend lenses + reject critic)
Critic verdict: LGTM.

| Sev | Where | Finding | State |
|---|---|---|---|
| P1 | dashboard attachCommand.ts, deploy/desktop/chq-open | background sessions used the full UUID with `claude attach`, which rejects it | fixed in 22e6cb7 (short id) |
| P3 | dashboard attachCommand.ts | background id validator looser than the handler's | fixed in 22e6cb7 |
| P3 | agent daemon.ts | reply attaches counted as real terminals in the size hand-over | fixed in 22e6cb7 |
| P3 | agent daemon.ts | Fit during a hand-over pass could be undone | fixed in 22e6cb7 |
| P3 | deploy/desktop/chq-open | `=chq-<id>` target is unquoted for the remote shell; fails if the remote login shell is zsh | open (devbox uses bash) |

## Not verified
- `claude attach <short-id>` over ssh from a real terminal.
- Pane-form (`%N`) attach over ssh.
- The Terminal button and Open in terminal link in a browser; the handler is not installed on the laptop.
- Size hand-over with a real terminal joining a dashboard-attached session.
