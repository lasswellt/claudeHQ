# Projects as the top-level entity in multi-session coding-agent managers

Researched 2026-12-13. Sources are vendor docs/READMEs fetched that day. Each claim is tagged:

- **[V]** verified in a fetched page (URL given)
- **[U]** unverified: from prior knowledge or inferred; the fetched pages did not cover it

Context: claudeHQ's New Session form currently asks for a free-text working directory. The question is how
other tools make a "project" the thing you pick, with the directory an attribute of it.

---

## 1. Per-tool findings

### Conductor (conductor.build)

- **Top-level object [V]**: _Project_ = "the Conductor entry for a codebase"; holds Repository Settings, scripts,
  instructions and its workspaces. One project contains one repository. Under it: _Workspace_ = isolated copy for one
  task, mapped 1:1 to a branch, backed by a git worktree.
  https://www.conductor.build/docs/concepts/workspaces-and-branches
- **Adding [V]**: three buttons: "Open project" (existing local repo), "Open GitHub project" (pick from GitHub, uses
  the terminal's `gh` auth), "Quick start" (new repo). First workspace is created right after adding.
  https://www.conductor.build/docs/first-workspace
- **New workspace defaults [V]**: branches from the repo's configured base (e.g. `origin/main`) after fetching origin;
  branch auto-created and the agent renames it after the first chat; can also start from an existing branch, PR,
  GitHub issue or Linear issue. A branch can be in only one workspace.
- **Per-project settings [V]**: per repository: base branch ("Branch new workspaces from"), delete-branch-on-archive,
  archive-on-merge, setup script, archive script, custom actions + run mode (concurrent / nonconcurrent), prompt
  preferences (review, PR, fix errors, conflicts, branch rename), files to copy, root path + workspaces path, icon,
  preview URLs, env vars. Global: default model/reasoning, tool approvals, env (overridable per repo).
  https://www.conductor.build/docs/reference/settings
- **Where settings live [V]**: on the user's Mac, not the repo. `conductor.json` is legacy and no longer read. Sharing
  is done by committing a script and pointing the setting at it, plus a committed `.worktreeinclude`.
  https://www.conductor.build/docs/reference/scripts
- **Script env [V]**: `CONDUCTOR_ROOT_PATH`, `CONDUCTOR_WORKSPACE_NAME`, `CONDUCTOR_PORT` (ten ports per workspace).
- **Navigation [U]**: sidebar tree of repos with workspaces nested underneath, city-name workspace names. The docs
  fetched did not describe the sidebar.
- **Cross-machine [V, partial]**: "cloud workspaces" exist (some actions can be excluded from them); details not fetched.
- **Ad-hoc sessions [V]**: none; every workspace belongs to a project.

### Vibe Kanban

- **Top-level object [V]**: two separate things. _Repository_ (display name + local path + scripts) and _Project_
  (a named container; in the cloud/self-hosted server it owns a kanban board of issues, statuses and tags).
  _Workspace_ = one task: one or more repos, each with a target branch, plus an agent session.
  https://vibekanban.com/docs/settings/projects-repositories.md , https://vibekanban.com/docs/cloud/projects.md
- **Adding [V]**: inside the Create view: choose project from a dropdown ("+ Create new project" inline, name only),
  add repositories "from your recent list, by browsing the disk, or by creating a new git repository".
  https://vibekanban.com/docs/workspaces/creating-workspaces.md
- **New workspace defaults [V]**: target branch per repo, agent dropdown; creates a worktree and a working branch,
  runs setup scripts. Model/variant choice and remembered defaults are not documented on that page [U].
- **Per-repo settings [V]**: Dev Server script (must print URL for the preview), Setup script (once at workspace
  start), Cleanup script (at close). Repo scripts apply in every workspace that uses the repo. Project settings
  override global.
- **Navigation [V]**: sidebar lists all workspaces flat (timestamp, change counts) or as an accordion grouped by
  status: Needs Attention / Idle / Running; pinned on top; archive; search by name or branch. Not grouped by project.
  https://vibekanban.com/docs/workspaces/interface.md
- **Kanban [V]**: per project board: Backlog, To do, In progress, In review, Done, Cancelled. How issues link to
  workspaces was not covered by the fetched pages [U].
- **Ad-hoc [U]**: the create flow always shows a project dropdown; no documented no-project path.

### Crystal / Nimbalyst

- **Crystal [V]**: deprecated February 2026, replaced by Nimbalyst. https://github.com/stravu/crystal
  Crystal's own model (project = git repo with main branch, run script, build script; sessions = worktrees grouped
  under the project in the sidebar, with folders) is **[U]**, from prior knowledge.
- **Nimbalyst top-level [V, partial]**: a _workspace/project_ opened like an editor project; agent window state is
  remembered "per workspace"; multi-folder projects exist. https://nimbalyst.com/docs/
- **New session [V]**: New session (Cmd/Ctrl+N) plus a launch-type menu: New Worktree, New Blitz, New Terminal, etc.,
  shown depending on whether the project is a git repo. Model is per session. Background launcher picks agent, model,
  effort. https://nimbalyst.com/docs/session-management/agent-window-and-session-management/
- **Grouping [V]**: _Workstreams_ (drag a session onto another; sessions sharing folder and branch); Session Kanban
  by phase (Backlog, Planning, Implementing, Validating, Complete); attention list grouped Awaiting input / Running /
  Unread; title and transcript search.
- **Worktrees [V]**: created from the menu, from a tracker item, or from a PR ("Open in Worktree").
  https://nimbalyst.com/docs/developer-features/worktrees/
- **Cross-device [V, thin]**: mobile app with pairing exists; details not fetched.

### Claude Squad

- **Top-level object [V]**: none. A flat list of _instances_; each gets a git worktree and branch in the repo `cs`
  was launched from. https://github.com/smtg-ai/claude-squad
- **New session [V]**: `n` / `N` (with prompt); program from `-p` or `default_program`; optional _profiles_
  (name + program) shown as a picker; `-y` autoyes.
- **Settings [V]**: global only, `~/.claude-squad/config.json`. Worktrees under `~/.claude-squad/worktrees/`
  (secondary source: https://deepwiki.com/smtg-ai/claude-squad/4.3-git-worktree-management).
- **Projects [V]**: no grouping by repo. The project is implicit in the cwd of the launch.

### Sculptor (Imbue)

- **Top-level [V]**: connect a _repo_, then create _workspaces_ (isolated worktrees with own branch and setup);
  several agents can share one workspace; multi-project = more workspaces. Review and merge back to main. Container
  backend (Docker / remote machine) is experimental. https://github.com/imbue-ai/sculptor
- Defaults, settings layout, agent list layout: **[U]**, not on the README.

### Happy

- **Top-level [V, thin]**: "projects stay ordinary folders"; a CLI wraps Claude Code / Codex on a machine you own and
  sessions sync to the phone through an encrypted relay. Original CLI is in maintenance mode; new work is in a
  desktop app. https://github.com/slopus/happy , https://happy.engineering/docs/
- **Remote start flow [U]**: prior knowledge says the phone picks a machine (daemon online), then a path from recent
  paths or typed, optional worktree, and the list groups sessions by machine and path. The doc page that should
  cover this is a stub ("Karl is still working on this"): https://happy.engineering/docs/features/parallel-tasks/

### Omnara

- **Top-level [V]**: _Organization > Project_; credentials and machines are "shared with each project explicitly".
  Agents are launched from an `agent.yaml` config (instructions, model, machines). A _machine_ is your laptop/VM
  running the `omnarad` daemon (outbound connection only) or a sandbox from a provider; an agent can use several.
  https://github.com/omnara-ai/omnara
- **Note**: this is a different product shape from the earlier "wrap Claude Code and mirror to mobile" Omnara [U].
  Directory selection, worktrees and dashboard grouping are not documented there [U].

### opcode (formerly Claudia)

- **Top-level [V]**: _Project_ = an entry auto-discovered from `~/.claude/projects/`. Flow: Projects > select project >
  sessions (first message + timestamp) > resume or start new. No add step. https://github.com/winfunc/opcode
- **Settings [V]**: none per project; reusable "CC Agents" (name, icon, system prompt, model, permissions) run on any
  project. CLAUDE.md scanner across projects.

### Cursor background / cloud agents

- **Observation [V]**: `cursor.com/docs/background-agent` redirected to `docs.grok.com/build/agents-window/cloud-agent`,
  a page titled for "Grok Build" that still uses `.cursor/environment.json` and cursor.com/agents. I did not
  investigate the rebrand; treat naming as unconfirmed.
- **Top-level [V]**: _repository_ (GitHub, GitLab, Azure DevOps, Bitbucket) plus an _environment_ (isolated VM:
  cloned repos, deps, secrets, startup commands, network). Environment set up by agent-led setup, a saved snapshot,
  or a Dockerfile referenced from `.cursor/environment.json` in the repo. Multi-repo workspaces supported.
- **New agent [V]**: separate branch, pushed for handoff; curated model list; launch from web, iOS, desktop
  ("Cloud" in the dropdown under the input), Slack, Linear, GitHub comments, API.
- **Navigation [V, partial]**: sidebar in the Agents window; dashboard shows each run's environment and build.
  Grouping by repo not documented [U].

### Codex cloud environments

- **Top-level [V]**: _Environment_, configured in settings: repo, base image `universal` with pinned runtime versions,
  setup script (internet on), optional maintenance script (runs when a cached container resumes), env vars, secrets
  (setup phase only, stripped before the agent runs), agent-phase internet off by default, container cache up to 12h
  invalidated by any config change. https://learn.chatgpt.com/docs/environments/cloud-environment
  (redirect target of https://developers.openai.com/codex/cloud/environments)
- **New task [V]**: pick environment + branch (or commit SHA). Output is an answer + diff, then PR.
- **Ad-hoc [V]**: none; a task needs an environment.

### Claude Code on the web, desktop, and Projects

- **Session [V]**: bound to a project folder (or, in cloud, repositories), an environment, a permission mode and a
  model. https://code.claude.com/docs/en/desktop
- **Environments [V]**: Local / Cloud / SSH / WSL. A _saved environment_ records location and, for local and SSH, the
  folders, so later sessions start there with one selection. On first open, Desktop auto-creates up to eight saved
  environments from the local and SSH folders used most in the last month. Env vars can be set per saved environment.
- **Cloud environment [V]**: separate from the repo: network access level, env vars, network secrets, setup script,
  cached. A "Default" is created at onboarding. With several, the UI uses the one shown in the selector; the CLI
  uses the `/remote-env` pick. https://code.claude.com/docs/en/cloud-environments.md
- **Defaults [V]**: worktree toggle before start (default location `<project-root>/.claude/worktrees/`, branch prefix
  setting, `.worktreeinclude` for gitignored files); permission mode "remembered per folder" for local sessions,
  overriding the project's `defaultMode`; model switchable mid-session.
- **Per-project config in the repo [V]**: `.claude/settings.json`, `CLAUDE.md`, `.claude/launch.json` (preview
  servers), `.worktreeinclude`.
- **Navigation [V]**: sidebar session list with "Group and sort" control; archive / unarchive / delete; the exact
  group-by options are not listed in the docs [U].
- **Cross-machine [V]**: `claude --cloud` starts a cloud session for the cwd's GitHub remote at the current branch;
  `--teleport` pulls one down and verifies you are in a checkout of the same repository (not a fork), clean tree,
  branch pushed. Identity across machines is therefore the git remote, not a path.
  https://code.claude.com/docs/en/claude-code-on-the-web
- **Projects (beta) [V]**: one coordinating conversation plus threads. Project holds repositories, uploaded
  files/folders, instructions (up to 16,000 chars, sent to every new thread), memory files, a chosen cloud
  environment, and model/effort defaults for new threads. Overview pane lists threads by state including "Waiting on
  you". Existing sessions can be moved in ("Move to project"; original is archived). On creation Claude proposes
  setup recommendations (repos to add, schedules), each on by default.
  https://code.claude.com/docs/en/claude-projects.md
- **Ad-hoc [V]**: plain sessions outside a project remain first-class and can be adopted later.

### GitHub Copilot coding / cloud agent

- **Top-level [V]**: the repository. Tasks start from github.com/copilot, the Copilot panel, the dashboard, or a
  repo's _Agents_ tab; repo and branch chosen by selector or @-mention; environment Cloud / GitHub Actions / Remote;
  model and optional custom or third-party agent picked at start.
  https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent
- **Navigation [V]**: repo Agents tab shows all active sessions started in that repository; the Copilot home page is
  the cross-repo view ("mission control").
  https://docs.github.com/en/copilot/concepts/agent-capabilities/choosing-and-delegating-agent-work/agent-management
  https://github.blog/changelog/2025-10-28-a-mission-control-to-assign-steer-and-track-copilot-coding-agent-tasks/
  https://github.blog/changelog/2026-01-26-introducing-the-agents-tab-in-your-repository
- **Per-repo config [V, partial]**: firewall allowlists, repository MCP settings, custom instructions; Actions-based
  sessions support custom setup. File names `copilot-setup-steps.yml` and `.github/copilot-instructions.md` are [U]
  (not named on the fetched pages).
- **Issue assignment as a start path [V via search snippet]**: assign an issue to Copilot like a person.

### Zed agent panel

- **[V]** Threads Sidebar groups threads "by project" and a new thread can be started scoped to a project; History is
  the flat cross-project chronological list. Picking a model saves it as `agent.default_model`; per-thread overrides
  stay per-thread until "Save as Default". No automatic worktree; a title-bar worktree picker selects or creates one.
  https://zed.dev/docs/ai/agent-panel

### Warp

- **[V]** Agent Management Panel: filter by source (interactive, CLI, API, Slack/Linear, scheduled), creation day,
  creator, status (Working, Blocked, Canceled, Failed, Success); tabs Personal / All; child runs nested under a parent.
  No grouping by environment or repo. https://docs.warp.dev/platform/managing-cloud-agents/
- **[U]** Cloud environments (repos + Docker image + setup commands) as the reusable start target; not on the fetched
  pages.

### tmux-style tools

- **sesh [V]**: a session is a named target merged from several _sources_: running tmux sessions, `[[session]]`
  config entries, zoxide frecency directories, tmuxinator projects, custom `[[source]]` blocks. Config layers:
  explicit `[[session]]` > first matching `[[wildcard]]` glob > `[default_session]`. Name derived from git repo/remote,
  else directory basename. `sesh last`, `sesh connect --root`, `sesh clone` (clone + start), `sesh mkdir`.
  Picker filters as you type; Ctrl+x kills a session or prunes a zoxide entry.
  https://github.com/joshmedeski/sesh
- **tmuxinator [V]**: project = named YAML (`name`, `root`, `windows`, hooks `on_project_start`, `on_project_first_start`,
  `on_project_exit`, `pre_window`), stored centrally or as a project-local `.tmuxinator.yml`. `start project
key=value` passes arguments. The README warns project files are code: only load ones you would run as a script.
  https://github.com/tmuxinator/tmuxinator

### IDE recent-project pickers

- **VS Code [V]**: a newly opened folder starts in Restricted Mode with a trust banner; trust covers the folder and
  subfolders and gates agents, terminal, tasks and workspace settings.
  https://code.visualstudio.com/docs/editing/workspaces/workspace-trust
- **JetBrains [V]**: Welcome screen recent projects with search, user-defined project groups, custom icon per project,
  remove from list. https://www.jetbrains.com/help/idea/open-close-and-move-projects.html
- **[U]** VS Code Open Recent shows the remote host suffix (`[SSH: host]`) for remote folders.

---

## 2. Cross-cutting observations

| Question                         | Dominant answer                                                                                                                                                                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is the project?             | A git repository (Conductor, Sculptor, Copilot, Crystal, opcode). Cloud tools split it in two: repo + reusable _environment_ (Codex, Cursor, Claude cloud). Vibe Kanban and Claude Projects add a third layer: a named container over 1..n repos.   |
| How is it added?                 | Pick local folder / pick from GitHub / create new (Conductor). Auto-discover from history (opcode, Claude Desktop's eight auto-created environments, sesh+zoxide). Inline "create new" inside the new-task form (Vibe Kanban).                      |
| What does a new session inherit? | Base branch, worktree on/off + location, setup script, files to copy, env vars, model, permission mode, standing instructions.                                                                                                                      |
| Where do settings live?          | Three places: in the repo (`.claude/`, `.cursor/environment.json`, `.worktreeinclude`), on the manager per project (Conductor, Vibe Kanban, Codex env), and "last used, remembered per folder" (Claude Desktop permission mode, Zed default model). |
| Navigation                       | Two orthogonal axes in nearly every tool: by project (tree / repo tab) and by attention state (Needs attention / Running / Idle). Tools pick one as default and offer the other as a toggle.                                                        |
| Cross-machine                    | Identity by git remote (Claude teleport); machine as a separate attachable resource (Omnara, Claude environments Local/SSH/Cloud); most local tools ignore it.                                                                                      |
| No-project sessions              | Either impossible (Conductor, Codex) or first-class with later adoption (Claude "Move to project", opcode showing whatever exists on disk).                                                                                                         |

---

## 3. Patterns worth copying

1. **Project picker replaces the path field.** The new-session form's first control is a project; the directory is
   derived. (Conductor, Vibe Kanban, Codex, Copilot.)
2. **Three ways in: local folder, clone URL / GitHub pick, create new.** (Conductor first-workspace page.)
3. **Auto-seed projects from history.** Build the initial list from directories already used, capped and editable.
   (Claude Desktop: up to eight from last month's folders; opcode: `~/.claude/projects`; sesh: zoxide.)
4. **Inline "+ New project" inside the launch form**, so adding one does not abandon the task. (Vibe Kanban.)
5. **Project = stored launch defaults**: base branch, worktree on/off, model, permission mode, setup script, env vars,
   instructions. The form pre-fills and every field stays overridable per session. (Conductor repo settings, Claude
   Projects "Threads" defaults, Codex environments.)
6. **Remember the last choice per project**, separate from configured defaults, with an explicit "save as default".
   (Claude Desktop permission mode per folder; Zed "Save as Default".)
7. **Separate "what code" from "where it runs".** Project (repo) and environment/machine are distinct pickers; a
   saved environment binds a machine to folders. For a multi-machine hub this means a project has one path per
   machine. (Claude environments, Codex, Cursor, Omnara.)
8. **Identify a project by git remote, not by path**, so the same project on two machines collapses into one entry
   and a session can be moved between them. (Claude `--teleport` repo check.)
9. **Layered config with repo-committed overrides**: built-in default < project setting on the manager < file in the
   repo < per-session override. (sesh wildcard/default layers; Conductor's committed script + `.worktreeinclude`.)
10. **Two views of the same sessions**: grouped by project, and grouped by attention state (Needs attention / Running
    / Idle), with a toggle. (Vibe Kanban accordion, Zed sidebar vs History, Copilot repo Agents tab vs home,
    Claude Projects Overview "Waiting on you".)
11. **Lifecycle scripts with injected variables**: setup at creation, cleanup/archive at close, with project root,
    workspace name and a port range provided. (Conductor, Vibe Kanban, Codex setup + maintenance.)
12. **Ad-hoc sessions stay legal and can be adopted.** Allow a raw path under "Other / no project", then offer
    "Move to project" or "Save as project". (Claude Projects; sesh `mkdir`.)

## 4. Anti-patterns

1. **Free-text working directory as the primary input** with no memory or validation. (Claude Squad's implicit cwd;
   this is the current claudeHQ form.) Typos, no defaults, no grouping.
2. **Flat session list with no project axis.** (Claude Squad; Warp's panel filters by status/source but not by
   repo.) Breaks down past a handful of repos.
3. **Per-project settings that live only on one machine and are not shareable.** Conductor dropped `conductor.json`
   and tells users to work around it with a committed script. For a multi-machine hub this would mean re-entering
   config per machine.
4. **Project, repository and environment as three separately managed concepts exposed at once.** Vibe Kanban has
   separate Settings > Projects and Settings > Repositories and the docs do not explain how they relate; Claude
   cloud has repo + environment + project. Each extra noun is another picker in the launch form.
5. **Auto-running repo-supplied config without a trust step.** tmuxinator's README warns its project files are code;
   VS Code gates this behind workspace trust. A hub that runs a repo's setup script on first add needs the same gate.
6. **Hard requirement of a project for every session** (Codex, Conductor) when users also do quick one-off work;
   it pushes people to create junk projects.

## 5. Gaps in this survey

- Conductor sidebar layout, Happy's remote-start flow, Warp environments, Crystal's original model, and Copilot's
  setup file names are from prior knowledge only.
- Cursor docs resolved to a "Grok Build" domain; product naming there is unconfirmed.
- Omnara's current docs describe an agent platform, not the earlier Claude Code mobile wrapper.
