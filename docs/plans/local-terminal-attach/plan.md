# Local Terminal Attach: plan

## Architecture

Transport already exists: `ssh -t <host> tmux -L chq attach -t '=<name>'` was tested from the laptop. The
work is to carry the attach target to the dashboard, present it, and open it with one click.

1. **Data path** (T-001 to T-006). The agent already matches Claude sessions to tmux panes; it now reports
   `tmux: {socket, session, pane}` per session and `sshHost` at registration. The hub stores them
   (`sessions.tmux_target` JSON, `machines.ssh_host`, migration 023) and serves them on the existing session
   and machine records, which the dashboard already receives over REST and WebSocket.
2. **Presentation** (T-007 to T-009). Pure builders turn a session record into a command string and a
   `chq://attach?...` URL; a console component shows them; the session page gets a button.
3. **Laptop handler** (T-010, T-011). `chq-open` validates the URL, maps the machine id to an ssh target
   through a local hosts file, and launches the terminal through Omarchy's `launch or focus tui` (or
   `xdg-terminal-exec`). An installer registers it for `x-scheme-handler/chq`.
4. **Size ownership** (T-012, T-013). On each 5 s sync tick the agent checks, per live tmux attach, whether a
   client that is not one of its own has joined; if so it sets `ignore-size` on its own client, and clears it
   when that client leaves. Fit sets `fitRequested`, which stops the automatic switch.

Tradeoffs chosen:

- **Ids in the link, hosts on the laptop.** A link cannot name a host or a command, so a hostile page can at
  most attach to a session on a machine the user already listed. Rejected: putting the ssh host in the URL
  (simpler, but turns the handler into "ssh anywhere").
- **Pane id for non-`chq-` session names.** Avoids quoting arbitrary tmux session names in a shell command or
  URL. Rejected: quoting names (one mistake is command injection).
- **Polling over a tmux hook.** The sync timer exists; a `client-attached` hook needs a callback channel into
  the agent. Cost: up to 5 s of size flip-flop after the terminal joins.
- **Per-browser ssh host override.** The right ssh alias depends on the viewer's machine. Rejected for now:
  a hub-side editable field (needs a write route and a settings UI).

## File map

- `packages/shared/src/protocol.ts`: `tmux` on `agentViewSessionSchema`, `sshHost` on `agentRegisterSchema`
- `packages/shared/src/config.ts`: `sshHost` on `agentConfigSchema`
- `packages/shared/src/types.ts`: `tmux_target` on the session record, `ssh_host` on the machine record
- `packages/agent/src/tmux.ts`: `tmuxTargetOf`, `tmuxIgnoreSizeCommand`
- `packages/agent/src/tmux-attach.ts`: `planSizeReconcile`, `reconcileSharedSize`
- `packages/agent/src/ws-client.ts`: `buildRegisterMessage`, `sshHost` option
- `packages/agent/src/daemon.ts`: report `tmux`, pass `sshHost`, `fitRequested`/`autoShared`, per-tick reconcile
- `packages/hub/src/migrations/023_attach_target.sql`: two nullable columns
- `packages/hub/src/dal.ts`: store, parse and change-detect `tmux_target`; store and parse `ssh_host`
- `packages/hub/src/ws/agent-handler.ts`: accept `sshHost` at register
- `packages/dashboard/app/utils/attachCommand.ts`: `attachKind`, `buildAttachCommand`, `buildAttachUrl`, `isValidSshHost`, `defaultSshHost`
- `packages/dashboard/app/components/console/AttachPanel.vue`: the panel
- `packages/dashboard/app/pages/sessions/[id].vue`: Terminal button, `'terminal'` panel
- `deploy/desktop/chq-open`, `deploy/desktop/chq-open.desktop`: handler and desktop entry template
- `scripts/install-desktop-handler.sh`, `scripts/test-chq-open.sh`: installer and bash tests
- `README.md`: "Open a session in your own terminal"
- Tests: `protocol-attention.test.ts`, `types.test.ts`, `tmux.test.ts`, `ws-client-register.test.ts` (new),
  `dal.test.ts`, `agent-handler-reconnect.test.ts`, `attachCommand.test.ts` (new), `attach-panel.test.ts` (new),
  `tmux-attach.test.ts`, `attach-mode-reuse.test.ts`

## Coverage

| Artifact | O1 data | O2 panel | O3 handler | O4 size |
|---|---|---|---|---|
| Protocol + config schemas | T-001 | | | |
| Record types | T-002 | (reads) | | |
| Agent sync report | T-003 | | | |
| Agent register | T-004 | | | |
| Hub migration + session DAL | T-005 | | | |
| Hub machine DAL + register handler | T-006 | | | |
| Command and URL builders | | T-007 | (URL contract) | |
| Attach panel component | | T-008 | | |
| Session page wiring | | T-009 | | |
| `chq-open` + desktop entry | | | T-010 | |
| Installer + README | | | T-011 | |
| Size decision + tmux command | | | | T-012 |
| Daemon wiring | | | | T-013 |

The URL contract (parameter names and value shapes) is written identically into T-007 and T-010.

## Risks

- **Shared is consumed from `dist/`.** Hub and dashboard import `@chq/shared` built output; tasks that touch
  them build shared first inside their verify commands. A dev that skips the build sees stale types.
- **`daemon.ts` is edited by T-003, T-004 and T-013.** They are chained by `depends_on` so they never run in
  the same wave.
- **`dal.ts` is edited by T-005 and T-006**, chained the same way; today's `machine_id`-on-conflict change
  (f7ec281) is in the same statement T-005 edits.
- **No daemon-level tests exist.** New logic goes into exported pure helpers so it is testable; the daemon
  call sites are covered only by grep checks and the type-check.
- **The session page cannot be mounted under Vitest.** T-009 is checked by greps and the whole dashboard
  suite staying green; `nuxt typecheck` was not verified to pass at HEAD and is not a verify command.
- **`omarchy-launch-or-focus` evals its command string.** `chq-open` passes only values validated to
  `[A-Za-z0-9._@%=-]`-class characters; the test script asserts that hostile inputs launch nothing.
- **Unverified at plan time:** `claude attach` over ssh for bg sessions; focus-by-app-id for a foot window;
  tmux behaviour when every client is `ignore-size` (T-012 restores size control when the terminal leaves).
- **No shellcheck or CI in the repo**; bash is checked by `bash -n` and the test script.

## Solutions consulted

- `docs/solutions/inbox-and-top-fixes.md` ("a regex allowlist for shell commands must model what the shell
  does to the string"): shaped T-007 and T-010. Values are validated to closed character sets, percent-encoding
  is refused instead of decoded, arbitrary tmux names are replaced by pane ids, and the tests feed hostile
  strings and assert nothing launches.
- `docs/plans/BACKLOG.md`: no overlapping lines.
- `plan-defaults.sh match` on protocol.ts, daemon.ts, dal.ts: `risk_floor: fast`, no required verify or holdout.
- `docs/plans/terminal-passthrough/` (done): attach-time `ignore-size`, Fit, viewer ownership already exist;
  T-012 and T-013 extend them rather than replace them.

## Research

- `docs/_research/2026-12-13_local-terminal-attach.md` (`--from-research`)
- Code map from four read-only mappers (session scratch): fill sites, migration numbering, test commands,
  console component inventory, attach and Fit flow.
