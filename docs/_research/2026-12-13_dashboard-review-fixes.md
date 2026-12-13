---
title: 'Dashboard review fixes: root causes and the smallest correct change for each'
date: 2026-12-13
tags: [dashboard, hub, agent, session-lifecycle, attention, layout, costs, machines, help]
status: complete
related:
  [
    local-terminal-attach,
    move-sessions-to-devbox,
    console-redesign-implementation,
    mobile-friendly-dashboard,
  ]
packages: [dashboard, hub, agent, shared]
---

# Dashboard review fixes

## Summary

A browser review of the live dashboard (hub at `22e6cb7`) found 16 symptoms, and the user added one more: the reply box on the session page is below the fold on load. Most of them come from four causes: the hub has two writers of session state that never reset each other, sessions are marked finished without an end time, finished background jobs are stored as "running", and the session page stacks fixed-height panes instead of fitting the window. Nine fixes are small and independent; three need a decision first (how finished-but-resumable sessions are modelled, what Review should contain, and whether to build cost tracking).

Four investigators traced the causes against the code and live data (read-only queries on the hub database, `claude agents --json --all` on devbox). A fifth reviewer then tried to refute each finding; its corrections are folded in below. The layout finding (F1) was traced by reading the code and the user's screenshot only.

## Research Questions

1. Why does the session page not fit the window, on desktop and on mobile?
2. Why do session state, status and lists disagree with each other and with reality?
3. Why is the machines page capacity wrong and its session list so long?
4. Why does the Costs page show nothing?
5. Which UI and copy defects are one-line fixes, and which need shared code?

## Findings

Sizes: S is under about 50 lines in 1–3 files, M is a few files with tests, L needs a design.

### F1. Session page does not fit the window (user report) — bug, M

- **Symptom:** on load the reply box ("Continue as a background copy", and the terminal input row) is below the bottom of the window.
- **Cause:** the page is a normally scrolling document. Under the header, state strip, notice and prompt card it stacks a pane with a fixed size:
  - Conversation is capped at `60vh` (`app/components/ConversationPanel.vue:133`).
  - Terminal is fixed at `500px` (`app/pages/sessions/[id].vue:671`).
  - Events is fixed at `500px` (`app/pages/sessions/[id].vue:559`).

  Header plus pane plus input is taller than the window, so the input is pushed off the bottom. On a tall window the opposite happens: the 500px terminal leaves empty space.

- **Fix:** make the session page a column that is exactly as tall as the visible window (`100dvh` minus the top bar; on mobile also minus the 56px bottom nav, `layouts/default.vue:414`). The header blocks keep their natural height, the active pane gets `flex: 1; min-height: 0; overflow: auto`, and the input row sits at the bottom of the column. Remove the three fixed heights. Collapse the prompt/machine/directory card to one line on short windows so the pane keeps a usable height (suggest a 240px minimum, after which the page scrolls as it does now).
- **Mobile:** the on-screen keyboard shrinks the visible area without changing `dvh` in every browser. `useTerminal.ts:78` already sizes the terminal from `visualViewport`; move that measurement to the page column so Conversation and Events get the same treatment.
- **Test:** a component test cannot measure layout. Add a Playwright check at 1440×900, 1024×600 and 390×844: the input's bounding box is inside the viewport on load, for a view-only session and an attachable one. xterm must be re-fitted after the change (`fitAddon.fit()` runs from the existing ResizeObserver).
- **Confidence:** medium. Cause read from code and the screenshot; not measured in a browser.

### F2. "running" badge next to State "Ended" — bug, S, verified live

- **Cause:** the badge shows `sessions.status`; State shows `sessions.attention_state` (`[id].vue:167`, `:321`). A session-end event sets `attention_state='ended'` and `status='completed'` (`hub/src/attention/engine.ts:216`, `:335`). When the agent lists the session again, the upsert sets `status='running'` and clears `ended_at` but leaves `attention_state` (`hub/src/dal.ts:108-137`). Interactive sessions report no state, so nothing ever repairs it (`ws/agent-handler.ts:285`).
- **Live:** all four sessions moved to devbox (`661b0f36`, `5a318e67`, `4c89ffac`, `9214e31e`) are `ended` / `running`. The fourth was moved under the current hub, so this is not left over from the old one.
- **Fix:** in the upsert's `ON CONFLICT`, clear `attention_state` when the stored status was not `running`. As a backstop on the page, ignore `attention_state === 'ended'` while `status === 'running'`.
- **Existing rows:** need a one-off `UPDATE sessions SET attention_state=NULL WHERE status='running' AND attention_state='ended'`.
- **Constraint:** do not combine with F6 option (a); see Analysis.

### F3. Finished sessions have no end time — bug, M, verified live

- **Cause:** the attention engine marks a session completed through `updateSessionStatus`, which does not set `ended_at` (`dal.ts:99`, `engine.ts:336`).
- **Live:** 198 completed rows on apoapsis and 9 on devbox have `ended_at` NULL.
- **Effects:**
  - The machine card's "last 60 minutes" lanes select `COALESCE(ended_at, now) >= from` (`hub/src/routes/activity.ts:72`), so every such row counts as active now. That is the long list of finished `membrik-audit-*` sessions.
  - Finished rows show an Elapsed that keeps growing (`SessionRow.vue:70`, `[id].vue:174`).
- **Fix:** set `ended_at = COALESCE(ended_at, <event time>)` whenever the status becomes completed, failed or cancelled; add a migration that backfills old rows from `last_activity_at`.
- **Side effect to decide:** the backfill makes every session ended in the last 7 days appear on Review. See Analysis.

### F4. Phantom "chq-661b0f36:0.0 claude" row — bug, S, verified live

- **Cause:** after `chq-hop.sh` starts `claude --resume` in tmux, Claude takes a while to register with `claude agents` (about 4 minutes here, while a prompt was open). In that gap the agent publishes the pane as a plain terminal session (`agent/src/daemon.ts:756-778`). When Claude registers, that row is ended, and it then sits on Review as a finished session (`dal.ts:76-82` has no kind filter).
- **Live:** row `6b24ef65`, kind `terminal`, lived 231 seconds. This is the "Done 3m" row; it is not session `661b0f36`.
- **Fix:** exclude `kind='terminal'` from the Review query. Do not hide such panes on the agent: the terminal row is the only way to reach a hopped session that is stuck at a prompt before it registers.

### F5. Machine capacity "14/2 slots in use" — bug, S, verified live

- **Cause:** the `2` is the agent's `maxConcurrentSessions` default (`shared/src/config.ts:13`). It limits sessions the hub starts. The dashboard counts every running row against it, including sessions it merely discovered (`app/stores/machines.ts:96-102`). All 263 live sessions are discovered ones.
- **Fix:** count only hub-started sessions (`source !== 'agent_view'`) against the limit. Replace the label "SessionPressure:" (a raw condition key, `MachineCard.vue:82`) with plain words. Show discovered sessions as a separate count.
- **Correction from review:** the hub scheduler functions that share this count are exercised only by tests today, so there is no live placement problem; changing them is optional.

### F6. Finished background jobs stay "running" for weeks — design gap, M, verified live

- **Cause:** `claude agents --json --all` keeps finished background jobs listed with state `done` and no process. The agent reports them as `dormant` and the hub stores them as `status='running'` so they stay attachable (`agent/src/daemon.ts:718-723`).
- **Live:** 9 devbox rows are `running` / `dormant`, all two-week-old smoke tests.
- **Effects:** inflated Running counts, stale rows at the top of lists, and Inbox questions that never expire (`ff088ee8`, 14 days old; also `c84ca690` and possibly `1dac74a5`).
- **Fix (recommended, option b):** keep `status='running'` in the hub and treat `agent_status === 'dormant'` as its own display state in the dashboard: label "Idle (resumable)", leave it out of Running counts and the Running tab, sort it below live sessions. Separately, when a session becomes dormant, resolve its open reply items so the Inbox clears.
- **Rejected (option a):** storing dormant rows as `completed`. It conflicts with F2 and floods Review; see Analysis.
- **Side effect of the review itself:** opening a dormant session's page attaches to it, which restarts it. The browser review revived `ff088ee8` on devbox at 18:00:44Z; it is now a live process waiting for input. Consider not auto-attaching to dormant sessions (attach on a click).

### F7. Sessions list order — bug, S, verified

- **Cause:** the "All" tab renders the API order, `created_at DESC`, where `created_at` is when the hub first saw the session (`app/pages/sessions/index.vue:97-106`). A sort helper exists (`stores/sessions.ts:43`) but "All" does not use it. Also, the attention engine bumps `last_activity_at` on every agent snapshot event, so after a hub restart all dormant rows look freshly active (`engine.ts:287`).
- **Fix:** sort "All" with the existing helper; stop bumping activity for snapshot-only events.

### F8. Rows show a branch where the directory belongs — UX gap, S

- **Cause:** `SessionRow.vue:53-60` shows the branch when known, else the directory. Two repositories on `main` look identical.
- **Fix:** show `machine / repo folder / branch`.

### F9. Session heading is always "Session"; duplicate names — UX gap, S

- **Cause:** `[id].vue:320` hardcodes the heading. Four places derive a session title, each differently (`SessionRow.vue:50`, `review/index.vue:44`, `TriagePanel.vue:81`, `inbox/index.vue:92`). 24 rows have no name at all.
- **Fix:** one `utils/sessionTitle.ts` (name, else first prompt line, else `Session <id8>`), used in all five places. Append the short id when titles collide.

### F10. "Terminal" button and "Terminal" tab — copy, S

- **Fix:** rename the header button to "Attach locally" with a different icon. Keep the internal panel key `terminal` so the plan's verify checks still pass.

### F11. Help page code blocks invisible — bug, S (one line), verified in Vuetify source

- **Cause:** the theme overrides `surface-variant` to a near-black but not `on-surface-variant`, and Vuetify 4.0.2's dark default for that is `#000000` (`app/plugins/vuetify.ts`; `vuetify/lib/composables/theme.js:67`).
- **Fix:** add `'on-surface-variant': CONSOLE_COLORS.ink` to the theme.
- **Also fixed by it:** black-on-black text in tooltips, snackbars, unread notification rows and the approval dialog.

### F12. Help describes features that are off, and an old install command — copy, S

- **Cause:** `pages/help/index.vue` is a static list. The dashboard already loads enabled features (`stores/features.ts`, from `GET /api/features`) for the nav.
- **Fix:** tag each Help section with its feature and hide disabled ones. Replace the agent start instructions with `scripts/install-agent.sh` in Help, `pages/index.vue:137` and `pages/machines/index.vue:56` (`MachineCard.vue:71` is already right).

### F13. Costs page shows nothing — missing feature, M–L, verified live

- **Cause:** no code writes the `session_costs` table. Every cost query, the budget enforcer and the export read it; `server.ts:179-184` says the writer was never built. The table has 0 rows.
- **Honest short-term fix (S):** show "Cost tracking is not set up for these sessions" instead of `$0.00`.
- **Real numbers (M–L):** the only source for discovered sessions is the transcript on each agent machine. Add a hub-to-agent usage request (same shape as the existing transcript request), sum token usage from the transcript on a Stop hook, and price it in the hub. Two cautions: `hub/src/costs/pricing.ts` only knows Opus 4.6, Sonnet 4.6 and Haiku 4.5 and prices `claude-opus-5-5` at Opus 4.6 rates; and once rows exist the budget enforcer starts acting on them.

### F14. "Cost by Machine" shows "Unknown" twice — bug, S, verified live

- **Cause:** the query selects `machines.display_name`, which is NULL for both machines because the register message has no display name field (`hub/src/routes/costs.ts:29`, `shared/src/protocol.ts:37-44`).
- **Fix:** `COALESCE(m.display_name, m.id)`; key the list on `machine_id`.

### F15. Machine card bars overflow at 420px — likely bug, S, not measured

- **Cause (read from CSS):** the single-column grid uses `1fr`, which cannot shrink below the card's content width (`pages/machines/index.vue:89-93`).
- **Fix:** `minmax(0, 1fr)` and `min-width: 0` on the card and lanes.

### Not bugs

- **Elapsed "3d 16h" on a session moved today:** the row keeps the conversation's original start, by design. Relabel it "Age" if that reads better.
- **Session filed under the wrong machine during the first move:** caused by the hub that was running before the machine-move fix (`f7ec281`) was deployed. The proposed extra guard is not needed.

## Analysis

- **Two writers, no owner.** The agent snapshot upsert owns `status` and `ended_at`; the attention engine owns `attention_state` and also writes `status`. F2, F3 and part of F7 are the same gap seen from three sides. Fixing F2 and F3 together, with tests that run both writers against one row, closes it.
- **F2 and F6 option (a) conflict.** F2 clears `attention_state` when the stored status is not `running`. If dormant rows were stored as `completed`, that would fire on every 5-second snapshot. This is the main reason to prefer F6 option (b).
- **Review page policy must be decided once.** Three fixes change what Review lists: F3's backfill adds every hook-ended session from the last 7 days, F4 removes terminal rows, and F6 option (a) would add dormant jobs. Decide what Review is for (suggested: sessions that finished real work, not terminals, not resumable idle jobs) before shipping F3's backfill.
- **`SessionRow.vue` is touched by F7, F8 and F9.** Do them in one change.
- **F1 is independent** of everything else and is the one the user will feel most.

## Recommendations

1. **Ship the one-line and copy fixes first:** F11 (theme colour), F14 (machine name), F10 (button label), F12 (Help gating and install command), F15 (grid overflow).
2. **Fix the session page layout (F1)** with a Playwright check at three window sizes, desktop and mobile.
3. **Fix the state model together:** F2 and F3 in one hub change, then run the two one-off repairs (clear stale `ended` states; backfill `ended_at`).
4. **Decide Review's contents, then** apply F4 and let F3's backfill run.
5. **Treat dormant sessions as their own state in the dashboard (F6 option b),** expire their Inbox items, and stop auto-attaching to them.
6. **Session rows:** F7, F8 and F9 in one dashboard change.
7. **Capacity (F5):** count only hub-started sessions.
8. **Costs (F13):** show the honest empty state now; plan real tracking separately, starting with the pricing table.

## Risks

| Risk                                                     | Severity | Mitigation                                                                                 |
| -------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| F1 breaks terminal sizing (xterm measures its container) | Medium   | Keep the ResizeObserver re-fit; test at three sizes; check a tmux attach keeps its columns |
| F3 backfill floods Review                                | Medium   | Decide Review policy first; backfill can mark old rows reviewed                            |
| F2 clears a real waiting state on revive                 | Low      | The next hook or agent report sets it again                                                |
| F6 hides sessions the user expects under Running         | Low      | Give dormant its own tab or filter with a count                                            |
| F13 real costs trigger budget actions                    | Medium   | Ship tracking with enforcement off; review pricing first                                   |
| One-off SQL repairs on the live database                 | Medium   | Back up first, as done for the 2026-12-13 deploy                                           |

## Sources

- Live hub database (read-only), 2026-12-13: `sessions`, `attention_items`, `session_events`, `machines`, `session_costs`.
- devbox: `claude agents --json --all`, `tmux -L chq ls`, hub container logs after 17:52Z.
- Code at `22e6cb7`; file and line references inline.
- Vuetify 4.0.2 source, `lib/composables/theme.js:67-68`, `:162-170`.
- User screenshot of `/sessions/1af317a5-…` (view-only session, reply box below the fold).

## Appendix

**Not verified**

- F1 and F15 were not measured in a browser.
- The disabled-features list for Help (F12) rests on the hub log line seen during the deploy.
- Whether `1dac74a5` (apoapsis, blocked on a rate limit) is truly waiting was not checked.

**Live state changed by the review**

- `ff088ee8` on devbox was revived by opening its page and is now a live `claude` process waiting for input.

**One-off repairs (not run)**

```sql
UPDATE sessions SET attention_state = NULL WHERE status = 'running' AND attention_state = 'ended';
UPDATE sessions SET ended_at = last_activity_at WHERE status IN ('completed','failed','cancelled') AND ended_at IS NULL;
```
