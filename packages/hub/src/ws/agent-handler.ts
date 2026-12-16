import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import {
  MIN_AGENT_PROTOCOL,
  PROTOCOL_VERSION,
  BUILD_ID_ENV,
  HISTORY_CONTENT_CAPABILITY,
  agentToHubSchema,
  type agentHistoryContentSchema,
  type agentHistoryIndexSchema,
  type agentProjectsSchema,
  type agentSessionsSnapshotSchema,
  type agentRegisterSchema,
  type HubToAgentMessage,
} from '@chq/shared';
import type { z } from 'zod';
import type { DAL } from '../dal.js';
import { appendRecordingChunks } from '../recordings.js';
import type { AttentionEngine } from '../attention/engine.js';
import type { ContainerOrchestrator } from '../container-orchestrator.js';
import { computeHistoryWants, ingestHistory, type HistoryWant } from '../history-dal.js';
import { applyContentChunk, getIndexedOffset, resetContent } from '../history-content-dal.js';
import { applySnapshot, setProjectRoots } from '../projects-dal.js';
import { linkSessions } from '../project-links.js';
import { hasActiveCredentials } from '../machine-auth.js';

const PING_INTERVAL_MS = 30000;
/** A history pull with no chunk for this long is requeued. */
const HISTORY_WANT_TIMEOUT_MS = 30000;
/** A want is requeued at most this many times before it is dropped until the next index. */
const HISTORY_WANT_MAX_ATTEMPTS = 3;

interface HistoryPull {
  queue: Array<HistoryWant & { attempts: number }>;
  inflight: {
    want: HistoryWant & { attempts: number };
    requestId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null;
}

export class AgentHandler {
  private agents = new Map<string, WebSocket>();
  private offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dal: DAL;
  private readonly db: Database.Database;
  private readonly app: FastifyInstance;
  private readonly recordingsPath: string;
  /** Emits 'bg' with agent:bg:* messages (T-012 awaits agent:bg:started by requestId). */
  readonly bgEvents = new EventEmitter();
  private dashboardBroadcast: ((msg: unknown) => void) | null = null;
  private subscriberBroadcast:
    | ((resource: string, id: string | undefined, msg: unknown) => void)
    | null = null;
  private orchestrator: ContainerOrchestrator | null = null;
  private attentionEngine: AttentionEngine | null = null;
  /** Last `state|waitingFor` fed to the engine per session, so unchanged snapshots do not re-broadcast. */
  private agentViewSignatures = new Map<string, string>();
  /** Consecutive empty snapshots per machine; one empty snapshot must not end every session. */
  private emptySnapshots = new Map<string, number>();
  /** Capabilities each live socket announced at register; dropped on close (not persisted). */
  private capabilities = new WeakMap<WebSocket, Set<string>>();
  /** Sockets that authenticated with a per-machine credential (content is pulled only from these). */
  private enrolledSockets = new WeakSet<WebSocket>();
  /** Per-machine FIFO of history pulls with at most one want in flight. */
  private historyPulls = new Map<string, HistoryPull>();

  constructor(app: FastifyInstance, dal: DAL, db: Database.Database, recordingsPath: string) {
    this.app = app;
    this.dal = dal;
    this.db = db;
    this.recordingsPath = recordingsPath;
  }

  setOrchestrator(orchestrator: ContainerOrchestrator): void {
    this.orchestrator = orchestrator;
  }

  setAttentionEngine(engine: AttentionEngine): void {
    this.attentionEngine = engine;
  }

  setDashboardBroadcast(fn: (msg: unknown) => void): void {
    this.dashboardBroadcast = fn;
  }

  setSubscriberBroadcast(
    fn: (resource: string, id: string | undefined, msg: unknown) => void,
  ): void {
    this.subscriberBroadcast = fn;
  }

  /** Closes a machine's live socket (e.g. 4401 after its credentials were revoked); true when one was open. */
  disconnect(machineId: string, code: number): boolean {
    const socket = this.agents.get(machineId);
    if (!socket) return false;
    socket.close(code, code === 4401 ? 'Unauthorized' : 'Forbidden');
    return true;
  }

  /**
   * `boundMachineId` is set when the socket authenticated with a per-machine credential: it may only
   * register and speak for that machine. Absent means the legacy shared token.
   */
  handleConnection(socket: WebSocket, opts: { boundMachineId?: string } = {}): void {
    const boundMachineId = opts.boundMachineId;
    let machineId: string | null = null;

    // Liveness: ping every interval; a socket that never answered the previous ping is dead.
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    const pingTimer = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, PING_INTERVAL_MS);

    socket.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString()) as unknown;
        const msg = agentToHubSchema.parse(data);

        // One guard for every message carrying a machineId: it must be the socket's own machine.
        if ('machineId' in msg && typeof msg.machineId === 'string') {
          const own = boundMachineId ?? machineId;
          const mismatch = own !== null && msg.machineId !== own;
          // A legacy (shared-token) socket may not register a machine that has enrolled credentials.
          const impersonates =
            msg.type === 'agent:register' &&
            boundMachineId === undefined &&
            hasActiveCredentials(this.db, msg.machineId);
          if (mismatch || impersonates) {
            this.app.log.warn(
              { type: msg.type, claimed: msg.machineId, bound: own },
              'Agent message refused: machineId does not match the authenticated machine',
            );
            socket.close(4403, 'Forbidden');
            return;
          }
        }

        switch (msg.type) {
          case 'agent:register':
            machineId = msg.machineId;
            this.handleRegister(socket, msg, boundMachineId !== undefined ? 'enrolled' : 'shared');
            break;
          case 'agent:heartbeat':
            this.handleHeartbeat(msg);
            break;
          case 'agent:session:started':
            this.handleSessionStarted(msg);
            break;
          case 'agent:session:output':
            this.handleSessionOutput(msg);
            break;
          case 'agent:projects':
            this.handleProjects(machineId, msg);
            break;
          case 'agent:history:index':
            this.handleHistoryIndex(machineId, msg);
            break;
          case 'agent:history:content':
            this.handleHistoryContent(machineId, msg);
            break;
          case 'agent:session:facts':
            this.handleSessionFacts(machineId, msg);
            break;
          case 'agent:session:ended':
            this.handleSessionEnded(msg);
            break;
          case 'agent:sessions:snapshot':
            this.handleSessionsSnapshot(machineId, msg);
            break;
          case 'agent:recording:upload':
            this.handleRecordingUpload(msg);
            break;
          case 'agent:queue:updated':
            this.app.log.debug({ machineId: msg.machineId }, 'Queue update received');
            this.broadcastToDashboard({
              type: 'queue:updated',
              machineId: msg.machineId,
              queue: msg.queue,
            });
            break;
          // CAP-056 / story 016-008: workspace lifecycle messages.
          // Persist the state transition + mark idle_since so the TTL
          // sweeper (016-001) can eventually clean up, and fan out to
          // the dashboard so the workspace view updates live.
          case 'agent:workspace:ready':
            this.handleWorkspaceReady(msg);
            break;
          case 'agent:workspace:error':
            this.handleWorkspaceError(msg);
            break;
          // E007: container sandbox lifecycle handlers.
          case 'agent:container:created':
            this.handleContainerCreated(msg);
            break;
          case 'agent:container:started':
            this.handleContainerStarted(msg);
            break;
          case 'agent:container:stdout':
            this.handleContainerStdout(msg);
            break;
          case 'agent:container:exited':
            this.handleContainerExited(msg);
            break;
          case 'agent:container:stats':
            this.handleContainerStats(msg);
            break;
          case 'agent:container:error':
            this.handleContainerError(msg);
            break;
          case 'agent:bgsessions':
            this.handleBgSessions(msg);
            break;
          case 'agent:bg:started':
          case 'agent:bg:attached':
          case 'agent:bg:detached':
          case 'agent:bg:error':
          case 'agent:bg:replied':
          case 'agent:bg:resumed':
          case 'agent:session:transcript':
          case 'agent:session:rehosted':
            this.app.log.info({ ...msg }, 'Agent-view event');
            this.bgEvents.emit('bg', msg);
            break;
          default:
            // Approval messages are members of the discriminated union
            // (HI-01 fix) but their handlers land in E002 (approvals).
            // Log and drop so unhandled-but-valid messages are observable.
            this.app.log.debug({ type: (msg as { type: string }).type }, 'Unhandled agent message');
            break;
        }
      } catch (err) {
        this.app.log.warn({ err }, 'Failed to parse agent message');
      }
    });

    socket.on('close', () => {
      clearInterval(pingTimer);
      this.capabilities.delete(socket);
      if (machineId && this.agents.get(machineId) === socket) this.clearHistoryPull(machineId);
      if (machineId) {
        // A newer socket may have re-registered this machine; only evict our own.
        if (this.agents.get(machineId) !== socket) return;
        this.agents.delete(machineId);

        // If this was a spawned container agent, mark it stopped immediately.
        this.orchestrator?.markStopped(machineId);

        // Mark offline after 60s timeout
        const timer = setTimeout(() => {
          this.dal.updateMachineStatus(machineId!, 'offline', Math.floor(Date.now() / 1000));
          this.offlineTimers.delete(machineId!);
          const offlineMachine = this.dal.getMachine(machineId!);
          if (offlineMachine) {
            this.broadcastToDashboard({ type: 'machine:updated', machine: offlineMachine });
          }
          this.app.log.info({ machineId }, 'Agent marked offline');
        }, 60000);
        this.offlineTimers.set(machineId, timer);
        this.app.log.info({ machineId }, 'Agent disconnected, offline timer started');
      }
    });
  }

  sendToAgent(machineId: string, msg: HubToAgentMessage): boolean {
    const agent = this.agents.get(machineId);
    if (!agent) return false;
    agent.send(JSON.stringify(msg));
    return true;
  }

  /** Sends only when the agent is connected and announced `capability` at register. */
  sendToAgentIfCapable(
    machineId: string,
    capability: string,
    msg: HubToAgentMessage,
  ): 'sent' | 'offline' | 'unsupported' {
    if (!this.agents.has(machineId)) return 'offline';
    if (!this.hasCapability(machineId, capability)) return 'unsupported';
    return this.sendToAgent(machineId, msg) ? 'sent' : 'offline';
  }

  /** True when the machine's current socket announced `capability` at register. */
  hasCapability(machineId: string, capability: string): boolean {
    const socket = this.agents.get(machineId);
    return socket ? (this.capabilities.get(socket)?.has(capability) ?? false) : false;
  }

  getConnectedAgentIds(): string[] {
    return [...this.agents.keys()];
  }

  private handleProjects(
    socketMachineId: string | null,
    msg: z.infer<typeof agentProjectsSchema>,
  ): void {
    if (!socketMachineId || msg.machineId !== socketMachineId) {
      this.app.log.warn({ machineId: msg.machineId }, 'agent:projects from unregistered socket');
      return;
    }
    applySnapshot(this.db, msg.machineId, msg.projects);
    linkSessions(this.db, { machineId: msg.machineId });
    this.broadcastToDashboard({ type: 'projects:updated', machineId: msg.machineId });
  }

  private handleHistoryIndex(
    socketMachineId: string | null,
    msg: z.infer<typeof agentHistoryIndexSchema>,
  ): void {
    if (!socketMachineId || msg.machineId !== socketMachineId) {
      this.app.log.warn(
        { machineId: msg.machineId },
        'agent:history:index from unregistered socket',
      );
      return;
    }
    ingestHistory(this.db, msg.machineId, msg.sessions);
    this.enqueueHistoryWants(
      msg.machineId,
      computeHistoryWants(this.db, msg.machineId, msg.sessions),
    );
  }

  private clearHistoryPull(machineId: string): void {
    const pull = this.historyPulls.get(machineId);
    if (pull?.inflight) clearTimeout(pull.inflight.timer);
    this.historyPulls.delete(machineId);
  }

  /** Content is pulled only over a credential-bound socket that announced `history-content`. */
  private canPullHistory(machineId: string): boolean {
    const socket = this.agents.get(machineId);
    return (
      socket !== undefined &&
      this.enrolledSockets.has(socket) &&
      this.hasCapability(machineId, HISTORY_CONTENT_CAPABILITY)
    );
  }

  private enqueueHistoryWants(machineId: string, wants: HistoryWant[]): void {
    if (wants.length === 0 || !this.canPullHistory(machineId)) return;
    let pull = this.historyPulls.get(machineId);
    if (!pull) {
      pull = { queue: [], inflight: null };
      this.historyPulls.set(machineId, pull);
    }
    for (const w of wants) {
      const queued = pull.queue.find((q) => q.sessionId === w.sessionId);
      if (queued) {
        Object.assign(queued, w);
      } else if (pull.inflight?.want.sessionId !== w.sessionId) {
        pull.queue.push({ ...w, attempts: 0 });
      }
    }
    this.pumpHistory(machineId);
  }

  /** Sends the next queued want when none is in flight. */
  private pumpHistory(machineId: string): void {
    const pull = this.historyPulls.get(machineId);
    if (!pull || pull.inflight) return;
    while (pull.queue.length > 0) {
      const want = pull.queue.shift();
      if (!want) break;
      if (want.reset && !resetContent(this.db, machineId, want.sessionId)) continue;
      const requestId = randomUUID();
      const sent = this.sendToAgentIfCapable(machineId, HISTORY_CONTENT_CAPABILITY, {
        type: 'hub:history:want',
        requestId,
        sessionId: want.sessionId,
        path: want.path,
        fromOffset: want.reset ? 0 : want.fromOffset,
        reset: want.reset,
      });
      if (sent !== 'sent') {
        this.clearHistoryPull(machineId);
        return;
      }
      pull.inflight = {
        want,
        requestId,
        timer: setTimeout(
          () => this.onHistoryTimeout(machineId, requestId),
          HISTORY_WANT_TIMEOUT_MS,
        ),
      };
      return;
    }
  }

  private onHistoryTimeout(machineId: string, requestId: string): void {
    const pull = this.historyPulls.get(machineId);
    if (pull?.inflight?.requestId !== requestId) return;
    const { want } = pull.inflight;
    pull.inflight = null;
    want.attempts += 1;
    this.app.log.warn(
      { machineId, sessionId: want.sessionId, attempts: want.attempts },
      'history content pull timed out',
    );
    if (want.attempts < HISTORY_WANT_MAX_ATTEMPTS) pull.queue.push(want);
    this.pumpHistory(machineId);
  }

  private handleHistoryContent(
    socketMachineId: string | null,
    msg: z.infer<typeof agentHistoryContentSchema>,
  ): void {
    if (!socketMachineId || msg.machineId !== socketMachineId) {
      this.app.log.warn(
        { machineId: msg.machineId },
        'agent:history:content from unregistered socket',
      );
      return;
    }
    const pull = this.historyPulls.get(socketMachineId);
    const inflight = pull?.inflight;
    if (!pull || !inflight || inflight.requestId !== msg.requestId) {
      this.app.log.debug(
        { machineId: socketMachineId },
        'agent:history:content for no pending want',
      );
      return;
    }
    if (inflight.want.sessionId !== msg.sessionId) return;
    const result = applyContentChunk(this.db, socketMachineId, msg);
    this.sendToAgent(socketMachineId, {
      type: 'hub:history:ack',
      requestId: msg.requestId,
      sessionId: msg.sessionId,
      offset: result.offset,
    });
    clearTimeout(inflight.timer);
    // Done on eof, or when the hub has no row for the session (nothing to resume from).
    const rowMissing =
      !result.applied && getIndexedOffset(this.db, socketMachineId, msg.sessionId) === null;
    if ((result.applied && msg.eof) || rowMissing) {
      pull.inflight = null;
      this.pumpHistory(socketMachineId);
      return;
    }
    // More chunks to come (or the agent restarts from the acked offset): keep the want in flight.
    inflight.timer = setTimeout(
      () => this.onHistoryTimeout(socketMachineId, inflight.requestId),
      HISTORY_WANT_TIMEOUT_MS,
    );
  }

  private handleRegister(
    socket: WebSocket,
    msg: z.infer<typeof agentRegisterSchema>,
    authKind: 'enrolled' | 'shared',
  ): void {
    // Clear any pending offline timer
    const timer = this.offlineTimers.get(msg.machineId);
    if (timer) {
      clearTimeout(timer);
      this.offlineTimers.delete(msg.machineId);
    }

    this.agents.set(msg.machineId, socket);

    const protocolVersion = msg.protocolVersion ?? 1;
    const outdated = protocolVersion < PROTOCOL_VERSION;
    if (protocolVersion < MIN_AGENT_PROTOCOL) {
      this.app.log.warn(
        { machineId: msg.machineId, protocolVersion, min: MIN_AGENT_PROTOCOL },
        'Agent protocol below minimum',
      );
    }

    this.dal.upsertMachine({
      id: msg.machineId,
      lastSeen: Math.floor(Date.now() / 1000),
      status: 'online',
      maxSessions: msg.maxSessions,
      meta: JSON.stringify({
        version: msg.version,
        os: msg.os,
        arch: msg.arch ?? 'unknown',
        buildId: msg.buildId,
        protocolVersion,
        capabilities: msg.capabilities ?? [],
        outdated,
      }),
      sshHost: msg.sshHost,
    });

    this.db.prepare('UPDATE machines SET last_auth = ? WHERE id = ?').run(authKind, msg.machineId);

    this.capabilities.set(socket, new Set(msg.capabilities ?? []));
    if (authKind === 'enrolled') this.enrolledSockets.add(socket);
    this.clearHistoryPull(msg.machineId);
    // Old agents cannot parse hub:welcome, so only agents reporting protocol >= 2 get it.
    if (protocolVersion >= 2) {
      const hubBuildId = process.env[BUILD_ID_ENV];
      socket.send(
        JSON.stringify({
          type: 'hub:welcome',
          protocolVersion: PROTOCOL_VERSION,
          minAgentProtocol: MIN_AGENT_PROTOCOL,
          ...(hubBuildId ? { hubBuildId: hubBuildId.slice(0, 64) } : {}),
        } satisfies HubToAgentMessage),
      );
    }
    if (msg.projectRoots) setProjectRoots(this.db, msg.machineId, msg.projectRoots);

    const registeredMachine = this.dal.getMachine(msg.machineId);
    if (registeredMachine) {
      this.broadcastToDashboard({ type: 'machine:updated', machine: registeredMachine });
    }

    // If this machine ID corresponds to a spawned container agent, promote it to running.
    this.orchestrator?.markRunning(msg.machineId);

    this.app.log.info({ machineId: msg.machineId, version: msg.version }, 'Agent registered');
  }

  private handleHeartbeat(msg: {
    machineId: string;
    activeSessions: number;
    cpuPercent: number;
    memPercent: number;
  }): void {
    this.dal.updateMachineHeartbeat(
      msg.machineId,
      Math.floor(Date.now() / 1000),
      JSON.stringify({
        cpuPercent: msg.cpuPercent,
        memPercent: msg.memPercent,
        activeSessions: msg.activeSessions,
      }),
    );
    // CAP-075 (story 012-005): persist heartbeat into the
    // machine_health_history time series so the dashboard sparklines
    // and the workforce scheduler have real data to read.
    this.app.recordHealthData(
      msg.machineId,
      msg.cpuPercent,
      msg.memPercent,
      null,
      msg.activeSessions,
    );
  }

  private handleBgSessions(msg: {
    machineId: string;
    sessions: Parameters<DAL['applyAgentViewSnapshot']>[1];
  }): void {
    if (msg.sessions.length === 0) {
      const empties = (this.emptySnapshots.get(msg.machineId) ?? 0) + 1;
      this.emptySnapshots.set(msg.machineId, empties);
      if (empties < 2) return;
    } else {
      this.emptySnapshots.delete(msg.machineId);
    }
    const { changedIds, upserted, ended } = this.dal.applyAgentViewSnapshot(
      msg.machineId,
      msg.sessions,
    );
    this.syncAttention(msg.sessions, changedIds);
    if (changedIds.length === 0) return;
    this.app.log.debug(
      { machineId: msg.machineId, upserted, ended },
      'Agent-view snapshot applied',
    );
    for (const id of changedIds.slice(0, 50)) {
      const session = this.dal.getSession(id);
      if (session) this.broadcastToDashboard({ type: 'session:updated', session });
    }
  }

  /** Feed agent-view `state` / `waitingFor` to the attention engine; ended sessions resolve their items. */
  private syncAttention(
    sessions: Parameters<DAL['applyAgentViewSnapshot']>[1],
    changedIds: string[],
  ): void {
    const engine = this.attentionEngine;
    if (!engine) return;
    const present = new Set(sessions.map((s) => s.sessionId));
    for (const s of sessions) {
      if (s.state === undefined && !s.waitingFor) continue;
      const signature = `${s.state ?? ''}|${s.waitingFor ?? ''}`;
      if (this.agentViewSignatures.get(s.sessionId) === signature) continue;
      this.agentViewSignatures.set(s.sessionId, signature);
      engine.apply({
        sessionId: s.sessionId,
        event: { kind: 'agent_view', state: s.state, waitingFor: s.waitingFor },
      });
    }
    for (const id of changedIds) {
      if (present.has(id)) continue;
      this.agentViewSignatures.delete(id);
      engine.apply({ sessionId: id, event: { kind: 'session_end' } });
    }
  }

  private handleSessionStarted(msg: {
    sessionId: string;
    machineId: string;
    prompt: string;
    cwd: string;
    pid: number;
  }): void {
    this.dal.updateSession(msg.sessionId, {
      status: 'running',
      pid: msg.pid,
      startedAt: Math.floor(Date.now() / 1000),
      recordingPath: `${msg.sessionId}.jsonl`,
    });

    const session = this.dal.getSession(msg.sessionId);
    this.broadcastToDashboard({ type: 'session:updated', session });
    this.app.log.info({ sessionId: msg.sessionId, pid: msg.pid }, 'Session started');
  }

  private handleSessionFacts(
    machineId: string | null,
    msg: {
      sessionId: string;
      branch?: string | null | undefined;
      headSha?: string | null | undefined;
      diff?: { filesChanged: number; insertions: number; deletions: number } | null | undefined;
    },
  ): void {
    const existing = this.dal.getSession(msg.sessionId);
    if (!existing || !machineId || existing.machine_id !== machineId) {
      this.app.log.debug(
        { sessionId: msg.sessionId },
        'Ignoring session facts for unknown or foreign session',
      );
      return;
    }
    this.dal.updateSessionFacts(msg.sessionId, {
      ...(msg.branch ? { branch: msg.branch } : {}),
      ...(msg.headSha ? { headSha: msg.headSha } : {}),
      ...(msg.diff ? { diff: msg.diff } : {}),
    });
    const session = this.dal.getSession(msg.sessionId);
    this.broadcastToDashboard({ type: 'session:updated', session });
  }

  private handleSessionOutput(msg: {
    sessionId: string;
    chunks: Array<{ ts: number; data: string }>;
  }): void {
    this.dal.updateSession(msg.sessionId, {
      lastActivityAt: Math.floor(Date.now() / 1000),
    });

    // Only dashboards subscribed to this session (or session:*) get raw output
    this.broadcastToSubscribers('session', msg.sessionId, {
      type: 'session:output',
      sessionId: msg.sessionId,
      chunks: msg.chunks,
    });
  }

  private handleSessionEnded(msg: {
    sessionId: string;
    exitCode: number;
    claudeSessionId: string | null;
  }): void {
    this.dal.updateSession(msg.sessionId, {
      status: msg.exitCode === 0 ? 'completed' : 'failed',
      exitCode: msg.exitCode,
      claudeSessionId: msg.claudeSessionId ?? undefined,
      endedAt: Math.floor(Date.now() / 1000),
    });

    const session = this.dal.getSession(msg.sessionId);
    this.broadcastToDashboard({ type: 'session:updated', session });
    this.app.log.info({ sessionId: msg.sessionId, exitCode: msg.exitCode }, 'Session ended');
  }

  /** Reconcile hub-started sessions against the agent's own list; only for agents announcing `resync`. */
  private handleSessionsSnapshot(
    socketMachineId: string | null,
    msg: z.infer<typeof agentSessionsSnapshotSchema>,
  ): void {
    if (!socketMachineId || socketMachineId !== msg.machineId) {
      this.app.log.debug(
        { machineId: msg.machineId },
        'Sessions snapshot from unregistered socket dropped',
      );
      return;
    }
    if (!this.hasCapability(socketMachineId, 'resync')) return;
    const { ended } = this.dal.reconcileHubSessions(socketMachineId, msg.sessions);
    for (const { id, status, lost } of ended) {
      // The engine's session_end resolves inbox items but marks the session completed; restore the real outcome.
      this.attentionEngine?.apply({ sessionId: id, event: { kind: 'session_end' } });
      if (status !== 'completed') this.dal.updateSession(id, { status });
      const session = this.dal.getSession(id);
      if (session) this.broadcastToDashboard({ type: 'session:updated', session });
      this.app.log.info({ sessionId: id, status, lost }, 'Session reconciled on resync');
    }
  }

  private handleRecordingUpload(msg: {
    sessionId: string;
    chunks: Array<{ ts: number; data: string }>;
    final: boolean;
  }): void {
    appendRecordingChunks(this.recordingsPath, msg.sessionId, msg.chunks);

    if (msg.final) {
      this.app.log.info({ sessionId: msg.sessionId }, 'Recording finalized');
    }
  }

  // CAP-056 / story 016-008: workspace lifecycle handlers.
  private handleWorkspaceReady(msg: {
    workspaceId: string;
    path: string;
    branch: string;
    diskUsageBytes: number;
  }): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `UPDATE workspaces
         SET status = 'ready', path = ?, branch = ?, disk_usage_bytes = ?,
             last_used_at = ?, idle_since = ?
         WHERE id = ?`,
      )
      .run(msg.path, msg.branch, msg.diskUsageBytes, now, now, msg.workspaceId);
    // Dashboard subscribers filter by type via onAnyMessage.
    this.broadcastToDashboard({
      type: 'workspace:updated',
      workspaceId: msg.workspaceId,
      status: 'ready',
      path: msg.path,
      branch: msg.branch,
      diskUsageBytes: msg.diskUsageBytes,
    });
    this.app.log.info({ workspaceId: msg.workspaceId, path: msg.path }, 'Workspace ready');
  }

  private handleWorkspaceError(msg: { workspaceId: string; error: string; phase: string }): void {
    this.db.prepare("UPDATE workspaces SET status = 'cleanup' WHERE id = ?").run(msg.workspaceId);
    this.broadcastToDashboard({
      type: 'workspace:updated',
      workspaceId: msg.workspaceId,
      status: 'error',
      error: msg.error,
      phase: msg.phase,
    });
    this.app.log.warn(
      { workspaceId: msg.workspaceId, error: msg.error, phase: msg.phase },
      'Workspace error',
    );
  }

  // ── E007: Container sandbox lifecycle handlers ───────────────────────────

  private handleContainerCreated(msg: { jobId: string; containerId: string }): void {
    this.db
      .prepare(
        "UPDATE jobs SET status = 'preparing' WHERE id = ? AND status IN ('pending', 'provisioning')",
      )
      .run(msg.jobId);
    this.app.log.info({ jobId: msg.jobId, containerId: msg.containerId }, 'Container created');
  }

  private handleContainerStarted(msg: { jobId: string; containerId: string }): void {
    this.db
      .prepare(
        "UPDATE jobs SET status = 'running', started_at = unixepoch() WHERE id = ? AND status NOT IN ('completed', 'failed', 'cancelled')",
      )
      .run(msg.jobId);

    this.broadcastToDashboard({
      type: 'job:updated',
      jobId: msg.jobId,
      status: 'running',
      containerId: msg.containerId,
    });
    this.app.log.info({ jobId: msg.jobId, containerId: msg.containerId }, 'Container started');
  }

  private handleContainerStdout(msg: { containerId: string; data: string }): void {
    // Forward output to dashboard so live streaming works for container jobs.
    // We use the containerId as the stream identifier so the dashboard can
    // subscribe to it independently of session IDs.
    this.broadcastToDashboard({
      type: 'container:output',
      containerId: msg.containerId,
      data: msg.data,
    });
  }

  private handleContainerExited(msg: {
    jobId: string;
    containerId: string;
    exitCode: number;
    commitHash: string | null;
    filesChanged: number;
    branch: string;
  }): void {
    const finalStatus = msg.exitCode === 0 ? 'completed' : 'failed';

    this.db
      .prepare(
        `UPDATE jobs
         SET status = ?, ended_at = unixepoch(),
             files_changed = ?, branch_created = ?
         WHERE id = ?`,
      )
      .run(finalStatus, msg.filesChanged, msg.branch, msg.jobId);

    this.broadcastToDashboard({
      type: 'job:updated',
      jobId: msg.jobId,
      status: finalStatus,
      containerId: msg.containerId,
      exitCode: msg.exitCode,
      commitHash: msg.commitHash,
      filesChanged: msg.filesChanged,
      branch: msg.branch,
    });

    this.app.log.info(
      {
        jobId: msg.jobId,
        containerId: msg.containerId,
        exitCode: msg.exitCode,
        status: finalStatus,
      },
      'Container exited',
    );
  }

  private handleContainerStats(msg: {
    containerId: string;
    cpuPercent: number;
    memoryMB: number;
    pids: number;
  }): void {
    // Forward stats to dashboard for live monitoring — no DB persistence needed
    this.broadcastToDashboard({
      type: 'container:stats',
      containerId: msg.containerId,
      cpuPercent: msg.cpuPercent,
      memoryMB: msg.memoryMB,
      pids: msg.pids,
    });
  }

  private handleContainerError(msg: {
    jobId: string;
    containerId?: string | undefined;
    error: string;
    phase: string;
  }): void {
    this.db
      .prepare(
        "UPDATE jobs SET status = 'failed', ended_at = unixepoch(), error_message = ? WHERE id = ?",
      )
      .run(`Container error in phase '${msg.phase}': ${msg.error}`, msg.jobId);

    this.broadcastToDashboard({
      type: 'job:updated',
      jobId: msg.jobId,
      status: 'failed',
      containerId: msg.containerId,
      error: msg.error,
      phase: msg.phase,
    });

    this.app.log.error(
      { jobId: msg.jobId, containerId: msg.containerId, error: msg.error, phase: msg.phase },
      'Container error',
    );
  }

  private broadcastToSubscribers(resource: string, id: string | undefined, msg: unknown): void {
    this.subscriberBroadcast?.(resource, id, msg);
  }

  private broadcastToDashboard(msg: unknown): void {
    this.dashboardBroadcast?.(msg);
  }

  dispose(): void {
    for (const timer of this.offlineTimers.values()) {
      clearTimeout(timer);
    }
    this.offlineTimers.clear();
    for (const machineId of [...this.historyPulls.keys()]) this.clearHistoryPull(machineId);
  }
}
