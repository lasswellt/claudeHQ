# Coding-agent orchestration landscape (as of 2026-12-13): competitor feature catalog for claudeHQ

Method: WebSearch (standard) plus WebFetch on primary docs/READMEs where possible. Every claim has a URL.
"(vendor)" = vendor-written comparison/marketing. "(unverified)" = single secondary source or not confirmed against primary docs.
claudeHQ's own feature list comes from the research brief, not from reading the repo.

## 1. Status of the candidates

| Tool | Status (late 2026) | Source |
|---|---|---|
| Conductor (Melty Labs) | Active. Mac app + Conductor Cloud, iOS app (Oct 2026 per a vendor comparison) | https://www.conductor.build/llms-full.txt , https://paradev.com/compare/superset-vs-conductor |
| Crystal (Stravu) | **Deprecated Feb 2026**, replaced by Nimbalyst | https://github.com/stravu/crystal , https://nimbalyst.com/crystal |
| Nimbalyst | Active | https://nimbalyst.com/parallel-claude-code-sessions/ |
| Claude Squad | Active; fork "Loom" diverged Apr 2026 | https://raw.githubusercontent.com/smtg-ai/claude-squad/main/README.md , https://raw.githubusercontent.com/aidan-bailey/loom/HEAD/README.md |
| Vibe Kanban (Bloop) | **Sunsetting** (README notice) | https://raw.githubusercontent.com/bloopai/vibe-kanban/main/README.md |
| Omnara | Original OSS version retired; pivoted to a voice-first agent platform on the Claude Agent SDK | https://raw.githubusercontent.com/omnara-ai/omnara/main/README.md |
| Happy (slopus) | Active, OSS; mobile/web/desktop, Claude/Codex (+ others in newer desktop app) | https://happy.engineering/docs/ , https://github.com/slopus/happy |
| Sculptor (Imbue) | Active, OSS | https://imbue.com/sculptor/ , https://github.com/imbue-ai/sculptor |
| Terragon | **Shut down**; OSS snapshot dated 2026-01-16 | https://raw.githubusercontent.com/terragon-labs/terragon-oss/main/README.md |
| Claude Code: web / Remote Control / agent view / desktop / routines | Active, first-party | https://code.claude.com/docs/en/remote-control , https://code.claude.com/docs/en/agent-view , https://code.claude.com/docs/en/claude-code-on-the-web |
| Cursor cloud agents (ex-background agents) | Active (Cursor 3) | https://cursor.com/docs/release-notes/cloud-agents , https://www.datacamp.com/blog/cursor-3 |
| OpenAI Codex (cloud/CLI) | Active; GitHub integration on "Codex Cloud (Legacy)" slated for deprecation (unverified) | https://developers.openai.com/codex/cloud , https://blaxel.ai/blog/codex-cloud |
| GitHub Copilot coding agent / Agent HQ + Mission Control | Active; Claude & Codex in Agent HQ since Feb 2026 | https://github.blog/news-insights/product-news/pick-your-agent-use-claude-and-codex-on-agent-hq/ |
| Jules (Google) | Active | https://blog.google/technology/developers/jules-proactive-updates/ |
| Devin (Cognition) | Active; parallel sessions + managed Devins | https://cognition.ai/blog/devin-can-now-manage-devins , https://docs.devin.ai/release-notes/2026.md |
| Warp (Agent Management Panel, Oz) | Active | https://docs.warp.dev/agent-platform/cloud-agents/managing-cloud-agents/ |
| opcode (formerly Claudia) | Exists; maintenance status unclear (unverified) | https://raw.githubusercontent.com/winfunc/opcode/main/README.md |
| CloudCLI UI (siteboon/claudecodeui) | Active; per-machine self-hosted web UI | https://github.com/siteboon/claudecodeui |
| container-use (Dagger) | Experimental | https://cdn.jsdelivr.net/gh/dagger/container-use@main/README.md |
| uzi (devflowinc) | Exists; small | https://www.mintlify.com/devflowinc/uzi/introduction |
| **Newer entrants** | | |
| Superset / Paradev | superset.sh compare pages now redirect to paradev.com; rename not confirmed (unverified) | https://paradev.com/compare/superset-vs-conductor |
| Emdash (YC W26) | Active, Apache-2.0 | https://www.ycombinator.com/launches/PRP-emdash-open-source-agentic-development-environment-ade |
| Agor (Preset) | Alpha, self-hosted multiplayer canvas | https://raw.githubusercontent.com/preset-io/agor/main/README.md |
| Catnip (W&B) | Containerized worktree service + mobile | https://raw.githubusercontent.com/wandb/catnip/main/README.md |
| claude-code-remote (PyPI) | Multi-machine Hub + PWA, the closest analog to claudeHQ (snapshot 2026-05) | https://pypi.org/project/claude-code-remote/ |
| claudectl, codez, Agent Inbox (Raycast), ccn | Small "who's waiting" tools | https://docs.rs/crate/claudectl/0.20.0/source/README.md , https://www.raycast.com/silencerichard/agent-inbox |
| Usage monitors: ccusage, Claude-Code-Usage-Monitor, ccburn, Usagebar | Track the 5-hour/weekly windows | https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor , https://pypi.org/project/ccburn/ , https://usagebar.com/blog/how-to-do-rate-limiting-on-claude-code |

## 2. Per-tool notes

### Anthropic first-party (the baseline claudeHQ builds on)
- **Agent view** (`claude agents`, research preview 2026-05-11, v2.1.139+): one terminal dashboard for background sessions grouped by state, with "needs you" pinned to the top. `/bg` / `claude --bg`. Notifies via the terminal notification channel when a session needs input, finishes or fails. Tab title shows the awaiting-input count. https://code.claude.com/docs/en/agent-view , https://claude.com/changelog/claude-code-agent-view
- **Remote Control**: drive local sessions from claude.ai/code or the iOS/Android app. **Server mode** `claude remote-control --spawn worktree --capacity N` (default 32) runs many concurrent sessions, each in its own git worktree. Shows subagents/workflows and can stop them from the phone. **Mobile push** for "actions required" (permission prompts/questions) and "Claude decides" (task done), plus "notify me when tests finish" in a prompt. Presence suppression: no push while you type, plus `CLAUDE_CLIENT_PRESENCE_FILE`. Crashed sessions are re-served. https://code.claude.com/docs/en/remote-control
- **Claude Code on the web**: cloud sandbox with network allowlist; diff view with inline line comments that queue into the next message; Create PR (full or draft, generated title/description); `--teleport` cloud session to the terminal; auto-fix of PRs via the GitHub App. https://code.claude.com/docs/en/claude-code-on-the-web , https://code.claude.com/docs/en/web-quickstart.md , https://anthropic.com/news/claude-code-on-the-web
- **Desktop (2026-02-20)**: live app preview (dev server, console logs, click an element to give feedback); "Review code" leaves inline comments on local diffs; PR monitoring with CI **auto-fix** and **auto-merge** when checks pass; session handoff CLI→desktop→web/mobile. https://claude.com/blog/preview-review-and-merge-with-claude-code
- **Routines / cloud scheduled tasks** (2026-04-14): triggered by schedule, GitHub event (PR opened/merged, release) or API; run in the cloud or a self-hosted environment. https://code.claude.com/docs/en/routines , https://claude.com/blog/introducing-routines-in-claude-code
- **Checkpointing / `/rewind`**: a checkpoint per prompt. Bash edits are not tracked. Kept about 30 days. https://code.claude.com/docs/en/checkpointing
- **Channels**: push events from Telegram/Discord/your server into a session (e.g. CI failures). https://code.claude.com/docs/en/remote-control (Channels table)
- `/usage` shows the 5-hour window and weekly usage with reset times (subscription). https://dev.to/pederaa/how-to-track-claude-code-usage-in-2026-built-in-commands-ccusage-and-desktop-dashboards-compared-1kk1

### Conductor: Mac app (+ Cloud, iOS) for parallel Claude Code/Codex/Cursor agents in worktrees
- Worktree + branch per workspace; setup scripts; Run button / saved actions (dev server); "Files to copy" (gitignored .env) into new workspaces; `CONDUCTOR_PORT` gives each workspace a range of 10 ports so parallel dev servers don't conflict. https://www.conductor.build/llms-full.txt
- Diff viewer: **inline comments become attachments sent back to the agent that made the change**; revert files. Checks tab covers git status, CI, deployments, PR comments and todos. PR → merge → archive, with restore from History. https://www.conductor.build/llms-full.txt
- **Checkpoints**: automatic snapshots of agent changes, kept apart from git history. **Plan Mode**. https://www.conductor.build/llms-full.txt
- Workspaces start from a branch, PR, GitHub issue or **Linear issue**. Per-repo agent instructions for review, PR creation, error fixing, conflict resolution and branch naming. MCP server settings. https://www.conductor.build/llms-full.txt
- Agents: Claude Code, Codex, Cursor, OpenCode, Muse Code, Antigravity. Cloud sandboxes, multiplayer workspace links, Routines (schedule / GitHub action), API + MCP, iOS app with experimental remote control of the local Mac (vendor). https://paradev.com/compare/superset-vs-conductor
- macOS Apple Silicon only. https://thenewstack.io/a-hands-on-review-of-conductor-an-ai-parallel-runner-app/

### Superset / Paradev: OSS (MIT per paradev page; ELv2 per older superset page, conflicting) ADE
- Any CLI agent (Claude, Codex, OpenCode, Gemini, Cursor, Copilot, Amp, custom). Workspaces board by state. In-app browser with "Design Mode" (send a selected element to the agent). Changes/PR pane with checks, review threads and merge. Scheduled automations with run history and **retry**. iOS/Android app to answer agents and review changes. Cloud plus BYO Linux server. MCP server, CLI, TS SDK. Per-member host access. (vendor) https://paradev.com/compare/superset-vs-conductor , https://superset.sh/compare/superset-vs-emdash

### Emdash: OSS (Apache-2.0) desktop ADE, YC W26
- Worktree per agent, **locally or over SSH on a remote machine**. Issue handoff from Linear, Jira, GitHub (also GitLab, Forgejo). Diff review + PRs. Lifecycle scripts and CI/CD hooks. **Best-of-N comparisons**. 10–27 CLI agents (counts vary). Local SQLite. https://www.ycombinator.com/launches/PRP-emdash-open-source-agentic-development-environment-ade , https://superset.sh/compare/emdash-alternative

### Nimbalyst (successor to Crystal)
- Parallel sessions with worktrees, **search across sessions**, resume, link sessions to files, **kanban board of sessions**, iOS push and desktop notifications when a session needs input, iOS companion app, Claude Code + Codex, AI commits, built-in terminal. https://nimbalyst.com/parallel-claude-code-sessions/ , https://www.sitepoint.com/nimbalyst-the-visual-workspace-for-building-with-claude-code-and-codex/
- Author's "what breaks" list (pain points, author is the vendor): status rows lack context; alerts should carry the question itself; **no cross-session combined diff review**; context/reasoning doesn't carry between agents; scheduled agents lack workspace context. https://dev.to/stravukarl/what-actually-breaks-when-you-run-5-claude-code-agents-in-parallel-1lbd

### Vibe Kanban (sunsetting, but feature-rich reference)
- Kanban issues board → workspaces (branch + terminal + dev server each); **diff review with inline comments sent straight to the agent**; **built-in browser preview with devtools, element inspection, device emulation**; 10+ agents; AI-written PR descriptions; **central MCP config management**; self-hostable cloud. https://raw.githubusercontent.com/bloopai/vibe-kanban/main/README.md , https://jimmysong.io/ai/vibe-kanban

### Claude Squad (TUI) / uzi / workmux / claude-tmux / cwt
- tmux + worktree per task; **autoyes** mode; diff preview tab; pause (commit + checkout) and resume; push branch; Claude/Codex/Gemini/Aider. https://raw.githubusercontent.com/smtg-ai/claude-squad/main/README.md
- uzi: `uzi prompt --agents=claude:3,codex:2 "..."` fan-out of N agents on one prompt, `uzi run` a command across all agents (e.g. tests). https://www.mintlify.com/devflowinc/uzi/introduction

### Sculptor (Imbue)
- Docker container per agent; **Pairing Mode** syncs an agent's container branch both ways into your local IDE, then switches to the next; cached project images take startup from minutes to seconds; 4–6 agents typical. https://docs.imbue.com/features/containers , https://hn.svelte.dev/item/45427697 , https://imbue.com/blog/containers

### Happy (slopus): OSS mobile/web/desktop client
- QR pairing; E2E encryption; push for permission requests and task completion; **voice input**; switch a session between desktop and phone; history available while the terminal is offline; multiple machines (incl. Raspberry Pi). https://happy.engineering/docs/ , https://apps.apple.com/app/id6748571505

### Omnara
- Was: terminal/web/mobile sync, notifications when agents need you, one-tap approvals, diff review. Now: voice-first ("voice to code hands-free") agent platform. https://raw.githubusercontent.com/omnara-ai/omnara/main/README.md , https://www.producthunt.com/products/omnara , https://ycombinator.com/companies/omnara

### Catnip (W&B), Agor (Preset), container-use (Dagger)
- Catnip: containerized worktree service, web + **native mobile**, auto-commits to a custom ref while Claude works, devcontainer feature. https://raw.githubusercontent.com/wandb/catnip/main/README.md
- Agor: self-hosted **multiplayer** spatial canvas (live cursors, comments, shared terminal), Claude/Codex/Gemini, internal MCP so agents see other agents' work. https://raw.githubusercontent.com/preset-io/agor/main/README.md , https://dev.to/maxime_beauchemin/i-built-figma-for-ai-coding-using-itself-9j4
- container-use: MCP server giving each agent a container + git branch; terminal/git review loop. https://cdn.jsdelivr.net/gh/dagger/container-use@main/README.md

### opcode (ex-Claudia)
- **Branching checkpoint timeline** (save, restore, fork, diff between checkpoints); usage analytics by model/project/date with export; **MCP server registry UI** (add/configure/test); custom agents; CLAUDE.md editor. https://raw.githubusercontent.com/winfunc/opcode/main/README.md , https://apidog.com/blog/claudia-the-gui-for-claude-code/

### Cursor cloud agents
- Remote repo copies; up to 8 in parallel (unverified); **"Use Multiple Models" best-of-N**, the same task on several models in worktrees, then pick one; `/best-of-n` locally in Cursor 3; launch from GitHub, Linear, Slack. https://forum.cursor.com/t/can-someone-explain-what-this-use-multiple-models-toggle-actually-does-for-cloud-agents/146568 , https://www.datacamp.com/blog/cursor-3 , https://blaxel.ai/blog/cursor-background-agents

### OpenAI Codex
- **Best-of-N (1–4 attempts) per task**; `@codex` on issues/PRs starts tasks; auto and on-demand PR code review (P0/P1 only). https://community.openai.com/t/codex-generates-multiple-responses-simultaneously/1287639.md , https://developers.openai.com/codex/cloud , https://blaxel.ai/blog/codex-cloud

### GitHub Copilot coding agent + Agent HQ / Mission Control
- Assign an issue → draft PR; **iterate by @copilot PR review comments** (batched); uses Actions. https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/review-copilot-prs
- Mission Control: assign/steer/track agents across web, VS Code, mobile and CLI; **assign several agents (Copilot/Claude/Codex) to one task and compare**; admin agent allowlist and usage metrics. https://github.blog/ai-and-ml/github-copilot/how-to-orchestrate-agents-using-mission-control/ , https://github.blog/news-insights/product-news/pick-your-agent-use-claude-and-codex-on-agent-hq/

### Jules
- Scheduled Tasks, Suggested Tasks (proactive), Render integration for self-healing deploys, Critic agent, CI Fixer (unverified, single source). https://blog.google/technology/developers/jules-proactive-updates/ , https://jules.google/docs/changelog , https://dev.to/dmaxdev/google-jules-review-the-async-coding-agent-worth-20month-4no

### Devin
- Parallel sessions (Feb 2026); **Devin manages Devins** (split a task across managed sessions in separate VMs); **Interactive Planning** (approve the plan before compute is spent); DeepWiki auto-docs; Devin Search. https://cognition.ai/blog/devin-can-now-manage-devins , https://docs.devin.ai/product-guides/advanced-mode , https://dev.to/jangwook_kim_e31e7291ad98/devin-ai-review-2026-is-the-autonomous-coding-agent-worth-it-4lj3

### Warp
- Agent Management Panel + Oz web Runs page (mobile-friendly); filter by source, day, creator, status; parent/child runs; **notification mailbox** (bell), toasts and desktop alerts; Claude Code via a Warp plugin; Oz multi-harness (Claude Code, Codex, Warp). https://docs.warp.dev/agent-platform/cloud-agents/managing-cloud-agents/ , https://docs.warp.dev/agent-platform/capabilities/agent-notifications.md , https://warp.dev/blog/multi-harness-cloud-agent-orchestration

### Terragon (dead, design reference)
- BYO Claude/ChatGPT subscription; recurring and event-triggered automations (new issue/PR); **MCP server to create/manage tasks from other agents**; task creation from Slack, GitHub comments, CLI, mobile, web. https://raw.githubusercontent.com/terragon-labs/terragon-oss/main/README.md

### Self-hosted multi-machine (claudeHQ's direct niche)
- claude-code-remote: multi-machine Hub + PWA; any machine runs a CCR server that connects back to one Hub. https://pypi.org/project/claude-code-remote/
- CloudCLI UI: per-machine web UI over `~/.claude`, Docker sandbox option, hosted cloud option. https://github.com/siteboon/claudecodeui
- CodeZ: tails externally owned sessions read-only through JSONL. https://github.com/opzero-sh/CodeZ
- An 8-machine self-hosted dashboard write-up (unverified). https://dev.to/henryopen/i-built-a-self-hosted-dashboard-for-running-claude-code-across-8-machines-4dm5

## 3. Feature matrix

Legend: Y = ships; P = partial/limited; – = not found (may exist); ? = unverified. The claudeHQ column is from the brief.

| Feature | claudeHQ | CC first-party (agent view/RC/web/desktop) | Conductor | Superset/Paradev | Emdash | Nimbalyst | Vibe Kanban | Claude Squad | Sculptor | Happy | Cursor cloud | Codex | Copilot/Agent HQ | Devin | Warp | opcode |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Git worktree / isolated branch per session | ? (jobs clone repos; Docker sandbox) | Y (`--spawn worktree`) | Y | Y | Y | Y | Y | Y | Y (container) | – | Y (remote) | Y (cloud) | Y | Y (VM) | Y (cloud) | – |
| Parallel attempts / best-of-N + compare/pick | – | – | P | – | Y | – | – | – | – | – | Y | Y | Y | P | – | – |
| Diff review UI | ? | Y | Y | Y | Y | Y | Y | Y | P (Pairing) | – | Y | Y | Y | Y | – | Y |
| Inline diff comments sent back to the agent | – | Y (web/desktop) | Y | Y | ? | – | Y | – | – | – | – | – | Y (@copilot) | – | – | – |
| Kanban / task board | – (queue) | – | P (sidebar) | Y (board by state) | – | Y | Y | – | – | – | – | – | Y (issues) | – | – | – |
| Issue tracker intake (GitHub/Linear/Jira) | – | Y (routines GH events) | Y | – | Y | – | Y | – | – | – | Y | Y | Y | Y | – | – |
| Auto-PR | Y | Y | Y | Y | Y | – | Y | P (push) | – | – | Y | Y | Y | Y | – | – |
| CI watch + auto-fix + auto-merge loop | – | Y | P (checks tab, "error fixing" instructions) | P (checks) | P (CI hooks) | – | – | – | – | – | – | – | P | ? | – | – |
| Live app preview / in-app browser / per-workspace ports | – | Y (desktop) | Y (`CONDUCTOR_PORT`) | Y (Design Mode) | – | – | Y (devtools) | – | P | – | – | – | – | – | – | – |
| Plan review before execution | – | Y (plan mode) | Y (Plan Mode) | – | – | – | – | – | – | – | – | – | – | Y | – | – |
| Checkpoints / rewind / fork from point | Replay only | Y (`/rewind`) | Y | – | – | – | – | P (pause) | – | – | – | – | – | – | – | Y (branching) |
| Mobile push notifications | Y (ntfy) | Y | Y (iOS) | Y | – | Y | – | – | – | Y | – | – | Y (mobile) | ? | P | – |
| Voice input | – | ? | – | – | – | – | – | – | – | Y | – | – | – | – | – | – |
| Session/transcript search across sessions | – | – | – | – | – | Y | – | – | – | P (history) | – | – | – | Y (Devin Search) | P (filters) | P |
| Usage / 5-hour window + weekly limit tracking | P (cost) | Y (`/usage`) | – | – | – | – | – | – | – | – | – | – | Y (admin metrics) | Y (ACU) | – | Y (analytics) |
| MCP server management UI | – | – | Y | – | – | – | Y | – | – | – | – | – | – | – | – | Y |
| Exposes its own MCP/API so agents can spawn tasks | ? | – | Y | Y | – | – | – | – | – | – | – | – | – | Y (Devins) | Y | – |
| Multi-agent CLIs (Codex/Gemini/...) | – | – | Y | Y | Y | Y | Y | Y | – | Y | own | own | Y | own | Y | – |
| Multi-machine / remote hosts | Y | P (per machine) | P (cloud) | Y (BYO server) | Y (SSH) | – | – | – | – | Y | cloud | cloud | cloud | cloud | cloud | – |
| Session sharing / multiplayer | – | – | Y | Y | – | – | Y (team) | – | – | – | – | – | Y | Y | Y | – |
| Scheduled / event-triggered tasks | Y | Y (routines) | Y | Y (with retry) | Y (cron) | P | – | – | – | – | Y (Linear/Slack) | Y | Y | Y | Y | – |
| Permission approvals from phone | Y (policy engine) | Y | P | Y | – | Y | – | Y (autoyes) | – | Y | n/a | n/a | n/a | n/a | – | – |
| Session replay | Y | – | – | – | – | – | – | – | – | – | – | – | – | – | – | P |
| Setup scripts / copy .env into workspace | ? | Y (WorktreeCreate hook) | Y | ? | Y | – | Y | – | Y (cached images) | – | Y | Y | Y | Y | – | – |

## 4. User pain points (recurring)

1. **The human reviewer is the bottleneck, and context switching is expensive.** "Running N agents in parallel creates serialism at the human level"; 15–25 min re-entry per switch (anecdotal). https://hn.svelte.dev/item/47797632 , https://simonwillison.net/2025/oct/5/parallel-coding-agents/ , https://addyosmani.com/blog/cognitive-parallel-agents/ , https://mergify.com/blog/how-agents-work-with-parallel-agents
2. **Agents sit idle waiting for approval unnoticed** (one agent waited 40 min). Many requests ask for OS notifications and "which sessions need me" without opening each. https://www.producthunt.com/p/wrangler/how-many-coding-agents-do-you-run-in-parallel-and-what-breaks-first , https://github.com/anthropics/claude-code/issues/36885 , https://github.com/anthropics/claude-code/issues/45734 , https://claudeissues.com/issue/72694-feature-show-which-sessions-routines-need-my-input-without-opening-each-one
3. **Alerts lack context.** People want the actual question in the notification so they can answer in place. https://dev.to/stravukarl/what-actually-breaks-when-you-run-5-claude-code-agents-in-parallel-1lbd
4. **Quota and the 5-hour window.** Parallel sessions burn quota fast; the in-app display lags; a weekly cap sits on top. One r/ClaudeAI quota post reached 2,338 upvotes (seen secondhand). People build threshold alerts (50/75/90%) and auto-resume-after-reset hooks. https://dev.to/max_quimby/claude-code-quota-limits-are-breaking-workflows-3f6i , https://www.mindstudio.ai/blog/claude-code-usage-limits-parallel-sessions , https://usagebar.com/blog/how-to-do-rate-limiting-on-claude-code , https://dev.to/maxmoffa/wakey-claude-surviving-the-claude-code-5-hour-usage-window-5h95 , https://allthings.how/?p=801
5. **Cross-session conflicts and no combined review.** Coupled changes from several agents can't be reviewed together. https://dev.to/stravukarl/what-actually-breaks-when-you-run-5-claude-code-agents-in-parallel-1lbd
6. **Context doesn't transfer between sessions or vendors.** People copy-paste transcripts. https://dev.to/stravukarl/what-actually-breaks-when-you-run-5-claude-code-agents-in-parallel-1lbd
7. **Self-review is weak.** Users want a separate fresh-context reviewer agent. https://simonwillison.net/2025/oct/5/parallel-coding-agents/
8. **Status confusion.** Sessions move between status groups unexpectedly. https://www.mindstudio.ai/blog/claude-code-usage-limits-parallel-sessions
9. **Local sessions die when the laptop sleeps** (agent view, Remote Control). This favors always-on hosts like claudeHQ agents. https://dev.to/devtoolpicks/claude-code-agent-view-just-launched-what-it-does-and-how-to-use-it-g95 , https://code.claude.com/docs/en/remote-control
10. **Port and dev-server collisions between parallel workspaces** (solved explicitly by `CONDUCTOR_PORT`). https://www.conductor.build/llms-full.txt

## 5. Top features claudeHQ likely lacks (ranked by frequency × demand)

1. Inline diff comments that go back to the agent (Conductor, Vibe Kanban, CC web/desktop, Superset, Copilot).
2. CI watch → auto-fix → auto-merge loop on opened PRs (CC desktop/web, Conductor checks, Copilot, Jules CI fixer?).
3. Best-of-N / parallel attempts with compare-and-pick, including multi-model (Cursor, Codex, Agent HQ, Emdash, uzi).
4. Live app preview: per-session dev server and port allocation, in-app browser, element-to-agent feedback (CC desktop, Conductor, Superset, Vibe Kanban).
5. Subscription quota tracking: 5-hour and weekly windows, burn rate, threshold alerts, auto-pause/resume at reset (ccusage, Usage Monitor, ccburn, Usagebar, `/usage`). Strong user demand.
6. Actionable notifications with the actual question/approval in the push and one-tap reply, plus presence suppression (CC Remote Control, Happy, Omnara, Nimbalyst).
7. Issue-tracker intake (GitHub/Linear/Jira issue → session/workspace) plus a kanban board of work (Conductor, Emdash, Vibe Kanban, Nimbalyst, Copilot).
8. Multi-agent CLI support (Codex, Gemini, OpenCode...) (nearly every third-party tool).
9. Plan review/approval gate before execution (Devin Interactive Planning, Conductor Plan Mode, CC plan mode).
10. Checkpoints / rewind / fork-from-point in the UI (Conductor, opcode, CC `/rewind`).
11. Cross-session transcript search and context handoff (Nimbalyst, Devin Search).
12. Hub-exposed MCP server/API so agents (or Claude Code itself) can spawn and track claudeHQ tasks, plus MCP config management across machines (Conductor, Superset, Terragon, Vibe Kanban, opcode).
Also noted: voice input (Happy, Omnara), multiplayer/session sharing (Agor, Conductor), fresh-context reviewer agent, combined cross-session diff review, setup scripts and copying .env into worktrees, retry/run history for scheduled runs (Superset).
