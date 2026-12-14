# claudeHQ infrastructure / ops / security analysis (2026-12-13)

Scope: read-only review of repo at HEAD 93102c1. No live infra touched. Paths relative to /home/lasswellt/Projects/claudeHQ.

## 0. Status of 2026-11-28 review findings (docs/\_research/2026-11-28_full-review.md)

| ID                                          | Finding                                  | Status now                                                                                                                                                    | Evidence                                                                                                                                                                                                 |
| ------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-1                                         | Shared rate-limit bucket, static counted | FIXED                                                                                                                                                         | `server.ts:166` trustProxy from CHQ_TRUST_PROXY; `server.ts:251-259` keyGenerator per IP, `allowList` exempts non /api,/hooks,/ws                                                                        |
| S-2                                         | Login not rate-limited                   | FIXED                                                                                                                                                         | `server.ts:242-246` onRoute sets 10/min on POST /api/auth/login before plugin registers                                                                                                                  |
| S-3                                         | :7700 open on LAN over plain HTTP        | NOT FIXED                                                                                                                                                     | `deploy/unraid/docker-compose.yml` tailscale service `ports: - '7700:7700'` (binds 0.0.0.0); comment says SWAG + devbox agent need plain HTTP. Agent/hook tokens still cleartext on LAN                  |
| S-4                                         | No security headers                      | MOSTLY FIXED                                                                                                                                                  | `server.ts:118-131,229-235` CSP, XFO DENY, nosniff, Referrer-Policy. Gaps: `script-src 'unsafe-inline'`, `connect-src ws: wss:` (any host), no Permissions-Policy, no HSTS from hub (only SWAG), no COOP |
| S-5                                         | Tailscale Serve broken, node untagged    | PARTIAL                                                                                                                                                       | compose now defaults `TS_EXTRA_ARGS=--advertise-tags=tag:claudehq`; whether tailnet HTTPS certs are enabled cannot be verified from repo                                                                 |
| S-6                                         | Sessions not revocable                   | NOT FIXED                                                                                                                                                     | `auth.ts:40-52` stateless `<expiry>.<hmac>`, 7-day TTL (`auth.ts:6`); logout only clears cookie (`auth.ts:134-137`)                                                                                      |
| S-7                                         | /ws/dashboard no Origin check            | FIXED                                                                                                                                                         | `server.ts:309-321` isOriginAllowed + CHQ_ALLOWED_ORIGINS                                                                                                                                                |
| S-8                                         | /health unauthenticated info             | UNCHANGED                                                                                                                                                     | `server.ts:279-285` (low)                                                                                                                                                                                |
| Health: /health access-log flood            | NOT FIXED                                | `server.ts:279` no `logLevel` route option; Dockerfile HEALTHCHECK is now every 10s (`Dockerfile.hub:79`), so it is 3x worse than the 30s noted in the review |
| Health: agent logs nothing for bg lifecycle | PARTIAL                                  | `daemon.ts` has 17 `log.info`; `agent-view.ts` has 0                                                                                                          |
| Health: claude daemon in agent cgroup       | NOT FIXED                                | `deploy/systemd/chq-agent.service` `KillMode=process`; no `systemd-run` anywhere in agent/deploy/scripts                                                      |
| Health: Compose Manager drift               | UNCHANGED (docs)                         | `deploy/unraid/docker-compose.yml` header still says copy .env "next to this file"                                                                            |
| F-8 health history unbounded                | FIXED                                    | `routes/health.ts:21-26,48-56` 24h retention + `hours` cap                                                                                                    |

## 1. Observability

Current state

- Logs: Fastify pino JSON at `config.logLevel` (`server.ts:162-166`), agent pino (`daemon.ts:44-46`). No `redact` config anywhere (grep) — fine today since headers are not logged by default serializers, but add `redact: ['req.headers.cookie','req.headers["x-agent-token"]','req.headers["x-hook-token"]']` before anyone adds a header serializer.
- No request-id propagation hub<->agent; agent messages carry sessionId only.
- Metrics: none. No `/metrics`, no prom-client / fastify-metrics dependency (`packages/hub/package.json`). Only OTLP _cost_ telemetry exporter (`server.ts:183-185`), no-op unless env set.
- /health: `{status, version:'0.1.0' (hardcoded), uptime, machines, connectedAgents}` (`server.ts:279-285`). Does not check DB writability, WAL size, disk free, or sweeper liveness.
- Agent liveness: hub pings each agent socket and terminates on missed pong (`ws/agent-handler.ts:62-74`), marks machine offline after 60s grace (`agent-handler.ts:176-187`). Offline only surfaces in UI and as `stalled` attention for _working_ sessions (`attention/sweeper.ts:45-50`). An idle machine going offline produces no notification. Hub down produces nothing at all (no external probe).
- Agent heartbeats every 30s (`ws-client.ts:157`); history pruned to 24h.

Recommendations

1. (S) Route option `{ logLevel: 'warn' }` on `/health` (Fastify route-level logLevel: https://fastify.dev/docs/latest/Reference/Routes/#route-level-logging). Also add `disableRequestLogging` for `/_nuxt/*` static.
2. (S) External uptime probe for hub (Uptime Kuma on Unraid, or healthchecks.io dead-man switch) hitting `https://claudehq.levz.com/health` and alerting via existing ntfy. Hub cannot alert on its own death. https://github.com/louislam/uptime-kuma , https://healthchecks.io/docs/
3. (S) Machine-offline notification: when the offline timer fires (`agent-handler.ts:178`) dispatch via NotificationEngine (ntfy) regardless of session state; also "heartbeat gap" (last_seen > 2x interval while socket open).
4. (M) `/metrics` with `fastify-metrics` / `prom-client` (https://github.com/SkeLLLa/fastify-metrics, https://github.com/siimon/prom-client): gauges for connected agents, sessions by status, pending approvals, attention items, WS dashboard clients, DB size + WAL size, sweeper last-run timestamps, request latency histograms. Protect behind auth or bind to tailnet. Pairs with Grafana/Prometheus if the user has them on Unraid; otherwise Uptime Kuma keyword checks on /health JSON are enough for a single-user deployment.
5. (S) Make /health deep: `SELECT 1`, data-dir free space, return 503 on failure; put real version + git sha (build arg) in it.
6. (L, optional) OpenTelemetry tracing — low value for a single-user system; skip unless debugging cross-machine latency (POST bg-sessions 3.6s). `@fastify/otel` exists: https://github.com/fastify/otel

## 2. Data safety

Current state

- `db.ts:12-17` WAL, synchronous=NORMAL, busy_timeout, FKs. No `journal_size_limit`, no periodic `wal_checkpoint(TRUNCATE)`; earlier review saw 475 KB DB + 4.1 MB WAL — harmless, but unbounded in principle if a long reader blocks checkpoints.
- Migrations `db.ts:25-64`: forward-only, each file in a transaction, tracked by name in `_migrations`. No pre-migration backup, no down migrations, no guard against an _older_ hub image starting on a _newer_ schema (it silently runs with unknown tables/columns). 24 migrations so far.
- `scripts/backup.sh` and `Makefile:backup` both run `sqlite3` **inside the hub container**, but `Dockerfile.hub` runtime stage (node:24-bookworm-slim, lines 47-82) never installs the sqlite3 CLI. **Both backup paths are broken** (would fail with "sqlite3: not found"). Makefile also writes the backup into the same volume as the DB.
- Litestream: `deploy/litestream.yml` template references a `--profile backup` in `docker-compose.tailscale.yml`; Unraid compose explicitly says "no Litestream; nightly appdata backup (ZFS snapshot + rsync)". ZFS snapshot is crash-consistent (OK for WAL DBs); a plain rsync of a live db+wal pair is not.
- Retention: recordings (`retention.ts`, 6h sweep, age+size), health history 24h, approval history 30d (`server.ts:425-447`). **No retention for audit_log, sessions, session events/hook events, attention items, session_costs.**
- No restore drill or restore test anywhere.

Recommendations

1. (S) Fix backup: do it from Node in-process with better-sqlite3's online backup API (`db.backup(path)`, https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#backupdestination-options-promise) or `VACUUM INTO` (https://www.sqlite.org/lang_vacuum.html#vacuuminto) on a nightly timer, writing to `/app/data/backups/` with rotation — no CLI dependency. Or add `sqlite3` to the runtime image. The ZFS snapshot then captures a clean copy.
2. (S) Pre-migration snapshot: in `runMigrations`, if any pending migration exists, `VACUUM INTO data/db/pre-migrate-<name>.db` first. Refuse to start if `_migrations` contains names not on disk (downgrade guard).
3. (S) `PRAGMA journal_size_limit = 67108864` and a periodic `wal_checkpoint(TRUNCATE)` (https://www.sqlite.org/wal.html, https://www.sqlite.org/pragma.html#pragma_journal_size_limit). Report WAL size in /health.
4. (M) Retention sweeps for audit_log (e.g. 180d), completed sessions + events (configurable), attention history.
5. (M) Optional off-box replication with Litestream to B2/R2 or a NAS MinIO (https://litestream.io/guides/docker/), plus quarterly restore drill script: restore to temp path, `PRAGMA integrity_check`, start hub against it in a throwaway container, hit /health. https://litestream.io/reference/restore/

## 3. Upgrades and version skew

Current state

- Hub: `git pull` on Unraid checkout then `docker compose up -d --build` (`deploy/unraid/docker-compose.yml` header). No registry image ("No registry image exists"); `deploy/docker-compose.yml` references `ghcr.io/lasswellt/claudehq:latest` which nothing publishes. Live stack runs from Compose Manager dir, not the repo (drift risk from prior review).
- Agent: re-run `scripts/install-agent.sh` (tar copy + `pnpm install` + turbo build + restart) on each machine (`install-agent.sh:107-117`, README:328 "Running it again upgrades in place"). `~/.local/share/claudehq` is not a git checkout, so the installed revision is unknowable except by md5 (as the prior review had to do).
- Versions: agent sends hardcoded `version: '0.1.0'` (`daemon.ts:178`, `cli.ts:13`); hub /health hardcodes `'0.1.0'` (`server.ts:281`); `packages/hub/package.json` says 1.0.0. Hub stores agent version in machine meta (`agent-handler.ts:221`) but never compares. Bug: `arch: process.arch` records the _hub's_ arch, not the agent's (`agent-handler.ts:221`).
- Protocol: no protocol version field in `agent:register` (`shared/src/protocol.ts:40` only `version: z.string()`). Zod `.parse` on both sides means any new/renamed message type makes the older side throw `parseError` and drop the message silently (`ws-client.ts:84-86`), i.e. skew fails silently rather than loudly. Dashboard is bundled into the hub image so dashboard<->hub skew is only a stale-tab issue (no build-id check).

Recommendations

1. (S) Inject real version + git sha at build (tsup `define` / Docker build-arg) into hub /health, agent register, and dashboard. Show agent version per machine and a "outdated" chip when agent sha != hub sha.
2. (S) Add `protocolVersion: number` to `agent:register` and the hub's register ack; hub refuses (close 4426) or warns on major mismatch; agent logs at error. Count and log unknown-message parse errors at warn with the `type` field.
3. (M) Publish hub image to GHCR from CI (tags: sha + semver) so Unraid pulls instead of builds; keep `:latest` pinned to a digest in compose. Rollback = previous tag (with pre-migrate snapshot from §2).
4. (M) Agent self-update: hub command `hub:agent:update` -> agent runs `git fetch && checkout <sha> && pnpm build && systemctl --user restart` from a git checkout (make install-agent clone rather than tar). At minimum write `REVISION` file into `$DEST` at install.
5. (S) Dashboard build-id: hub sends build id in WS hello; dashboard prompts reload on mismatch.

## 4. Security

Current state (beyond §0)

- Auth model: three shared static bearer tokens (dashboard/agent/hook) + HMAC session cookie (`auth.ts`). Single user, no roles. Session secret falls back to random per-process (`auth.ts:99-103`), compose requires it (`unraid compose CHQ_SESSION_SECRET:?`).
- **One fleet-wide CHQ_AGENT_TOKEN; machineId is self-asserted** in `agent:register` (`agent-handler.ts:203-216`). Any holder of the agent token (e.g. a compromised sandbox container or any devbox) can register as another machine, silently replacing its socket (`this.agents.set` overwrites without closing the old one) and receive its `hub:session:*` commands / inputs. No per-machine tokens, no binding of later messages' machineId to the registered one.
- Token rotation: no mechanism; rotation = edit .env, restart hub, re-run install-agent on every machine. No dual-token overlap window. Rotating CHQ_SESSION_SECRET is the only way to revoke cookies.
- Hook token exposure: by design exported into every user process (`install-agent.sh:132-150`: environment.d, ~/.bashrc, ~/.ssh/environment) and kept in child envs (`child-env.ts:1-7`). Every Claude session (running in auto / bypass permission mode per review S-8) can read it via `env`. Its power: post arbitrary hook events, create phantom session rows (`ensureHookSession`), and — importantly — the PermissionRequest hook path means a session could potentially influence its own approval flow. The agent token is correctly scrubbed (`child-env.ts:2`).
- CSRF: SameSite=Strict cookie + JSON-only body parser (`server.ts:327-334`, non-JSON gets 415) + no CORS headers => cross-site and sibling-subdomain (`*.levz.com`) forgery is blocked by preflight. No explicit Origin / Sec-Fetch-Site check on unsafe methods (defense in depth missing).
- Audit log (`audit-log.ts`, table 011): appended from sessions (9), approvals (10), queues (3), attention (2), attach (1), enforcement (1). **Not audited:** login success/failure, logout, agent register/disconnect, rejected agent/WS auth (logged only), session input sent from dashboard (what text was typed into a remote shell), machine/template/notification/repo config changes, rate-limit hits. actor is usually unset (single user).
- Container: hub runs as root (no `USER` in `Dockerfile.hub`); Unraid compose has `no-new-privileges`, mem_limit, no docker.sock (good). Generic `docker-compose.yml` and `deploy/docker-compose.yml` mount `/var/run/docker.sock` into a root hub (root-equivalent on host) and pass `ANTHROPIC_API_KEY`.
- Public domain: claudehq.levz.com via SWAG with LAN/tailnet allowlist (`deploy/unraid/swag/claudehq.subdomain.conf`, include allowlist.conf). Not internet reachable per prior review. `deploy/tailscale-funnel.sh enable` exists and would publish the full hub (not just /hooks/github) to the internet — footgun.

Recommendations (ordered)

1. (S) Close S-3: publish `10.10.50.220:7700:7700` or better, point agent at `wss://claudehq.levz.com/ws/agent` / tailnet HTTPS and drop the LAN publish; firewall to SWAG + devbox IPs. Then only TLS paths carry tokens.
2. (M) Per-machine agent tokens: hub table `machine_tokens(machine_id, token_hash, created_at, revoked_at)`; register must present a token bound to its machineId; dashboard "Add machine" generates one-time enrollment token (also fixes onboarding §5). On duplicate register, close the old socket explicitly and audit it.
3. (S) Server-side sessions (S-6): store session id in SQLite with expiry, revoke on logout, "log out everywhere"; shorten idle TTL (OWASP Session Management: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
4. (S) Audit gaps: login ok/fail, logout, agent register/replace/disconnect, session input (length + hash, or full text behind a flag), config mutations. Add audit_log retention.
5. (S) Defense-in-depth CSRF: reject unsafe methods unless `Sec-Fetch-Site` is `same-origin`/`none` or Origin matches (OWASP CSRF cheat sheet "Fetch Metadata" + "Verifying Origin": https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html, https://web.dev/articles/fetch-metadata).
6. (S) Tighten CSP: `connect-src 'self'` (same-origin ws is covered by 'self' in modern browsers), add `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`, HSTS from hub when x-forwarded-proto=https. Move Nuxt inline bootstrap to hash-based CSP if feasible (https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP).
7. (M) Token rotation: accept a comma-separated list for each token (current + next) so rotation has an overlap window; `chq rotate` script.
8. (S) Hook token blast radius: scope hook-token-authenticated requests to the calling machineId (require `X-Machine-Id` to match a known online machine) and ensure the PermissionRequest decision path cannot be satisfied by the hook token alone; document that sessions can read it. Longer term, per-machine hook tokens derived from the agent enrollment.
9. (S) Tailscale ACL guidance: with `tag:claudehq`, grant only `autogroup:member`/the owner -> `tag:claudehq:443,7700`, and `tag:devbox -> tag:claudehq:443`; deny everything else (https://tailscale.com/kb/1068/acl-tags, https://tailscale.com/kb/1324/grants). Remove or guard `deploy/tailscale-funnel.sh` so it can only expose `/hooks/github` path (Serve/Funnel path handlers https://tailscale.com/kb/1242/tailscale-serve).
10. (S) Run hub as non-root (`USER node`, chown /app/data) and consider `read_only: true` + tmpfs; drop docker.sock from default compose files or move containers feature to a socket proxy (https://github.com/Tecnativa/docker-socket-proxy).
11. (L, only if multi-user needed) Users + roles (viewer/operator/admin) with per-user tokens or OIDC via tailscale identity headers (`Tailscale-User-Login` from Serve: https://tailscale.com/kb/1312/serve#identity-headers) — cheap SSO when accessed over tailnet Serve.

## 5. Agent robustness

Current state

- Reconnect: exponential 1s->30s cap, reset on open (`ws-client.ts:142-155`). **No jitter** (all agents reconnect in lockstep after hub restart; minor with 1-2 machines). No client-side ping/pong — relies on hub ping (`agent-handler.ts:62-74`); a half-open connection from the agent side is only detected when TCP errors, so an agent behind a NAT that dropped state may sit "connected" without receiving commands until hub terminates (hub does terminate, and then agent gets close -> OK in practice).
- Offline queueing: none. `send()` emits `sendFailed` and drops when not connected (`ws-client.ts:104-110`); daemon does not subscribe to `sendFailed` (grep). Session status/exit/output frames during a hub restart are lost, which is one plausible source of stuck `running/dormant` rows (review F-5 / Health finding). The hub-side "session-end repair" migration (024) suggests compensating logic already exists.
- No re-sync on reconnect: register message has no list of live sessions, so the hub cannot reconcile state after a gap (check whether daemon sends a separate session list on reconnect — not in `buildRegisterMessage`).
- cgroup: `claude daemon` spawned by `claude --bg` lives in `chq-agent.service` cgroup; `KillMode=process` keeps it alive but memory accounting and any future `MemoryMax`/KillMode change would kill all sessions; systemd warns "left-over process" each restart. Fix: launch via `systemd-run --user --scope --unit=chq-claude-daemon-<n>` or a dedicated `claude-daemon.service` user unit (https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html, https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html).
- Platforms: Linux systemd only for agent install. `spawn-wsl.ts` spawns sessions inside WSL from a Windows-side agent; README Option B covers hub on WSL2. No launchd plist, no macOS install path, `health.ts` disk via `df -P` (works on macOS), tmux attach assumes tmux. `chq agent status`, `sessions`, `kill` CLI commands are stubs (`cli.ts:29-71`).
- Onboarding a new Linux machine today (count): 1 install mise + Node 24, 2 install claude + log in, 3 install tmux, 4 clone repo, 5 fetch agent + hook tokens from the Unraid .env (manual secret copy), 6 run install-agent.sh with hub URL + machine id, 7 `sudo loginctl enable-linger` if polkit refuses, 8 edit sshd `PermitUserEnvironment` and restart sshd (for ssh `claude --bg`), 9 `claude daemon stop`, 10 open new shell, 11 (if LAN publish is closed) adjust firewall/SWAG allowlist for the new IP. ~10 manual steps with a secret copy-paste and sudo.

Recommendations

1. (S) Add full jitter to backoff (AWS: https://aws.amazon.com/builders/library/timeouts-retries-and-backoff-with-jitter/) and an agent-side ping watchdog (terminate if no pong/hub frame in 2x interval).
2. (M) Bounded outbound queue for state messages (session status/exit/agent-status, not raw output) replayed on reconnect, plus a `agent:sync` with live sessions on every register so the hub reconciles stuck rows.
3. (S) Move the claude daemon out of the agent cgroup (systemd-run --scope or its own unit).
4. (M) Enrollment flow: dashboard "Add machine" -> one-time code -> `curl -fsSL https://hub/install.sh | sh -s -- --code XXXX` that fetches per-machine tokens; check prereqs (node, claude, tmux) with actionable errors. Cuts onboarding to ~3 steps.
5. (M) macOS: launchd user agent plist template + install script branch; document unsupported pieces (tmux attach works; systemd features don't). WSL2: document running the agent inside WSL with systemd=true and the same installer.
6. (S) Implement `chq agent status` via a local unix socket or by querying hub `/api/machines/:id` — useful for support.

## 6. Dev experience

Current state

- **No CI**: no `.github/` directory at all. Lint, type-check, tests, Docker build are all manual. `deploy/docker-compose.yml` references a GHCR image that no workflow builds.
- Tests: `npx vitest run` with Node 24.22.3 — 135 files, 1608 tests, ~6s wall (ran 2026-12-13). Fast; there is no reason not to gate every push.
- Node pitfall: `package.json` `engines.node >=24` but no `.nvmrc`/`.node-version`/`mise.toml` in the repo; default shell node may be v22 (user memory), which breaks better-sqlite3 ABI for hub tests. `engines` is not enforced (no `engine-strict`).
- Release: none. Versions hardcoded 0.1.0/1.0.0; no changelog, no tags.
- Smoke: `scripts/smoke-devbox.sh` is live-only, manual; `scripts/smoke-test.sh` exists for local.

Recommendations

1. (S) Add `mise.toml` (`[tools] node = "24"`, pnpm) and `.node-version`; add `engine-strict=true` to `.npmrc` so pnpm refuses Node 22 (https://mise.jdx.dev/configuration.html, https://pnpm.io/npmrc#engine-strict).
2. (S) GitHub Actions: `pnpm install --frozen-lockfile`, lint, type-check, vitest (setup-node 24), `docker build -f Dockerfile.hub` on PRs; on main/tag push to GHCR (https://docs.github.com/en/actions/use-cases-and-examples/publishing-packages/publishing-docker-images). Add `pnpm audit --prod` / Dependabot.
3. (M) Release process: changesets or tag-driven version, version + sha injected at build (ties to §3).
4. (S) Run `smoke-test.sh` in CI against a container started from the built image (hub boots, migrations apply on empty DB, /health 200, login works).

## Ranked top 12 (risk reduction per effort)

1. S — Fix broken backups (sqlite3 CLI missing from image) with in-process `db.backup()`/VACUUM INTO nightly + pre-migration snapshot + downgrade guard.
2. S — Close LAN plain-HTTP :7700 (S-3): agent/hooks over wss/https, bind/firewall the port.
3. S — CI on GitHub Actions (lint/type/test/docker build) + mise.toml/.node-version + engine-strict.
4. S — External uptime probe + ntfy alert on hub down and on any machine going offline.
5. M — Per-machine agent tokens/enrollment; close old socket on duplicate register (stops machine impersonation; also onboarding).
6. S — Real version/sha + protocolVersion in register/health; warn on skew; log unknown-message parse errors.
7. S — Server-side revocable sessions + shorter TTL (S-6).
8. S — Audit gaps: login/logout, agent register/replace, dashboard input, config changes; add audit/session retention.
9. S — Move claude daemon out of agent cgroup (systemd-run --scope / own unit).
10. M — Agent reconnect hardening: jitter, ping watchdog, state-message queue + session resync on register.
11. S — /health log level + deep health (DB, disk, WAL) + journal_size_limit; `/metrics` (M) after.
12. S — Hardening: hub non-root USER, CSP connect-src 'self' + COOP/Permissions-Policy, Sec-Fetch-Site check, guard tailscale-funnel.sh, Tailscale ACL grants for tag:claudehq.
