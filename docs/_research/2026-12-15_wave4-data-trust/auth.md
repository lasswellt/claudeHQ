# Roadmap 11: per-machine agent tokens, enrolment, close :7700, revocable dashboard sessions

Repo at 2d46beb. Paths are relative to the repo root. No secret values were read or copied. Only the key names in agent.env were checked.

## 1. Current auth (every check)

**Agent token (`CHQ_AGENT_TOKEN`, one shared token)**

- `packages/hub/src/server.ts:303-315`: `/ws/agent` reads the `x-agent-token` header and runs `verifyToken` against the env value. On failure it closes 4401. If the env var is unset, the check is skipped.
- `packages/hub/src/auth.ts:12-17`: `verifyToken` hashes both sides with sha256, then `timingSafeEqual`.
- `packages/hub/src/auth.ts:28`: `assertAuthConfig` requires DASHBOARD, AGENT and HOOK tokens at boot.
- `packages/hub/src/ws/agent-handler.ts:93-95, 254-284`: the hub trusts whatever `machineId` arrives in `agent:register`. Line 262 `agents.set(msg.machineId, socket)` silently replaces another machine's socket. That is the impersonation.
  - Later messages are checked against the socket's machineId for only some types (e.g. `:231` for projects). Others use `msg.machineId` as sent (`:122-125`, `:288-326`).
- `packages/hub/src/container-orchestrator.ts:148-158`: hands the shared agent token to container agents. The feature is off in prod (`deploy/unraid/docker-compose.yml:79`).
- Agent side:
  - `packages/agent/src/daemon.ts:209` passes the token to `WsClient`.
  - `packages/agent/src/daemon.ts:233-236` exits if it is unset.
  - `packages/agent/src/ws-client.ts:68-69` sends it as a header.
  - `packages/agent/src/child-env.ts:2` strips it from child processes. Sessions run as the same uid, though, so `~/.config/chq/agent.env` is still readable to them.
- `packages/agent/src/approvals/canusetool-bridge.ts:100` sends `X-Agent-Token` to `/api/approvals/sdk/request`. No hub code checks that header, and the route sits behind the cookie guard, so the call would get a 401. The function has no callers (dead code). Either fix it or delete it with this work.

**Hook token (`CHQ_HOOK_TOKEN`, shared)**

- `packages/hub/src/routes/hooks.ts:18-30`: `hookTokenValid` / `checkHookToken` check the `x-hook-token` header, used on every `/hooks/*` route (`:91-215`).
  - The machine comes from the self-declared `x-chq-machine` header (`:49-50`). A hook call can name any machine or session.
- `packages/hub/src/routes/approvals.ts:122-128`: `/hooks/permission-request` does its own copy of the check. The machine also comes from `x-chq-machine` (`:139-145`).
- `packages/hub/src/server.ts:167-173`: `hookRequestAuthenticated` is a third copy, used only to pick the rate-limit bucket (`:265-273`).
- How sessions get the hook token today (on purpose, readable by every session):
  - `packages/agent/src/hooks-config.ts:149-169` writes http hooks with the header value `${CHQ_HOOK_TOKEN}` plus `allowedEnvVars`. The token is never written into settings.json.
  - `packages/agent/src/child-env.ts:7` keeps `CHQ_HOOK_TOKEN` and `CHQ_MACHINE_ID` in child environments.
  - `scripts/install-agent.sh:132-152` writes it to `agent.env`, `environment.d`, `~/.config/chq/hook.env` (sourced from `.bashrc`) and `~/.ssh/environment`.
  - The hook URL is derived from hubUrl (`hooks-config.ts:53-59`). Today that is `http://<LAN-IP>:7700/hooks/…`, which is cleartext.

**Dashboard token and cookie**

- `packages/hub/src/auth.ts:117-130`: `POST /api/auth/login {token}`.
  - Compares against `CHQ_DASHBOARD_TOKEN`.
  - Adds a 250 ms delay on failure.
  - Rate limit is 10/min (`server.ts:257-261`).
- The cookie is `chq_session=<expiresAtMs>.<HMAC-SHA256(secret, expiresAt)>`, with a 7-day TTL (`auth.ts:5-6, 38-51`). It is stateless: nothing is stored server-side.
  - Attributes: `HttpOnly; SameSite=Strict`, plus `Secure` only when `x-forwarded-proto` is https (`:109-110`).
- `packages/hub/src/auth.ts:112-115`: an `onRequest` guard covers `/api/*`. Exempt paths are `/health`, login, logout, `/hooks/*`, `/ws/agent` and `/ws/dashboard` (`:73-79`).
- `packages/hub/src/server.ts:319-322`: `/ws/dashboard` checks the cookie once, at connect. Then it runs an Origin check (`:323-336`).
- Secret: `CHQ_SESSION_SECRET`. If unset, a random per-process value is used (`auth.ts:99-103`). Compose requires it (`unraid compose:87`).
- **Revocation: none.**
  - Logout (`auth.ts:136-139`) only clears the browser's cookie. A copied cookie stays valid for up to 7 days.
  - The only kill switch is rotating `CHQ_SESSION_SECRET`, which logs out every session.
  - Open dashboard WebSockets are never re-checked.
- The dashboard has no logout button. Only `pages/login.vue` and `middleware/auth.global.ts` touch auth.

## 2. Enrolment design

**Credentials.** Each machine gets two tokens, both bound to its machineId:

- an agent token (WS plus any agent→hub REST);
- a hook token (Claude Code http hooks).

Both are 32 random bytes, base64url, with a prefix: `chqa_…` / `chqh_…`. The hub stores `sha256(token)` hex under a UNIQUE index and looks it up by hash. That is sound for high-entropy tokens and needs no timing-safe compare. A short display prefix (first 8 characters) is kept so the dashboard can identify a token.

**Hook tokens: per-machine, yes.** The hook token has to sit in every session's environment. So:

- A session can always forge hook events for its own machine. That cannot be avoided.
- Per-machine binding removes cross-machine forgery. The hub derives machineId from the token and ignores or rejects a mismatched `x-chq-machine`.
- Revoking one machine does not touch the others.
- Keep it separate from the agent token, so a session never holds the credential that can register a socket.

**Flow**

1. In Settings → Machines, the user clicks **Add / re-enrol machine**, which calls `POST /api/enrollment-codes {machineId?}`. This route requires the cookie.
   - Returns `{code, expiresAt}` once. Example code: `K7QD-M2XP-9H` (10 chars Crockford base32 ≈ 50 bits).
   - TTL is 10 minutes, single use.
   - Stored as `sha256(code)`.
   - The UI shows the install command with a placeholder for the code. The code itself is shown once, with a copy button.
2. On the machine, run `scripts/install-agent.sh --hub-url wss://claudehq.<tailnet>.ts.net --machine-id devbox --enroll`.
   - It prompts for the code, or reads `CHQ_ENROLL_CODE` from env. The code is never a CLI arg, which matches the script's rule at `:6`.
   - It POSTs `https://…/api/enroll {code, machineId}` using `node -e fetch`. Node is already required.
   - On success it gets `{agentToken, hookToken}` back and writes the same files it writes today (`:131-152`). No other file layout changes.
   - Optional: add `chq agent enroll` in `packages/agent/src/cli.ts` later. The script flag is enough for two machines.
3. `POST /api/enroll` is cookie-exempt and rate-limited to 10/min per IP. In one transaction it:
   - verifies the code hash exists, is unused and unexpired;
   - checks the machineId format (`^[A-Za-z0-9._-]{1,64}$`) and, if the code is pre-bound, that machineId matches;
   - marks the code used;
   - **revokes any existing active credentials for that machineId**, so re-enrolling rotates them;
   - inserts the two new credentials and writes an audit row (`audit-log.ts`).

   Failures return 400/401 with no detail and the same delay as login.

4. Revoke: `DELETE /api/machines/:id/credentials`.
   - Sets `revoked_at` and closes the live agent socket with 4401 (new `agentHandler.disconnect(machineId, code)`).
   - The agent's `ws-client.ts:94` currently reconnects forever on close. Add: on 4401, log "not enrolled or revoked: re-run install-agent.sh --enroll" and back off to the maximum.

**Hub auth resolution.** One helper, `resolveMachineAuth(kind, token) → {machineId} | {legacy: true} | null`:

- Credential hit: bound to that machineId; `last_used_at` is updated at most once a minute.
- Otherwise, if the shared token is allowed and the token matches the env value: legacy.
- Otherwise: null.

Used by:

- `/ws/agent` (`server.ts:304-315`), which passes `{boundMachineId}` into `handleConnection`;
- the three hook-token checks, collapsed into one (`hooks.ts:18-30`, `approvals.ts:122-128`, `server.ts:167-173`). Bind it to the request with a Fastify decorator so the rate-limit key generator does not look it up twice.

**Binding rules** (`agent-handler.ts`)

- When the socket is bound, `agent:register` with a different machineId closes 4403.
- Every later message carrying `machineId` must equal the socket's machineId. Generalise the `:231` check into one guard before the `switch` at `:92`.
- On a legacy socket, `agent:register` for a machineId that **has active credentials** closes 4403. Once a machine is enrolled, the shared token can no longer pose as it.
- Hooks: a bound hook token sets the machineId and overrides `x-chq-machine`. A legacy token keeps today's behaviour.

**Migration and kill switch**

- New `hub_settings` key `auth.shared_tokens` = `on` (default) | `off`. It is enforced only when the env var is also present.
- Env `CHQ_ALLOW_SHARED_TOKENS=0` forces it off.
- `assertAuthConfig` (`auth.ts:28`) stops requiring `CHQ_AGENT_TOKEN` / `CHQ_HOOK_TOKEN`. Only DASHBOARD stays required.
- Compose `:?` becomes `:-` (`unraid compose:85-86`).
- Record how each machine last authenticated (`machines.last_auth` = `shared|enrolled`). The UI shows "N machines still on the shared token". Turning sharing **off** is refused while any machine seen in the last 7 days is `shared`. A force option allows it anyway.
- Container agents (off in prod): the orchestrator should mint a credential per container id at spawn (`container-orchestrator.ts:148-158`) and revoke it at stop. Until that exists, the shared token must stay on if containers are enabled.

## 3. Dashboard sessions (server-side)

- Table `dashboard_sessions`:
  - `id TEXT PK` (uuid, shown in the UI)
  - `token_hash TEXT UNIQUE` (sha256 of the cookie value)
  - `created_at`, `last_seen_at`, `expires_at` (INTEGER epoch seconds)
  - `user_agent TEXT`, `ip TEXT`, `revoked_at INTEGER NULL`
- Cookie value: 32 random bytes, base64url, opaque. The HMAC scheme is dropped and `CHQ_SESSION_SECRET` is no longer needed. Leave it tolerated in env.
- `isAuthenticated`: hash the cookie, then a prepared SELECT on `token_hash` where `revoked_at IS NULL AND expires_at > now`.
  - Touch `last_seen_at` only if it is more than 60 s old, so there is no write per request.
  - Keep the fixed 7-day expiry. Optionally make it sliding, with a 30-day absolute cap.
- Routes (all in `auth.ts`):
  - `POST /api/auth/login`: inserts a row and sets the cookie.
  - `POST /api/auth/logout`: revokes the current row and clears the cookie (today it only clears).
  - `GET /api/auth/sessions`: `[{id, createdAt, lastSeenAt, userAgent, ip, current}]`.
  - `DELETE /api/auth/sessions/:id`: revoke one session.
  - `POST /api/auth/logout-all {keepCurrent?: boolean}`: "log out everywhere".
- Live sockets:
  - `/ws/dashboard` (`server.ts:319`) passes the session id into the dashboard handler, which keeps `sessionId → Set<socket>`.
  - Revoking closes those sockets with 4401, and the dashboard redirects to `/login` on 4401.
- Audit: login success and failure, logout, revoke, logout-all. None of these is audited today (infra.md:88).
- Cleanup: the retention job (`retention.ts`) deletes expired or revoked rows older than 30 days.
- Cut-over: old HMAC cookies stop working after deploy, so the user logs in once. That is acceptable for one user. No dual-read is needed.

## 4. Closing :7700

- **What publishes it:**
  - `deploy/unraid/docker-compose.yml:37-38`, `ports: '7700:7700'` on the tailscale container. The hub shares its network namespace (`:69`) and listens on `0.0.0.0:7700` (`:74-75`).
  - The comment at `:33-36` names the two LAN clients that depend on it.
  - The dev compose `deploy/docker-compose.yml:4-5` also publishes it. That is for local use; leave it.
- **What still uses the LAN port:**
  1. **SWAG** (`deploy/unraid/swag/claudehq.subdomain.conf`): `proxy_pass http://10.10.50.220:7700`, serving `https://claudehq.levz.com`. It is LAN/tailnet only, through `allowlist.conf`. This is the likely phone/browser path. The other path is the tailnet `https://claudehq.<tailnet>.ts.net` through Tailscale Serve (`deploy/unraid/ts-serve.json`, proxy to `127.0.0.1:7700`, Funnel off). README:305 describes both.
  2. **The devbox agent:** `~/.config/chq/agent.env` `CHQ_AGENT_HUB_URL` = `ws://10.10.50.220:…` (LAN IP, plain ws). Hooks follow the same base, so `http://10.10.50.220:7700/hooks/*`. Both tokens cross the LAN in cleartext.
     - The keys present are `CHQ_AGENT_TOKEN, CHQ_HOOK_TOKEN, CHQ_MACHINE_ID, CHQ_AGENT_HUB_URL`.
     - `install-agent.sh:3` and README:324 document the LAN URL.
     - The devbox **is** on the tailnet: `tailscale status` shows Running, and a `claudehq` peer is visible. So `wss://claudehq.<tailnet>.ts.net` is reachable today.
- **Replacement paths:**
  - Agents: `wss://claudehq.<tailnet>.ts.net` (Serve terminates TLS and forwards the WS upgrade to `127.0.0.1:7700`). The hooks URL then becomes `https://…/hooks/` automatically through `toHttpUrl`.
  - SWAG: put the `claudehq-tailscale` container on SWAG's user-defined docker network (external network in compose) and change to `proxy_pass http://claudehq-tailscale:7700`.
  - Fallback if the network join is awkward: publish `10.10.50.220:7700` only to SWAG through a host firewall. That is weaker.
- **Safe order:**
  1. Deploy hub code with enrolment, shared token still on. Nothing changes for agents.
  2. On each machine:
     - re-run `install-agent.sh --hub-url wss://claudehq.<tailnet>.ts.net --machine-id <id> --enroll`;
     - check in the dashboard that the machine is online and `last_auth=enrolled`;
     - check that a session's hook events arrive.

     `install-agent.sh:52, 78` already handles hooks left behind under the old hub prefix.

  3. SWAG: join the docker network, change `proxy_pass`, run `nginx -s reload`, and check that `claudehq.levz.com` loads and its WS works. Port 7700 is still open at this point, so rollback is a one-line revert.
  4. Delete `ports: '7700:7700'` and the `:33-36` comment, then `docker compose up -d`. The tailscale container is recreated and the hub restarts with it, because they share a namespace.
     - Check that `curl http://10.10.50.220:7700/health` from the LAN fails.
     - Check that ts.net and levz.com still work.
     - Check that the agents have reconnected.
  5. Settings: turn shared tokens off. Later, remove `CHQ_AGENT_TOKEN` / `CHQ_HOOK_TOKEN` from `.env`.
  - Rollback at any step: put the ports line back, and/or turn shared tokens back on. Agents keep their per-machine tokens, which remain valid.

- Also, separately: Tailscale ACL grants so only the owner and `tag:devbox` can reach `tag:claudehq:443` (infra.md:102).

## 5. Recommendation: tasks (1–3 files each)

Migrations: the next number is **028** (last is `packages/hub/src/migrations/027_session_projects.sql`). They are applied by `db.ts:20-40`.

**Hub**

- **T1** `migrations/028_machine_credentials.sql`:
  - `machine_credentials(id TEXT PK, machine_id TEXT NOT NULL, kind TEXT CHECK(kind IN ('agent','hook')), token_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`, with index `(machine_id, kind) WHERE revoked_at IS NULL`;
  - `enrollment_codes(code_hash TEXT PK, machine_id TEXT, created_at INTEGER, expires_at INTEGER, used_at INTEGER, used_by TEXT)`;
  - `hub_settings(key TEXT PK, value TEXT NOT NULL, updated_at INTEGER)`;
  - `ALTER TABLE machines ADD COLUMN last_auth TEXT`.
- **T2** `migrations/029_dashboard_sessions.sql`: the table from §3.
- **T3** `src/machine-auth.ts` (new) plus its test: token generation and hashing, `createEnrollmentCode`, `redeemEnrollmentCode` (transaction), `resolveMachineAuth`, `revokeMachine`, the settings getter and setter. Prepared statements only.
- **T4** `src/routes/machine-auth.ts` (new) plus `server.ts` registration:
  - `POST /api/enrollment-codes`, `POST /api/enroll` (exempt in `auth.ts isExempt`, 10/min);
  - `GET /api/machines/:id/credentials` (prefix and dates only);
  - `DELETE /api/machines/:id/credentials`;
  - `GET/PUT /api/settings/auth` (`{sharedTokens, machinesOnShared}`).
- **T5** `server.ts` (`/ws/agent` and the rate-limit helper), `ws/agent-handler.ts` (`boundMachineId`, register mismatch 4403, per-message machineId guard, `disconnect()`, `last_auth`), and `auth.ts` (`assertAuthConfig` relaxed). Tests for impersonation: a legacy socket registering an enrolled id gets 4403.
- **T6** `routes/hooks.ts` and `routes/approvals.ts`: one shared `requireHookAuth` that uses `resolveMachineAuth('hook')`. The bound machineId overrides `x-chq-machine`. Tests.
- **T7** `auth.ts` (DB-backed sessions, the new routes, logout revokes) and `server.ts` (pass the session id to the WS). Tests.
- **T8** `ws/dashboard-handler.ts`: session→socket map and close-on-revoke. Also `retention.ts`: sweep old sessions and codes.

**Agent and scripts**

- **T9** `scripts/install-agent.sh`: the `--enroll` flag (code from prompt or `CHQ_ENROLL_CODE`, POST `/api/enroll`, write the existing env files). Change the usage text and examples to `wss://…ts.net`. Also `README.md:319-330`.
- **T10** `packages/agent/src/ws-client.ts`: handle close code 4401/4403 with a clear log line and max backoff. Also delete or fix dead `canusetool-bridge.ts` X-Agent-Token use. Optionally `cli.ts` `chq agent enroll`.

**Dashboard**

- **T11** `pages/settings/security.vue` (new) and `stores/auth.ts` (or extend the existing one):
  - Sessions list showing current, last seen and UA;
  - Revoke, Log out everywhere, and a Log out button;
  - the shared-token switch, with a count of machines still on it.
- **T12** `pages/machines/[id].vue`, `components/machine/EnrollDialog.vue` (new), `stores/machines.ts`:
  - Add/Re-enrol (show the code once, copy, TTL countdown);
  - credential prefixes with dates, and Revoke (with confirm).
- **T13** dashboard WS composable: on 4401, redirect to `/login`. Also `Help` text.

**Deploy**

- **T14** `deploy/unraid/docker-compose.yml` (drop ports 7700, join SWAG's network, `:?` becomes `:-` for agent/hook tokens), `deploy/unraid/swag/claudehq.subdomain.conf` (`proxy_pass` to the container name), and README:305. **Ship this last**, after the §4 steps 1–3 have been done by hand.

**Deploy order, which never locks agents out:**

1. T1–T8 (hub). The shared token keeps working, and enrolled and legacy sockets coexist.
2. T11–T13 (dashboard), in the same hub image.
3. T9–T10, then enrol each machine with a wss URL. Verify each one.
4. T14 (close the port, move SWAG).
5. Flip shared tokens off in Settings.

Rollback is possible at every step until 5, and step 5 is reversible with one toggle.

**Out of scope or noted:**

- Duplicate-register on a bound socket should close the old socket. That is now safe, since only the token holder can do it.
- Token rotation for the dashboard token. Sessions are now revocable, so rotating it no longer has to log everyone out.
- Explicit `Sec-Fetch-Site` check (infra.md:87).
