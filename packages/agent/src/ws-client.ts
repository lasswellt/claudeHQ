import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  AGENT_CAPABILITIES,
  PROTOCOL_VERSION,
  type AgentToHubMessage,
  type HubToAgentMessage,
  hubToAgentSchema,
} from '@chq/shared';

export type WsConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface WsClientOptions {
  url: string;
  machineId: string;
  version: string;
  maxSessions: number;
  os: string;
  /** Git sha the agent was built from; omitted from the register message when absent. */
  buildId?: string;
  /** CPU architecture (process.arch); omitted when absent. */
  arch?: string;
  heartbeatIntervalMs?: number;
  agentToken?: string;
  sshHost?: string;
  /** Folders scanned for projects; sent in agent:register when non-empty. */
  projectRoots?: string[];
  onMessage: (msg: HubToAgentMessage) => void;
  /** Receives the explanation for a refused or revoked connection; defaults to stderr. */
  log?: (line: string) => void;
}

/** Hub close codes: 4401 not authenticated, 4403 refused (e.g. machine id bound to another credential, or revoked). */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_FORBIDDEN = 4403;
const MAX_RECONNECT_DELAY_MS = 30000;

/** One-line, user-facing explanation for an auth close code; undefined for other codes. */
export function explainAuthClose(code: number, reason: string): string | undefined {
  const detail = reason ? ` (${reason})` : '';
  if (code === CLOSE_UNAUTHORIZED) {
    return `hub rejected the connection: missing or invalid credentials${detail}. Enrol this machine or fix CHQ_AGENT_TOKEN; retrying at the maximum backoff.`;
  }
  if (code === CLOSE_FORBIDDEN) {
    return `hub refused the connection: this machine's credentials were revoked or its id belongs to another machine${detail}. Re-enrol this machine; retrying at the maximum backoff.`;
  }
  return undefined;
}

/** Same shape the hub accepts for `sshHost` in agent:register (see agentRegisterSchema). */
const SSH_HOST_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

/** Reads a UTF-8 file; injectable so tests need no files on disk. */
export type ReadTextFile = (url: URL) => string;

const readUtf8: ReadTextFile = (url) => readFileSync(url, 'utf8');

function readJsonString(read: ReadTextFile, file: string, key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(read(new URL(file, import.meta.url)));
    if (typeof parsed === 'object' && parsed !== null) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  } catch {
    // missing or unreadable file: caller falls back
  }
  return undefined;
}

/** The agent package version from package.json (one level above both src/ and dist/). */
export function readPackageVersion(read: ReadTextFile = readUtf8): string {
  return readJsonString(read, '../package.json', 'version') ?? 'unknown';
}

/** Build id: CHQ_BUILD_ID env, else dist/build-info.json `buildId`, else 'unknown'. */
export function readBuildId(
  env: Record<string, string | undefined> = process.env,
  read: ReadTextFile = readUtf8,
): string {
  const fromEnv = env.CHQ_BUILD_ID?.trim();
  if (fromEnv) return fromEnv;
  return readJsonString(read, '../dist/build-info.json', 'buildId') ?? 'unknown';
}

export function buildRegisterMessage(
  opts: Pick<
    WsClientOptions,
    'machineId' | 'version' | 'maxSessions' | 'os' | 'sshHost' | 'projectRoots' | 'buildId' | 'arch'
  >,
): Extract<AgentToHubMessage, { type: 'agent:register' }> {
  return {
    type: 'agent:register',
    machineId: opts.machineId,
    version: opts.version,
    maxSessions: opts.maxSessions,
    os: opts.os,
    capabilities: [...AGENT_CAPABILITIES],
    protocolVersion: PROTOCOL_VERSION,
    ...(opts.buildId ? { buildId: opts.buildId.slice(0, 64) } : {}),
    ...(opts.arch ? { arch: opts.arch.slice(0, 32) } : {}),
    ...(opts.projectRoots && opts.projectRoots.length > 0 ? { projectRoots: opts.projectRoots } : {}),
    // An ssh host the protocol would reject (odd hostname characters) is left out, so registration still succeeds.
    ...(opts.sshHost && SSH_HOST_PATTERN.test(opts.sshHost) ? { sshHost: opts.sshHost } : {}),
  };
}

export class WsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private _state: WsConnectionState = 'disconnected';
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly options: WsClientOptions;
  private destroyed = false;

  constructor(options: WsClientOptions) {
    super();
    this.options = options;
  }

  get state(): WsConnectionState {
    return this._state;
  }

  connect(): void {
    if (this.destroyed) return;
    this.setState('connecting');

    const connectUrl = resolveAgentWsUrl(this.options.url);
    const wsOptions: WebSocket.ClientOptions = {};
    if (this.options.agentToken) {
      wsOptions.headers = { 'x-agent-token': this.options.agentToken };
    }
    this.ws = new WebSocket(connectUrl, wsOptions);

    this.ws.on('open', () => {
      this.reconnectAttempts = 0;
      this.setState('connected');

      // Send registration
      this.send(buildRegisterMessage(this.options));

      // Start heartbeat
      this.startHeartbeat();
    });

    this.ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const data = JSON.parse(raw.toString()) as unknown;
        const msg = hubToAgentSchema.parse(data);
        this.options.onMessage(msg);
      } catch (err) {
        this.emit('parseError', err);
      }
    });

    this.ws.on('close', (code: number, reason: Buffer) => {
      this.stopHeartbeat();
      this.setState('disconnected');
      const explanation = explainAuthClose(code, reason?.toString() ?? '');
      if (explanation) {
        (this.options.log ?? ((line: string) => process.stderr.write(`${line}\n`)))(explanation);
        this.emit('authRefused', { code, message: explanation });
        this.scheduleReconnect(true);
        return;
      }
      this.scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      this.emit('wsError', err);
      // 'close' will fire after 'error', triggering reconnect
    });
  }

  /**
   * Bytes queued on the socket and not yet written out; content sync ('history-content')
   * waits for this to drain before it sends the next chunk.
   */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  send(msg: AgentToHubMessage): void {
    if (this._state !== 'connected' || !this.ws) {
      this.emit('sendFailed', msg);
      return;
    }
    this.ws.send(JSON.stringify(msg));
  }

  sendHeartbeat(cpuPercent: number, memPercent: number, activeSessions: number): void {
    this.send({
      type: 'agent:heartbeat',
      machineId: this.options.machineId,
      activeSessions,
      cpuPercent,
      memPercent,
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.removeAllListeners();
  }

  private setState(state: WsConnectionState): void {
    this._state = state;
    this.emit('stateChange', state);
  }

  private scheduleReconnect(atMaxDelay = false): void {
    if (this.destroyed) return;

    const baseDelay = 1000;
    const delay = atMaxDelay
      ? MAX_RECONNECT_DELAY_MS
      : Math.min(baseDelay * Math.pow(2, this.reconnectAttempts), MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempts++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    const interval = this.options.heartbeatIntervalMs ?? 30000;
    this.heartbeatTimer = setInterval(() => {
      this.emit('heartbeatTick');
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

/**
 * The hub serves agents on `/ws/agent`. Config usually holds the bare hub
 * origin (`ws://host:7700`), which hooks-config also derives HTTP hook URLs
 * from, so append the agent path when none is given.
 */
export function resolveAgentWsUrl(hubUrl: string): string {
  const url = new URL(hubUrl);
  if (url.pathname === '' || url.pathname === '/') url.pathname = '/ws/agent';
  return url.toString();
}
