---
status: active
priority: P1
created: 2026-12-14
ship: manual
risk: deep
---

# Projects, session history and resume (roadmap Waves 0-2)

## Goal

Start sessions by picking a project instead of typing a directory, see every past Claude Code session on every machine, and resume, continue or fork any of them from the dashboard. First fix the basics the research found broken or misleading: no working backup, pages that advertise features with no data, dormant sessions that look running and restart when opened, two new-session dialogs, and no alert when a session needs a reply.

Research: `docs/_research/2026-12-13_improvement-roadmap.md` and its supporting notes.

## Outcomes

- O1: The hub writes a nightly database backup and a snapshot before any pending migration runs (T-001).
- O2: Costs, Queue, Replay and the Events tab are not offered while they have no data; Help and README say what works (T-002, T-003, T-004).
- O3: A dormant session reads Dormant and is only restarted by an explicit click (T-004).
- O4: There is one New session dialog, used from Overview, Sessions and the machine page (T-005).
- O5: A session waiting for a reply raises a browser notification and a count in the tab title (T-006).
- O6: The New session dialog lists the projects each agent discovered (Project, then Machine, then Checkout when needed, then Prompt); a typed path is only behind "Other folder..." (T-007 to T-014).
- O7: The Sessions page has a History tab listing past sessions from every connected machine, including ones started in a plain terminal, with machine, date and text filters and a toggle for programmatic runs (T-015 to T-022).
- O8: A past session can be resumed, continued with a prompt or forked from the dashboard; a live session is opened instead of resumed twice; an old agent or offline machine gets a clear refusal (T-023 to T-026).

## Out of scope

- Session to project links, project filters on lists, the project home page and Projects in the nav (roadmap Wave 3; migration 027 onward).
- Uploading raw transcripts or full message content to the hub, full-text search over conversations (needs per-machine agent tokens).
- Cost ingestion; history cost values are shown but never counted toward budgets.
- Cross-machine resume, subagent transcripts, archive and delete.
- `scripts/backup.sh` (superseded by the in-process backup; left for a follow-up).

## Assumptions

The owner said "plan and build" after the research listed five decisions, so the recommended defaults apply:

1. A project is its normalised git remote. Worktrees and every machine's checkout fold into one project. A folder with no remote or no git is a machine-local `path:` project. No root-commit keys.
2. History indexes sessions from every directory; launching stays limited to the agent's project root.
3. Programmatic (`sdk-cli`) runs are indexed and hidden behind a toggle.
4. Resume always asks for permissions: `--permission-mode manual` is passed when the session is not running, and the confirm strip says so.
5. No raw transcript upload; the hub stores metadata and scrubbed prompts capped at 500 characters.

Further:

- Claude Code 2.1.346 `claude --resume <id> --bg` continues a session under the same id and starts a copy only when it is already running (`claude --help`). Resume uses it instead of a tmux launcher. Behaviour on devbox is checked after deploy; the prior lesson in `docs/solutions/inbox-and-top-fixes.md` is that 2.1.332 always forked.
- Resume requires a prompt; the dialog prefills "Continue where you left off."
- Migration numbering: 025 projects, 026 session history. Wave 3's session to project link takes 027. This amends the research doc, which reserved 026 for project links.
- Costs and Queue default off through new feature flags; an install that wants them sets `CHQ_HUB_FEATURES_COSTS=1` / `CHQ_HUB_FEATURES_QUEUE=1`.

## Verification

Each task's `verify[]`; then a full typecheck, test, lint and build across packages. After deploy to Unraid and devbox: open the New session dialog and pick a project, open History and find a session started in a plain terminal, resume an ended session and confirm it keeps its id.
