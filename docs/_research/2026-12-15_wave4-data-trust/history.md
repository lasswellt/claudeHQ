# Roadmap item 12: History Phase 2 (hub-side scrubbed content, FTS, full conversation view)

H = `packages/hub/src`, A = `packages/agent/src`, D = `packages/dashboard/app`, S = `packages/shared/src`.
Inputs: `docs/_research/2026-12-13_improvement-roadmap/history-design.md` (§2, §4, §5, §6 row 2) and `history-design-review.md` (findings 5, 7, 12, 13, 15, 17, 18). Measured 2026-12-15 on this machine; counts and sizes only, no transcript text read into this file.

## 1. What Phase 1 ships today

**Stored (migration 026, `H/migrations/026_session_history.sql`)**

- `sessions` gains title, first/last_prompt, model, entrypoint, cc_version, first/last_message_at, message/turn/compaction_count, launch_cwd, lineage_via, `discovered_via`, `sort_at` (+ index `(sort_at,id)`) (:3-23).
- `session_transcripts(machine_id, session_id, path, size_bytes, mtime, state)`, PK `(machine_id, session_id)` (:25-33). No `indexed_offset`, no head hash: the design's content cursor columns were left for Phase 2.
- 027 adds `project_id`/`project_source` (`027_session_projects.sql:3-5`). Next free number is **028**.
- Ingest: `H/history-dal.ts:23-133` `ingestHistory()` upserts by `id OR claude_session_id` (:32-34), never touches a running row's status (:115-125), latest `lastMessageAt` owns `machine_id`, sets `reviewed_at=now` on insert (:42). Called from `H/ws/agent-handler.ts:109-110,240-251` after checking `msg.machineId === socketMachineId` (:244), but the socket's machineId is self-declared at register.
- No message content on the hub. Prompts are scrubbed and capped at 500 chars on the agent (`A/history-parse.ts:1,26`; schema caps `S/protocol.ts:478-505`).

**Scanner (`A/history-scanner.ts`, `A/history-worker.ts`, `A/daemon.ts`)**

- Glob is `projects/<dir>/<uuid>.jsonl` only, so no subagents, `.moved` or `.orphaned` files (`history-scanner.ts:12,139-164`).
- Change detection is a cache of `(size, mtimeMs, sha1 of first 4 KiB)` (:85-88). A changed file is **re-parsed from byte 0**: there are no offsets and no incremental parse. The cache lives in memory, so an agent restart re-parses every file.
- Parsing runs in a `worker_threads` Worker when the compiled `history-worker.js` exists, else in-thread with a `setImmediate` yield per 256 KiB (:22-53, `history-worker.ts:177,258`). Lines over 1 MiB are skipped unless their type is a small summary type; the hard cap is 8 MiB (`history-worker.ts:172-187,229-235`).
- Cadence: on connect (full inventory), then every 60 s (`daemon.ts:133,1075-1080`). Batches are at most 200 summaries and 480 KiB (`daemon.ts:134-135,138-156`), sent as `agent:history:index {full}` (`S/protocol.ts:507-515`). A failed send forces a full resend next tick (`daemon.ts:1096-1100`).
- No hook-driven rescan (`hub:history:rescan` does not exist).

**Finished-session conversation today: fetched from the agent on demand, unscrubbed**

- `D/pages/sessions/[id].vue:551-580` (view-only) and `:597-600` (tab) render `D/components/session/ConversationPanel.vue`. It calls `sessionsStore.fetchTranscript` (`D/stores/sessions.ts:187-191`) and polls every 10 s while the session is not finished (`ConversationPanel.vue:33-68`). The rendering component is `D/components/console/Conversation.vue` (101 lines; flat list, tool calls as a one-line `toolName text`).
- Hub: `GET /api/sessions/:id/transcript` (`H/routes/sessions.ts:558-611`) is agent_view only. It returns **409 when the machine is offline** (:567-569), otherwise relays `hub:session:transcript` and waits for `agent:session:transcript` (`S/protocol.ts:356-381`, at most 500 messages, text capped at 8000).
- Agent: `daemon.ts:526-527,1129-1149` → `A/transcript.ts:106-150`. It reads only the **last 2 MiB** of the file (:10,113-121) and maps user text, assistant text and tool_use summaries (:59-97). Tool results and sidechain entries are dropped.
- **Gap (fix in task 1):** `A/transcript.ts` never calls `scrubText`, and the hub relays the messages verbatim. Secrets in prompts and tool inputs reach the browser today.

## 2. Scrubbing

**Existing:** `S/scrub.ts:4-29` holds `SCRUB_PATTERNS` (10: PEM block, `UPPER_*(SECRET|TOKEN|KEY|PASSWORD)=`, `sk-ant-`, `Bearer`, AKIA/ASIA, ghp*, ghs*, github*pat*, xoxb-, xoxp-) and `scrubText`/`capText`. The agent `Scrubber` (`A/scrubber.ts`) wraps it for PTY output. Tests are in `S/__tests__/scrub.test.ts` (7 cases). The review's package-boundary fix (#7) is already done: the scrubber is in shared, so the hub can re-scrub on the way out.

**Pattern hit counts** (match counts only, values not read; some are probably examples or docs):

| pattern                             | main transcripts | subagent transcripts | covered today                  |
| ----------------------------------- | ---------------- | -------------------- | ------------------------------ |
| `UPPER_*KEY/TOKEN/SECRET/PASSWORD=` | 273              | 389                  | yes                            |
| AKIA/ASIA                           | 17               | 26                   | yes                            |
| PEM private-key header              | 3                | 8                    | yes                            |
| URL with `user:pass@`               | 11               | 80                   | **no**                         |
| Google `AIza…` key                  | 2                | 41                   | **no**                         |
| JWT `eyJ….eyJ….sig`                 | 0                | 8                    | **no**                         |
| `Bearer <16+>`                      | 0                | 5                    | yes (but too loose, see below) |
| `sk-ant-` / `sk-…`                  | 0                | 3                    | partly                         |

**Weaknesses of the current set**

- `scrubText` compiles a `new RegExp` per pattern per call (`scrub.ts:26`). Precompile it; the backfill is about 52k strings per machine.
- `Bearer [a-zA-Z0-9\-_.]+` redacts prose such as "Bearer token". Require 16 or more characters.
- `ghp_[a-zA-Z0-9]+` misses `gho_`, `ghu_` and `ghr_`.
- The env pattern misses lowercase keys, `key: value`, JSON `"apiKey": "…"` and `export X="…"` with spaces.
- Every pattern replaces the whole match. For URL credentials and key=value forms, keep the key and the host so the text stays readable. Change the data shape to `SCRUB_RULES: {re: RegExp; replace: string | fn}[]` and keep `SCRUB_PATTERNS` exported for the PTY scrubber's custom-pattern config.
- Order: scrub **before** cap. `history-parse.ts:26` already does this; keep it everywhere, because a cap can cut a token below a pattern's minimum length.
- Tool inputs: scrub each string leaf of `input`, then `JSON.stringify` and cap. Scrubbing serialized JSON lets `[^\s]+` swallow `"}` and breaks the JSON.

**Proposed additions** (S/scrub.ts; flags `g`, plus `i` where noted)

| id           | regex                                                                                                                                                                                           | replace              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| jwt          | `\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`                                                                                                                               | `[REDACTED]`         |
| github       | `\b(?:gh[pousr]_[A-Za-z0-9]{36,}\|github_pat_[A-Za-z0-9_]{22,})`                                                                                                                                | `[REDACTED]`         |
| sk           | `\bsk-(?:ant-\|proj-\|svcacct-)?[A-Za-z0-9_-]{20,}`                                                                                                                                             | `[REDACTED]`         |
| google       | `\bAIza[0-9A-Za-z_-]{35}`                                                                                                                                                                       | `[REDACTED]`         |
| slack        | `\bx(?:ox[abposre]\|app)-[A-Za-z0-9-]{10,}`                                                                                                                                                     | `[REDACTED]`         |
| stripe       | `\b[rs]k_(?:live\|test)_[0-9A-Za-z]{16,}`                                                                                                                                                       | `[REDACTED]`         |
| npm          | `\bnpm_[A-Za-z0-9]{36}\b`                                                                                                                                                                       | `[REDACTED]`         |
| urlcred      | `\b([a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s/@]+@`                                                                                                                                                   | `$1[REDACTED]@`      |
| bearer/basic | `\b(Bearer\|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*`                                                                                                                                                  | `$1 [REDACTED]`      |
| kv (i)       | `\b([a-z0-9_.-]*(?:secret\|token\|passw(?:or)?d\|api[_-]?key\|access[_-]?key\|private[_-]?key\|client[_-]?secret\|credentials?)[a-z0-9_]*)(["']?\s*[:=]\s*)(["']?)([^\s"'(),;]{6,})(?![\w(])\3` | `$1$2$3[REDACTED]$3` |
| conn         | `\b(AccountKey\|SharedAccessKey\|Pwd)=[^;\s]+`                                                                                                                                                  | `$1=[REDACTED]`      |
| pem, aws     | keep the existing two                                                                                                                                                                           |                      |

**Synthetic test vectors** (add to `S/__tests__/scrub.test.ts`). The `→` side is the expected output.

- `AWS_SECRET_ACCESS_KEY=abcd1234abcd1234abcd1234abcd1234abcd1234` → `AWS_SECRET_ACCESS_KEY=[REDACTED]`
- `"apiKey": "zzzzzzzzzzzzzzzz"` → `"apiKey": "[REDACTED]"`; `db_password: hunter2hunter2` → `db_password: [REDACTED]`
- `postgres://app:s3cretpw@db:5432/x` → `postgres://app:[REDACTED]@db:5432/x`
- `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLXRlc3Q` → `[REDACTED]`
- `ghp_` + 36×`a`, `gho_` + 36×`b`, `sk-proj-` + 24×`x`, `AIza` + 35×`c`, `xoxb-1111111111-abcdef`, `sk_live_` + 24×`d`, `npm_` + 36×`e` → `[REDACTED]`
- `Authorization: Bearer abcdefghijklmnop1234` → `Authorization: Bearer [REDACTED]`
- `-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----` → `[REDACTED]`; an unterminated header redacts to the end.
- **Must not change:** `const token = getToken()`, `Bearer token auth is used`, a 40-char git SHA, a UUID, `PRIMARY_KEY_COLUMN` with no `=`, `sk-learn`, `password: ` (empty), `https://example.com/a@b`.
- Run a ReDoS check: 100 KiB of `a=` repeated and 100 KiB of `eyJ` repeated must scrub in under 50 ms.

Scrubbing cannot catch secrets in free-form prose. This is a mitigation, not a guarantee. Keep the hub-side re-scrub on read (design §2) so that pattern updates also cover stored rows.

## 3. Storage

**Measured** (`~/.claude/projects`, 2026-12-15):

| set                        | files | raw bytes     | lines   |
| -------------------------- | ----- | ------------- | ------- |
| main `projects/*/*.jsonl`  | 241   | 770,846,396   | 312,425 |
| subagent/workflow (deeper) | 5,969 | 5,291,632,763 | 826,261 |
| all                        | 6,210 | 6,062,479,159 |         |

Oldest main transcript is 28.9 days old, so these numbers are about one month for one heavy machine. Parse time (Node 24): main 3.5 s, subagents 26.5 s.

Extracted content (bytes = UTF-8 bytes of the text):

| kind                              | main: blocks / bytes | subagents: blocks / bytes |
| --------------------------------- | -------------------- | ------------------------- |
| user prompt text                  | 4,909 / 11.8 MB      | 7,663 / 19.1 MB           |
| assistant text                    | 7,520 / 3.6 MB       | 8,913 / 4.3 MB            |
| thinking (mostly empty or signed) | 12,944 / 0.28 MB     | 62,991 / 0.02 MB          |
| tool_use input JSON               | 19,983 / 21.9 MB     | 123,632 / 107.8 MB        |
| tool_result text                  | 19,980 / 40.0 MB     | 123,577 / 481.6 MB        |
| compact summaries                 | 94 / 1.4 MB          | 1 / 0.03 MB               |

With caps (text 16 KiB, tool input 2 KiB, tool result 2 KiB): main 49 MB, subagents 245 MB.

**Real-size trial** (temp DB in scratchpad, deleted afterwards; main transcripts only; schema below; caps text 16 KiB, tool_use summary 300 chars indexed plus 2 KiB JSON detail, tool_result 2 KiB detail not indexed):

- 52,525 rows.
- With `porter unicode61`: **88 MB file**, of which the FTS index is 9 MB. A 50-hit query takes 2 ms.
- With `trigram`: **137 MB file**, of which the FTS index is 58 MB. The same query takes 5 ms.

**Projection.** Each heavy machine adds about 90 MB a month with porter (about 1.05 GB a year). On the current 1.3 GB DB that is about +7% a month.

- Subagents at the same caps would add about 4×. Keep them index-only, per the design.
- Dropping tool_result detail saves about 18 MB a month.
- Over 12 months, 3 machines reach about 3 GB. The DB file never shrinks without VACUUM, and `backup.ts` snapshots before migrations (`H/db.ts`, migrations section) get larger.

**Per-row content (recommended)**

- `role` (user / assistant), `kind` (prompt / text / tool_use / tool_result / compact / skipped), `tool_name`, `ts` (epoch s), `line_offset`, `block`.
- `text`: what gets indexed. Prompt and assistant text are scrubbed and capped at 16 KiB. For tool_use it is a one-line summary (`command|file_path|pattern|description|url|prompt`, 300 chars, same rule as `A/transcript.ts:13,50-56`).
- `detail`: not indexed. Tool input JSON is scrubbed per leaf and capped at 2 KiB. Edit and Write get 8 KiB so that `old_string`/`new_string` diffs render. Tool result: first 2 KiB, scrubbed, with `is_error`.
- `truncated` flag and `orig_bytes` so the UI can say "cut at 2 KiB".
- **Skip:** thinking, images (store size only), `isMeta`, `api-request-blob`, and lines over 1 MiB (store a `skipped` row with its byte size; `history-worker.ts:172-187` already detects them). Store compact summaries as `kind='compact'` to mark boundaries.
- **Caps:** per session `historyContentMaxPerSessionMb` (default 8; past it, keep only prompts and assistant text). Global `historyContentMaxMb` (default 2048), pruned oldest-session-first in `H/retention.ts`; the session row stays. Expose `content_state` on sessions as `none / partial / indexed / pruned`.

## 4. Full-text search (FTS5)

- **Verified** with the hub's better-sqlite3 12.8.0 (Node 24): SQLite 3.51.3, `sqlite_compileoption_used('ENABLE_FTS5') = 1` (the function is `compileoption`, not `compile_option`). `trigram` and `contentless_delete=1` are both available.
- **Table type: external-content**, `content='session_messages', content_rowid='id'`, with AFTER INSERT/DELETE/UPDATE triggers.
  - Contentless (`content=''`) saves only the duplicated text, which is small here because the index is 9 MB, and it makes `snippet()`/`highlight()` return NULL. Rejected.
  - A regular FTS table would store `text` twice. Rejected.
  - External content requires the delete trigger to pass the old text (`INSERT INTO f(f,rowid,text) VALUES('delete',old.id,old.text)`). Add an `'integrity-check'` command to a maintenance route or test.
- **Tokenizer:** `porter unicode61 remove_diacritics 2` as the default. It is 6× smaller than trigram here. Verified: porter does not find `upsertAgent` inside `upsertAgentView`; trigram does.
  - Mitigation: prefix queries (`"upsert"*`) catch identifier prefixes. Substring search on titles, cwd and PR URLs stays with LIKE on `sessions` (the existing `H/dal.ts:530-533` with `escapeLike`).
  - Option later: a second trigram table over tool_use summaries only (file paths and commands), which is much smaller than over all text.
- **Query sanitization (verified):** raw `dal.ts`, `c++` and `foo AND` throw `fts5: syntax error`. Rule:
  - Split the trimmed input (max 200 chars) on whitespace and drop empty terms.
  - Wrap each term as `"` + term with every `"` doubled + `"`.
  - Join with spaces (implicit AND). Append `*` to the last term if it has 3 or more characters (type-ahead).
  - Cap at 8 terms. Never pass operators through; an "advanced" mode can come later.
  - Wrap the query in try/catch and map an FTS error to 400 `{error:'Invalid search'}`.
- **Ranking:** `bm25(f)` (`ORDER BY rank`), tie-broken by `ts DESC`.
  - Group to sessions: take the top 500 message hits, `GROUP BY session_id`, and use `MIN(rank)` as the session score. Return the best hit's `seq` and `snippet(f,0,'\u0002','\u0003','…',12)`.
  - Use control-char markers rather than HTML. The UI splits on them and renders `<mark>` itself, so no `v-html` and no XSS. Verified: `snippet()` output `call [upsertAgentView] here`.
  - Apply the project, machine, date and origin filters by joining `sessions` after the hit set.
  - Rank-ordered results cannot keyset-paginate, so use `offset` with a maximum of 10 pages.

## 5. Protocol (S/protocol.ts)

Constraints:

- Terminal frames share the agent socket.
- `ws-client.send` has no backpressure (`A/ws-client.ts:106-112`). The hub only watches `bufferedAmount` for dashboards (`H/ws/dashboard-handler.ts:143`).
- `@fastify/websocket` is registered without options (`H/server.ts:284`), so `maxPayload` is the `ws` default of 100 MiB (review #17).
- Recording uploads can reach about 64 MiB per frame (`S/protocol.ts:83-86`: 1000 × 64 KiB). Set `maxPayload` to 72 MiB, not 1 MiB, unless recordings are chunked first.

New messages. Hub-driven pull, one chunk in flight per machine:

- `agent:history:index` summary gains `headHash: string` (sha1 of the first 4 KiB, already computed at `history-scanner.ts:125-137`).
- `hub:history:want {requestId, sessionId, path, fromOffset, reset: boolean}`. The hub sends it when `size_bytes > indexed_offset`, or when `headHash` changed (then `reset`, `fromOffset 0`).
  - The hub keeps a per-machine FIFO and at most 1 want outstanding, with a 30 s timeout and requeue.
  - It is sent only if `agent:register.capabilities` (`S/protocol.ts:46`) includes `history-content`; this is the version gate (review #21).
- `agent:history:content {requestId, machineId, sessionId, fromOffset, toOffset, headHash, eof: boolean, messages: historyMessageSchema[] ≤200, ≤480 KiB}`.
  - `toOffset` is always right after a newline, so a partial trailing line is left for next time (review #12).
  - Message fields: `{uuid?, lineOffset, block, ts?, role, kind, toolName?, text ≤16384, detail? ≤8192, truncated?, origBytes?}`. Use `.catch(undefined)` on optional fields, as at `:485`.
- `hub:history:ack {requestId, sessionId, offset}`. The agent sends the next chunk only after the ack, so a backfill is paced by hub commit speed. The ack carries the hub's authoritative offset.
- `hub:history:rescan {sessionId}`: optional. It is forwarded from the Stop and SessionEnd hooks and gives a faster update than the 60 s poll.

Agent pacing:

- Parse in the Worker from `fromOffset` (extend `summarizeFile` with a `collect` mode).
- Before each send, wait until `ws.bufferedAmount < 256 KiB`. Add a getter on `WsClient`.
- Send at most 4 chunks a second. Pause the whole content sync while any attach or PTY stream has written in the last 2 s; terminal traffic always wins.

Idempotency (review #13):

- The hub applies a chunk only when `fromOffset == session_transcripts.indexed_offset` for `(machine, session)`. Otherwise it ignores the chunk and acks the stored offset, so the agent restarts from there.
- Rows use `INSERT OR IGNORE` on `UNIQUE(session_id, msg_key)`, where `msg_key = uuid||':'||block`, or `'o'||line_offset||':'||block` for uuid-less entries. A replayed chunk is a no-op, and two machines holding copies of one session dedupe (the review measured 0 uuids appearing in two files).
- Commit, offset advance and ack happen in one `db.transaction`.
- `reset`: delete that session's rows only when this machine owns the session (`sessions.machine_id`). Otherwise ignore the reset and let the owner's copy win.

## 6. Dashboard

- **Conversation view**
  - `ConversationPanel.vue` gains a source switch. When `session.content_state` is `indexed` or `partial`, read the hub's `GET /api/sessions/:id/messages?after=&limit=200&kinds=`, page backwards on scroll-up, and keep working with the machine offline. Otherwise fall back to the agent tail (current path).
  - Polling stays at 10 s for live sessions, using `after=<last seq>`.
- **Rendering**
  - Extend `D/components/console/Conversation.vue` (keep the props shape). Add a new `D/components/console/ToolCall.vue` (auto-registered as `<ConsoleToolCall>`): collapsed by default, with summary on the line. Expanding fetches `detail` lazily via `GET /api/sessions/:id/messages/:mid`. Edit and Write render as a two-column old/new diff.
  - Mark compaction boundaries. Add a `skipped`/`truncated` note, kind filters (prompts / Claude / tools), and deep link `?m=<seq>` that scrolls and highlights.
  - Follow console rules: plain HTML, scoped CSS, theme vars, no mdi, touch targets of at least 44 px.
  - Use a simple windowed list (render ±200 around the viewport) because sessions reach thousands of rows.
- **Search UI**
  - The History tab already has `q` in the URL (`D/pages/sessions/index.vue:23-65`; store `D/stores/history.ts:78-114`).
  - Add `mode=content` (a "Search conversations" toggle next to the box). It calls `GET /api/history/search`, and each row shows its best snippet in `<mark>` segments. Clicking a row opens `/sessions/:id?m=<seq>`.
  - The project home (`D/pages/projects/[id].vue`) gets the same search box scoped to `project=`.
  - `CommandBar.vue:98` ("Search pages and sessions") gets a "Search conversations for '…'" item that routes to that URL; no inline results in v1.
- **States:** loading, empty ("No messages match" / "Content not indexed yet: N% of this machine's history"), error with retry.

## 7. Recommendation

**Precondition (hard).** Per-machine agent tokens (roadmap item 11) ship first.

- Today one `CHQ_AGENT_TOKEN` authenticates every agent (`H/server.ts:304-316`). `machineId` is self-declared, and the same token is injected into job containers (`H/container-orchestrator.ts:148-158`).
- The check at `agent-handler.ts:244` therefore only proves "same socket". It does not prove which machine the socket is.
- Content ingest would let any token holder write searchable, dashboard-rendered text into any machine's sessions, or reset them.
- Required: bind `machineId` to the token at register, and refuse history messages from container agents.
- Raw gzip upload (design §2 tier 2) stays **out** of this item. It is a later item, also gated on tokens.

**Design summary.** Migration `028_session_messages.sql`:

```sql
ALTER TABLE session_transcripts ADD COLUMN indexed_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_transcripts ADD COLUMN head_hash TEXT;
ALTER TABLE session_transcripts ADD COLUMN content_at INTEGER;
ALTER TABLE sessions ADD COLUMN content_state TEXT CHECK (content_state IN ('none','partial','indexed','pruned'));
ALTER TABLE sessions ADD COLUMN content_bytes INTEGER NOT NULL DEFAULT 0;
CREATE TABLE session_messages (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, msg_key TEXT NOT NULL,
  line_offset INTEGER NOT NULL, block INTEGER NOT NULL, ts INTEGER,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  kind TEXT NOT NULL CHECK (kind IN ('prompt','text','tool_use','tool_result','compact','skipped')),
  tool_name TEXT, text TEXT NOT NULL DEFAULT '', detail TEXT, is_error INTEGER, truncated INTEGER NOT NULL DEFAULT 0,
  orig_bytes INTEGER, UNIQUE (session_id, msg_key));
CREATE INDEX idx_session_messages_order ON session_messages(session_id, ts, line_offset, block);
CREATE VIRTUAL TABLE session_messages_fts USING fts5(text, content='session_messages', content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2');
-- triggers ai/ad/au keep fts in sync (tool_result rows insert '' text: cheap)
```

Routes (new `H/routes/history.ts` handlers, Zod-validated):

- `GET /api/sessions/:id/messages?after=&before=&limit≤500&kinds=` returns `{messages, next?, contentState}`.
- `GET /api/sessions/:id/messages/:mid` returns the detail, re-scrubbed on the way out.
- `GET /api/history/search?q=&project=&machine=&from=&to=&origin=&page=` returns `{sessions:[…row, hit:{seq,snippet}]}`.
- `DELETE /api/sessions/:id/messages` forgets the content and sets `content_state='pruned'` (review #15 deletion).

**Tasks (1–3 files each, in order)**

1. **Scrubber v2.** `S/scrub.ts` (precompiled rules with replacers; keep `SCRUB_PATTERNS` and `scrubText` signatures) and `S/__tests__/scrub.test.ts` (vectors above plus ReDoS timing). (S)
2. **Scrub the on-demand transcript now.** `A/transcript.ts` (`scrubText` before the slice at :79, :85, :89) plus its test. This is independent of tokens and closes a live leak. (S)
3. **Protocol.** `S/protocol.ts`: `historyMessageSchema`, `agent:history:content`, `hub:history:want`, `hub:history:ack`, `hub:history:rescan`, `headHash` on the summary, `history-content` capability constant; `S/__tests__/protocol*.test.ts`. (S)
4. **Migration 028 + DAL.** `H/migrations/028_session_messages.sql`, `H/history-content-dal.ts` (`applyContentChunk` with offset CAS, `listMessages`, `getMessage`, `searchMessages` with the sanitizer, `forgetContent`), and `H/__tests__/history-content-dal.test.ts` (replay, out-of-order, reset by non-owner, FTS sync, `integrity-check`, `"c++"` query). (M)
5. **Agent extractor.** `A/history-parse.ts` (`ContentExtractor`: entry → rows, per-leaf scrub, caps, skipped rows) and `A/history-worker.ts` (collect from offset, end at last newline, 480 KiB / 200-row chunks), plus `A/__tests__/history-parse.test.ts`. (M)
6. **Agent sender.** `A/daemon.ts` (handle want / ack / rescan, advertise the capability, pause while terminal traffic is active, 4 chunks/s) and `A/ws-client.ts` (`bufferedAmount` getter). (M)
7. **Hub scheduler.** `H/ws/agent-handler.ts` (handle `agent:history:content`, send want after index ingest, per-machine FIFO with 1 in flight, 30 s timeout, capability and container gate) and `H/history-dal.ts` (store `head_hash`, compute which files need wants). (M)
8. **Hub routes.** `H/routes/history.ts` (messages, message detail, search, delete) and `H/__tests__/history-routes.test.ts`. (S-M)
9. **Retention + payload.** `H/retention.ts` (`historyContentMaxMb` oldest-first prune, per-session cap, setting `content_state`) and `H/server.ts` (explicit `maxPayload`). Add config keys in `S/config.ts`. (S)
10. **Hook rescan (optional).** `H/routes/hooks.ts` forwards Stop/SessionEnd as `hub:history:rescan` to the owning agent; the daemon rescans that one file. (S)
11. **Conversation view.** `D/components/session/ConversationPanel.vue` (hub source + paging + `?m=`), `D/components/console/Conversation.vue` (kinds, compaction marks, windowing), and new `D/components/console/ToolCall.vue` (collapsed call, lazy detail, Edit diff). (M)
12. **Store.** `D/stores/sessions.ts` or a new `D/stores/conversation.ts` (`fetchMessages`, `fetchMessageDetail`) plus a store test. (S)
13. **Search UI.** `D/pages/sessions/index.vue` (content-search toggle, snippet rows), `D/stores/history.ts` (`searchContent`, URL sync), and `D/components/console/CommandBar.vue` ("Search conversations" item). (M)
14. **Docs.** `D/pages/help/index.vue` and README: what is stored, what is scrubbed, caps, how to forget a session. (S)

**Ordering:** 1 and 2 can ship now. Tasks 3–9 come after per-machine tokens. Tasks 11–13 come after 8. Deploy the hub before agents (the capability gate makes old agents simply not receive wants).

**Open decisions for the owner**

- (a) Store tool_result heads at all (−18 MB a month if not).
- (b) Subagent content (default no; about 4× size).
- (c) Default global cap (2 GB proposed).
- (d) Whether `-p`/SDK (`sdk-cli`) sessions get content, or only interactive ones. They are about 69% of files, so skipping them roughly halves growth.
