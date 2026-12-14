# claudeHQ: complete session history + resume (design)

H = `packages/hub/src`, A = `packages/agent/src`, D = `packages/dashboard/app`, S = `packages/shared/src`. Effort: S ≤ 1 day, M 2-4 days, L 1-2 weeks.

**Checked myself:** resume is a stub (`A/daemon.ts:410-412`; `H/routes/sessions.ts:223-270` leaves a `queued` row). `claude --help` (2.1.346) confirms `--resume <id> --bg` and `--fork-session`. FTS5 works in the hub's better-sqlite3 (SQLite 3.51.3). The agent WebSocket sets no `maxPayload` (`H/server.ts:269`), so I assume the library's 1 MiB default.

**Measured here:** 237 main transcripts, 732 MB, parsed in 4 s: prompts plus assistant text 16 MB, tool inputs 21 MB, tool results 67 MB. Gzip ratio 0.27, so about 200 MB a month per heavy machine. Subagent transcripts add 4.3 GB raw.

## 1. History index

**Identity.** Keep one `sessions` row per Claude session UUID; `sessions.id` already is that UUID for agent-view rows. Scanner rows use `source='agent_view'`, so the live upsert (`H/dal.ts:113-143`) flips an indexed row to `running` when it reappears. The scanner never downgrades a `running` row. `session_transcripts` tracks each on-disk copy, since hops put one ID on two machines.

**Agent** (new `A/history-scanner.ts`):

- Walk `$CLAUDE_CONFIG_DIR|~/.claude/projects/*/*.jsonl` on connect, then re-stat every 60 s.
- Rescan one file immediately when the hub forwards a Stop, SessionEnd or PostCompact hook (`hub:history:rescan`).
- No `fs.watch`; the poll also covers crashes, which fire no SessionEnd.
- The hub owns the cursors: the agent sends an inventory, the hub answers `{sessionId, fromOffset}`, and the agent parses from that offset. A shrunken file means reindex from 0.
- Parse line by line, ignore unknown entry types, never throw; read `cwd` from entries, never the folder slug.

**Schema** (first two rows are migration 025, Phase 1; the rest 026, Phase 2). Dedupe keys: session UUID, `(machine_id, session_id)` per copy, `(session_id, uuid, block)` per message.

| Table                  | Columns                                                                                                                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions` (add)       | `title`, `first_prompt`, `last_prompt`, `model`, `entrypoint`, `cc_version`, `first_message_at`, `last_message_at`, `message_count`, `turn_count`, `compaction_count`, `subagent_count`, `end_reason`, `lineage_via`, `pr_url`, `project_id`, `archived_at` |
| `session_transcripts`  | `machine_id`, `session_id`, `path`, `size_bytes`, `mtime`, `indexed_offset`, `stored_bytes`, `state` (present / moved / swept)                                                                                               |
| `session_messages`     | `id` INTEGER PK, `session_id`, `uuid`, `block`, `seq`, `ts`, `role`, `kind` (prompt / text / tool_use / tool_result / compact), `tool_name`, `text`                                                                     |
| `session_messages_fts` | FTS5 external-content over `text`, `porter unicode61`                                                                                                                                                                                                       |
| `session_files`        | `session_id`, `path`, `edits` (from Edit/Write inputs)                                                                                                                                                                                                      |
| `session_subagents`    | `session_id`, `agent_id`, `agent_type`, `description`, `model`, `message_count`, `bytes`                                                                                                                                                                    |

- **Title:** custom name, then `ai-title`, then first prompt.
- **Cost:** the indexer writes `session_costs` (009) from `cost-state.modelUsage`, or from summed `usage` when that entry is absent.
- **Lineage:** `derived-from` and `SessionStart.source` fill `parent_session_id` (existing, never written) and `lineage_via`. The UI collapses a clear/compact/fork chain into one row; in-file compactions only bump `compaction_count`.
- **Subagents:** rows under the parent, not sessions.
- **Outside claudeHQ:** same path as everything else, labelled by `entrypoint`.
- **Project:** `project_id` comes from the project thread's location match (machine + longest cwd prefix). (`project-design.md` did not exist; I used `project-discovery.md`.)

## 2. Transcript access

The hub owns a copy, in two tiers.

- **Normalized, scrubbed copy.** `session_messages` holds prompts, assistant text, tool-input summaries and compact summaries, scrubbed on the agent before sending. It serves reading and search when the machine is off; tool-result bodies are not indexed.
- **Raw gzip.** `data/transcripts/<machine>/<sid>.jsonl.gz` (new volume), appended by offset through `PUT /api/agent/transcripts/:sid?offset=` with `x-agent-token`. It is unredacted, because a redacted file cannot be resumed. This copy outlives Claude Code's 30-day sweep and enables restore and cross-machine resume.
- **Browser exposure.** Raw bytes never reach the browser; expanding a tool result scrubs on the way out.
- **Scrubber.** `A/scrubber.ts` has 8 patterns; add AWS keys, private-key blocks and `*_SECRET|TOKEN|KEY=` forms.
- **Subagent raw.** Not uploaded; fetched from the agent on demand.
- **Retention.** Index rows are kept; raw is capped by `transcriptsMaxSizeGb` (default 20, oldest first) in `H/retention.ts`.
- **Per-machine opt-out.** `history.uploadRaw=false` gives index only; resume then works only on the origin machine while the file exists.

## 3. Resume

**Commands** (execFile, no shell, cwd = session cwd):

| Action               | Command                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| Open (still live)    | none: attach to the existing session                                                                         |
| Resume               | `tmux -L chq [-f conf] new-session -d -s chq-<sid8> -c <cwd> -- claude --resume <uuid>`                      |
| Continue with prompt | `claude --resume <uuid> --bg -- <text>` (existing `sendFollowUp`, which parses the "started a copy" note)    |
| Fork                 | Resume or Continue plus `--fork-session`; new ID found by diffing `claude agents --json --all`               |
| Restore after sweep  | agent pulls raw from the hub, writes `projects/<slug(cwd)>/<uuid>.jsonl` (refuses to overwrite), then Resume |
| Another machine      | Restore on the target, then always `--fork-session`                                                          |

Resume reuses `rehost.ts:150-222`, extracted as `launchResumeInTmux()`.

**Guards** (`GET /api/sessions/:id/resume-check`, rechecked on the agent):

- **Live:** listed by `claude agents` means attach; only Fork may add a writer. One in-flight resume per session ID.
- **Machine offline:** 409; offer another machine that has the project, if the hub holds raw.
- **cwd missing or outside allowed roots:** refuse, and offer the project's path.
- **Transcript gone everywhere:** Resume disabled; offer "New session from summary".
- **Duplicate ID on one machine:** resume by absolute `.jsonl` path.
- **Cross-machine:** warn when the target's HEAD differs from the recorded `head_sha` or its CLI is older than `cc_version`. v1 moves no code. Which cwd a moved transcript runs in is unverified, so launch with tmux `-c <target cwd>`.
- **Permissions:** never add `--dangerously-skip-permissions` (chq-hop does by default).
- **Blocking dialogs:** trust and usage-estimate prompts can stall a tmux resume, so open the terminal tab after launch.

**Protocol** (`S/protocol.ts`):

- `hub:session:resume {requestId, sessionId, mode: 'tmux'|'background', fork, prompt?, cwd?, transcriptPath?}` replaces the stub.
- `agent:session:resumed {requestId, sessionId, ok, resultSessionId?, forked, code?, error?}`
- `agent:history:inventory`, `hub:history:want`, `agent:history:index` (metadata plus up to 200 messages, under 512 KiB), `hub:history:rescan`
- `hub:history:fetch` / `agent:history:page` for on-demand subagent and raw pages
- `hub:history:restore`

**Routes:**

- Rewrite `POST /api/sessions/:id/resume` to take `{mode, fork, prompt?, machineId?}` and return the session to open, with no synthetic rows.
- Add `GET /api/sessions/:id/resume-check`.
- Delete the dead `H/routes/session-discovery.ts`.

**UI:**

- `SessionRow`: Resume (ended) or Open (live) replaces the dead Replay link; Fork and "Continue with prompt" go in the overflow.
- Detail `ActionBar`: Resume, Continue, Fork, "Resume on…", with a `ConfirmStrip` listing what is not restored (MCP flags, add-dirs, bypass mode, background tasks).
- Project page: History list and "Resume last session". Inbox: finished cards get a Continue box.

## 4. Past-session detail (`D/pages/sessions/[id].vue`)

- **Conversation tab:** reads `GET /api/sessions/:id/messages?after=&limit=&types=` from the hub store, so it works with the machine off. One collapsed `ConsoleToolCall` per tool. Edit/Write render as diffs from `old_string`/`new_string`. Compaction boundaries are marked. Raw toggle, type filters, in-page find, deep link `?m=<seq>`.
- **Facts panel:** outcome (existing `outcome_summary`), title, project, machine, branch, PR, model, duration, turns, tokens split in / out / cache-read / cache-write, cost, files changed, lineage chain, subagents, end reason, transcript location (local / hub / expired).
- **End reason:** SessionEnd `reason` and StopFailure `error`. The agent must stop dropping failed and stopped sessions (`A/daemon.ts:724`).

## 5. Search and filters

`GET /api/history?q=&project=&machine=&branch=&from=&to=&status=&origin=&pr=&cursor=&limit=50`

- Keyset pagination on `last_message_at`.
- `q` runs FTS5 `MATCH` with `snippet()`, plus title, cwd and PR URL. A hit opens the session at that message.
- Sessions index gets a server-paged History tab with filters in the URL (today `D/stores/sessions.ts:98` loads everything); `CommandBar` uses the same endpoint.

## 6. Phases

| Phase | Delivers                                                                                                                                                                                                                                                                                           | Effort | Files                                                                                                                                                                                                                                                                                                       |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | See every past session still on disk, one-click resume: metadata-only scan and backfill, History tab with filters and LIKE search on title and first prompt, Resume / Continue / Fork on the origin machine, on-demand transcript for ended sessions (drop the "must be listed" gate, `A/daemon.ts:1030-1032`) | M      | migration 025 (sessions columns, `session_transcripts`), new `A/history-scanner.ts`, `A/rehost.ts`, `A/daemon.ts`, `S/protocol.ts`, `H/dal.ts`, `H/ws/agent-handler.ts`, `H/routes/sessions.ts`, new `H/routes/history.ts`, `D/pages/sessions/index.vue`, `[id].vue`, `SessionRow.vue`, `D/stores/sessions.ts` |
| 2     | Hub-owned content: messages + FTS, raw upload, scrubber, full detail page, global search, cost writer, end reasons, hook rescans                                                                                                                                                         | L      | migration 026, scanner, `A/scrubber.ts`, new `H/transcripts.ts`, `H/retention.ts`, `H/routes/hooks.ts`, `Conversation.vue`, new `ConsoleToolCall.vue`, `CommandBar.vue`, `docker-compose.yml`                                                                                                               |
| 3     | Lineage chains, subagents, files, PR link, project-page history, inbox Continue, restore after sweep                                                                                                                                                                              | M      | scanner, dal, project page, `D/pages/inbox/index.vue`                                                                                                                                                                                                                                                       |
| 4     | Cross-machine resume with chq-hop's code-state steps, handoff from summary, archive/pin, `session_events` retention                                                                                                                                                                            | L      | agent, `scripts/chq-hop.sh` logic, hub routes                                                                                                                                                                                                                                                               |

## 7. Open questions

1. **Raw transcripts on the hub?** They include anything a tool read. Default: yes for main transcripts, scrubbed on read; subagents index-only.
2. **Raise `cleanupPeriodDays` on machines?** Default: no; the hub copy is the archive. Sessions older than 30 days are already gone.
3. **Which directories to index?** Default: every cwd; launching stays limited to allowed roots, with `defaultCwd` becoming a list.
4. **Permission mode on resume?** Default: ask, approvals routed to claudeHQ.
5. **Programmatic sessions (`-p`, SDK) in the list?** Default: indexed but hidden behind a toggle.

To verify first: `A/hooks-config.ts:38` registers SessionStart as an `http` hook, but the hooks notes say it accepts only `command` and `mcp_tool`.
