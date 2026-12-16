# Roadmap 13: hub/agent version + protocol check, resync on reconnect

Roadmap refs: `docs/_research/2026-12-13_improvement-roadmap.md:101` (gate resume on agent version + timeout),
`:141` (no version/protocol check; all report 0.1.0), `:144` (agent drops msgs while reconnecting, no live-session
resend; likely cause of stuck `running` rows), `:188` (item 13), `:215` (risk: deploy hub first + gating).
codebase.md:128 notes ws-client reconnect/heartbeat/drop-on-disconnect untested.

## 1. Handshake today

- `agent:register` = `packages/shared/src/protocol.ts:38-49`: machineId, `version: z.string()`, maxSessions, os,
  sshHost?, **`capabilities?: string[]` (already exists, :46)**, projectRoots?.
- Agent builds it in `packages/agent/src/ws-client.ts:28-43`; capabilities hardcoded `['projects','history','resume']` (:37).
  Sent on every `open` (:72-78). Version passed from `daemon.ts:210` as literal `'0.1.0'`.
- Hub `ws/agent-handler.ts:262-285` handleRegister: clears offline timer, `agents.set`, upserts machine with
  `meta = {version, os, arch: process.arch}` (:269; note `arch` is the HUB's arch, bug), stores capabilities in a
  WeakMap per socket (:43, :276), broadcasts `machine:updated`. No version comparison, no reply/ack to the agent.
- `hasCapability()` (:218-221) already used: `routes/resume.ts:54` ("Agent too old" reason, :59),
  `routes/projects.ts:148,173`. Nothing else is gated; `sendToAgent` (:211-216) sends anything.
- **Bug: version is lost after 30 s.** `handleHeartbeat` (:287-297) calls `dal.updateMachineHeartbeat` which does
  `UPDATE machines SET last_seen=?, meta=?` (`dal.ts:72-73,360-362`) with `{cpuPercent,memPercent,activeSessions}`,
  overwriting `{version,os,arch}`. `MachineRecord.meta` (`shared/src/types.ts:89-93`) claims version/os/arch;
  `pages/machines/[id].vue:79` shows `meta?.os` -> "Unknown" after first heartbeat.

### Unknown/invalid message handling
- Hub: `agentToHubSchema.parse` (discriminatedUnion, `protocol.ts:517`) inside try at `agent-handler.ts:87-181`;
  any failure -> `log.warn({err}, 'Failed to parse agent message')` (:179), message dropped, socket stays open.
  Known-but-unhandled types -> `log.debug` (:170-175). Not counted, not surfaced.
- Agent: `hubToAgentSchema.parse` (`protocol.ts:599`) at `ws-client.ts:83-91`; failure -> `emit('parseError')`
  (:90). **No listener anywhere** (grep: only ws-client.ts emits it) -> fully silent drop. This is the
  "old agent drops new messages silently" risk: e.g. `hub:session:resume` to an old agent vanishes, request hangs.
- Zod objects strip unknown keys, so *new optional fields* are safe both ways; *new types or new enum values*
  fail the whole message.
- Agent send while disconnected: `ws-client.ts:106-112` emits `sendFailed` -> no listener -> dropped
  (includes `agent:session:ended`, output chunks, facts).

## 2. Where versions come from

- All `package.json` are `1.0.0` (agent/hub/dashboard/shared), but code reports literals `'0.1.0'`:
  `agent/src/daemon.ts:210`, `agent/src/cli.ts:14`, `hub/src/server.ts:297` (/health), `hub/src/costs/telemetry.ts:149`.
- Hub image: `Dockerfile.hub` (repo root, not deploy/). `.dockerignore` excludes `.git`, so sha must come in as a
  build arg: `ARG CHQ_BUILD_ID=dev` + `ENV CHQ_BUILD_ID=$CHQ_BUILD_ID` in runtime stage; compose
  `build.args: CHQ_BUILD_ID: ${CHQ_BUILD_ID:-dev}`; build with `CHQ_BUILD_ID=$(git rev-parse --short HEAD)`. No CI dir.
- Agent: `scripts/install-agent.sh:110-118` tars SRC_DIR excluding `.git`, then builds in DEST. Compute
  `git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown` before the tar and write
  `$DEST/packages/agent/dist/build-info.json` (or `CHQ_BUILD_ID=` in the systemd env file it already writes).
- Proposal (shared, new `packages/shared/src/version.ts`, exported from index + browser):
  ```ts
  export const PROTOCOL_VERSION = 2;      // bump on any breaking/added hub->agent type
  export const MIN_AGENT_PROTOCOL = 1;    // hub refuses below this
  export const AGENT_CAPABILITIES = ['projects','history','resume','resync'] as const;
  export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];
  export const BUILD_ID_ENV = 'CHQ_BUILD_ID';
  ```
  Old agents (no field) = protocol 1. `version` string = package.json version (read via createRequire or
  inlined at build); `buildId` = git sha. Capabilities stay the fine-grained gate; protocol int is the coarse floor.

## 3. Policy

- Register schema add: `protocolVersion: z.number().int().optional()`, `buildId: z.string().max(64).optional()`.
- Hub on register: `proto = msg.protocolVersion ?? 1`.
  - `proto < MIN_AGENT_PROTOCOL`: send new `hub:register:rejected {reason, minProtocol}`? An old agent can't parse
    it, so instead: `socket.close(4426, 'agent protocol too old')`, log warn, mark machine
    `meta.outdated=true`, broadcast. (Agent reconnect loop will retry every 30 s; acceptable, visible in logs.)
    Start with MIN=1 (flag only, never refuse) until all agents report a protocol.
  - `proto < PROTOCOL_VERSION`: accept, flag `outdated`.
  - Reply `hub:welcome {protocolVersion, minAgentProtocol, hubBuildId}` (new hub->agent type; only sent if agent
    proto >= 2, because old agents would fail parse). Agent logs a warn if hub is older than itself.
- Persist into machines.meta (fix the heartbeat clobber first): `{version, buildId, protocolVersion,
  capabilities, os, arch(agent's)}`. Heartbeat load stays separate (move to its own column or merge JSON).
- Hub send gating: add `sendToAgentIfCapable(machineId, cap, msg)` returning `'sent'|'offline'|'unsupported'`;
  map hub->agent types to required capability (resume, rehost, fit/flow, projects:refresh). Routes return 409
  `{error:'Agent too old ...'}` instead of hanging. Pattern already in `routes/resume.ts:54-59`.
- Dashboard badge "agent out of date": machines grid card `components/machine/MachineCard.vue` (status at :29),
  machine detail `pages/machines/[id].vue:64-86` (add Version/Build row), project home `pages/projects/[id].vue`
  per-machine checkout group (:47-71). Computed from `machine.meta.protocolVersion < hub PROTOCOL_VERSION` or
  `outdated` flag; hub exposes its own protocol/build via `/health` (`server.ts:295-301`) or `/api/features`.
  Console parts: plain text tag, no Vuetify chip on console pages.
- Agent side: listen for `parseError` in daemon and log warn with the raw `type` (rate-limited), so the gap is
  visible on the agent too.

## 4. Reconnect today

- Agent on `connected` (`daemon.ts:395-406`): re-sends register (ws-client :76), restarts bg sync
  (`startBgSync` :729-733 fires `syncBgSessions` immediately -> full `agent:bgsessions` snapshot :840),
  `projectSync.start()` (always sends `agent:projects` on (re)connect, `project-sync.ts:3`), history sync.
- **Not resent:** PTY pool sessions (source='hub', spawned via `hub:session:start`). `pool.list()` exists
  (`pty-pool.ts:127-135`) but nothing sends it. Any `agent:session:ended` emitted while disconnected
  (`daemon.ts:273-280`) is dropped by `send` -> hub row stays `running` forever.
- Hub on close (`agent-handler.ts:183-207`): removes socket, 60 s timer marks machine `offline`. Sessions untouched.
  No reconcile on re-register or hub restart.
- Agent-view rows ARE reconciled by snapshot: `dal.applyAgentViewSnapshot` (`dal.ts:410-430`) ->
  `markMissingEnded` (:219-228) but scoped to `source='agent_view'` (:180). Two consecutive empty snapshots
  required (`agent-handler.ts:302-308`). Attention synced via `syncAttention` after snapshot.
- So stale after a drop: source='hub' sessions (stuck running), their attention items/inbox entries, flow/attach
  viewers state, output gap (chunks dropped, recordings on agent side still complete).

### Resync design
- New agent->hub `agent:sessions:snapshot {machineId, at, sessions:[{sessionId, state, pid, claudeSessionId,
  exitCode?}]}` (cap `resync`), sent right after register and on every reconnect, built from `pool.list()`
  (+ exited-but-unreported ids kept in a small "pendingEnded" map until hub acks).
- Hub `dal.reconcileHubSessions(machineId, present[])` in one transaction: for `source='hub' AND
  status='running' AND machine_id=?` rows absent from snapshot -> `status='failed'`, `ended_at=now`,
  `end_reason='lost_on_reconnect'` (migration adds column, or reuse outcome); present-with-exitCode -> completed/
  failed; present running -> keep, bump last_activity. Return changed ids -> broadcast `session:updated`,
  resolve attention for ended ids (same path as handleSessionEnded).
- Only reconcile when agent has cap `resync`; old agents keep today's behaviour (no false "ended").
- Agent: buffer critical sends while disconnected (ended/facts/started; not output) in a bounded queue
  (e.g. 200) and flush on connect after register; snapshot makes it idempotent anyway.
- Optional: hub startup sweep - mark `source='hub' running` rows on machines with no socket after a grace
  period as `unknown`/failed (covers hub restart while agent gone).

## 5. Tasks (1-3 files each)

1. **T1 shared**: `shared/src/version.ts` (PROTOCOL_VERSION, MIN_AGENT_PROTOCOL, capabilities), export in
   `index.ts`/`browser.ts`; add `protocolVersion`/`buildId` to register, new `hub:welcome`,
   `agent:sessions:snapshot` in `protocol.ts`. Test: `shared/src/__tests__/protocol.test.ts` old register
   (no fields) still parses; snapshot schema bounds.
2. **T2 hub meta fix**: `dal.ts` heartbeat stops overwriting meta (merge or separate column + migration);
   agent-handler register stores agent arch/version/buildId/protocol/capabilities. Test: `dal.test.ts` meta
   survives heartbeat; `agent-handler-reconnect.test.ts` (FakeSocket exists there) register -> heartbeat -> meta.
3. **T3 agent build id + version**: `daemon.ts:210`, `cli.ts:14` read package version + `CHQ_BUILD_ID`/
   build-info; `ws-client.ts` buildRegisterMessage adds protocolVersion/buildId/caps from shared. Test:
   extend `ws-client-register.test.ts`.
4. **T4 build injection**: `Dockerfile.hub` ARG/ENV, `deploy/docker-compose.yml` build arg,
   `scripts/install-agent.sh` writes sha. Hub `/health` (`server.ts:297`) + telemetry use real version/buildId/
   protocol. Test: route test asserts /health has protocolVersion.
5. **T5 hub policy + gating**: agent-handler register compares protocol, sets outdated, sends `hub:welcome`
   when proto>=2, closes below MIN; `sendToAgentIfCapable`; logs unknown-type parse failures with `type`.
   Test: FakeSocket register proto 1 -> no welcome, outdated true; proto 2 -> welcome in `sent`;
   below MIN -> closed with 4426; gated send returns 'unsupported'.
6. **T6 agent parseError/sendFailed**: daemon listens, logs warn with type (rate-limited); bounded
   pending-critical queue flushed on connect in `ws-client.ts`. Test: new `ws-client-reconnect.test.ts` with a
   real `ws` WebSocketServer on port 0 (close server-side socket, assert reconnect + re-register + flush order).
7. **T7 resync agent**: daemon sends `agent:sessions:snapshot` from `pool.list()` on connected. Test: unit on a
   pure `buildSessionsSnapshot(pool)` helper.
8. **T8 resync hub**: `dal.reconcileHubSessions` + handler case + attention resolve + broadcast. Test:
   in-memory DB: running hub rows A,B; snapshot [A] -> B failed/lost, A running; agent without `resync` cap ->
   no change; agent_view rows untouched.
9. **T9 dashboard badge**: `MachineCard.vue`, `pages/machines/[id].vue` (Version/Build row),
   `pages/projects/[id].vue` per-machine tag; small `useAgentOutdated(machine)` helper. Test: component test
   with machine meta protocol 1 vs current.
10. **T10 routes**: resume/rehost/fit routes use gated send -> 409 with clear error (resume already partly does).

Order: T1 -> T2,T3 -> T5,T7,T8 -> T4,T6,T9,T10. Deploy hub first (it tolerates old agents), then agents.
