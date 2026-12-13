---
status: active
priority: P1
created: 2026-12-13
ship: manual
risk: deep
review_round: 1
---

# Local Terminal Attach

## Goal

Let the user work in a claudeHQ-hosted session from their own terminal (foot on Omarchy), the way they work in
a local Claude Code session, and make the dashboard tell them how. A **Terminal** button on the session page
opens a panel with the exact `ssh … tmux attach` command (Copy), an **Open in terminal** `chq://` link, and
one-time setup instructions. A small laptop-side handler turns that link into a terminal window. When the
laptop terminal joins a session the dashboard is already showing, the terminal takes over the window size
instead of fighting the dashboard for it. Source: `docs/_research/2026-12-13_local-terminal-attach.md`,
Recommendations 1–4.

## Outcomes

- O1. The dashboard knows where every tmux-hosted session lives (socket, tmux session, pane) and which ssh
  host reaches its machine, kept current over REST and WebSocket → T-001, T-002, T-003, T-004, T-005, T-006
- O2. On a running session that lives in tmux or is a background session, the session page shows a Terminal
  button; its panel shows the exact attach command with Copy, lets the user correct the ssh host (remembered
  per machine in that browser), and offers an Open in terminal link on non-touch devices, with setup steps
  → T-007, T-008, T-009
- O3. After running `scripts/install-desktop-handler.sh` on the laptop, clicking Open in terminal opens (or
  focuses) a terminal attached to that session; a link with an unknown machine, a malformed target or shell
  metacharacters opens nothing → T-010, T-011
- O4. When a real terminal attaches to a session the dashboard attached first, the dashboard's tmux client
  stops driving the window size within one sync tick; Fit to this screen takes the size back and keeps it;
  when the terminal leaves, the dashboard drives the size again → T-012, T-013

## Out of scope

- An Omarchy menu entry or Hyprland key binding that lists sessions (research Rec 5; user config, not repo code)
- Editing a machine's ssh host from the dashboard on the hub side (the override is per browser)
- A dashboard indicator of how many terminals are attached, or live updates of the "shared size" state
- Attaching to legacy node-pty sessions from a terminal (not possible)
- Handlers for macOS or Windows; non-Omarchy Linux gets the `xdg-terminal-exec` fallback only
- Deploying the hub and agent; installing the handler on the user's laptop (manual steps after the build)

## Assumptions

- "plan and build" after the research report is the go-ahead for the design in the research doc; no interview.
- The link carries the machine id and a validated tmux target or session id, never a host or a command; the
  laptop maps machine ids to ssh targets in `~/.config/chq/hosts`.
- Sessions named `chq-<8 hex>[-<4 hex>]` are addressed by name (`-t '=<name>'`); any other tmux session is
  addressed by pane id (`-t '%N'`), so arbitrary session names never reach a shell or a URL.
- `sshHost` defaults to the agent's hostname; the dashboard falls back to the machine id when a machine has none.
- Size re-plan polls on the agent's existing 5 s sync tick rather than a tmux `client-attached` hook.
- The agent restores its client's size control only when it was the one that turned it off (`autoShared`).
- `claude attach <id>` over `ssh -t` works for background sessions (documented, not tested); the panel shows it.

## Verification

Each task's `verify[]` in `tasks.json` (grep for the introduced symbol, type-check, focused Vitest files, and
`bash scripts/test-chq-open.sh` for the handler and installer). Manual acceptance after deploy: open a
tmux-hosted session on the dashboard, press Terminal, copy the command into foot and confirm it attaches;
install the handler and confirm Open in terminal opens foot; type in both and confirm the size does not flip.
