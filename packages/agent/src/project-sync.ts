/**
 * Keeps the hub's view of this machine's projects current: rescans every 5 min,
 * sends `agent:projects` when the snapshot changed, always on (re)connect and on
 * a (debounced) hub request, and at least hourly so lastUsedAt stays fresh.
 */
import os from 'node:os';
import type { AgentProjectsMessage, ProjectSnapshotEntry } from '@chq/shared';
import { discoverProjects, type DiscoverProjectsOptions } from './project-discovery.js';

export const SCAN_INTERVAL_MS = 5 * 60_000;
export const REFRESH_DEBOUNCE_MS = 30_000;
export const MAX_SEND_AGE_MS = 60 * 60_000;

export type DiscoverFn = (opts: DiscoverProjectsOptions) => Promise<ProjectSnapshotEntry[]>;

export interface ProjectSyncLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface ProjectSyncOptions {
  machineId: string;
  /** Folders to scan; empty means send an empty snapshot. */
  roots: string[];
  send: (msg: AgentProjectsMessage) => void;
  discover?: DiscoverFn;
  /** Milliseconds since epoch. */
  now?: () => number;
  homeDir?: string;
  log?: ProjectSyncLogger;
}

/**
 * Stable signature of what the hub displays. lastUsedAt, promptCount30d and
 * trusted churn constantly and are ignored; they ride along on the next send.
 * Two entries can share a key (two clones), so order by key then path.
 */
export function snapshotSignature(projects: ProjectSnapshotEntry[]): string {
  const rows = projects.map((p) => {
    const { lastUsedAt: _l, trusted: _t, ...rest } = p as ProjectSnapshotEntry & {
      promptCount30d?: unknown;
    };
    delete (rest as { promptCount30d?: unknown }).promptCount30d;
    return rest;
  });
  rows.sort((a, b) => (a.key + '\0' + a.path).localeCompare(b.key + '\0' + b.path));
  return JSON.stringify(rows);
}

export class ProjectSync {
  private readonly discover: DiscoverFn;
  private readonly now: () => number;
  private readonly homeDir: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSignature: string | null = null;
  private lastSentAt = 0;
  private lastRefreshAt = -Infinity;
  private running: Promise<void> | null = null;
  private pendingForce = false;
  private warnedNoRoot = false;
  private stopped = true;

  constructor(private readonly opts: ProjectSyncOptions) {
    this.discover = opts.discover ?? discoverProjects;
    this.now = opts.now ?? Date.now;
    this.homeDir = opts.homeDir ?? os.homedir();
  }

  /** Call on every (re)connect: starts the 5 min rescan and sends a snapshot unconditionally. */
  start(): Promise<void> {
    this.stop();
    this.stopped = false;
    this.timer = setInterval(() => void this.scan(false), SCAN_INTERVAL_MS);
    return this.scan(true);
  }

  /** Call on disconnect and shutdown. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.timer = null;
    this.refreshTimer = null;
    this.pendingForce = false;
  }

  /** Hub asked for a fresh snapshot; rescans and sends at most once per 30 s (trailing). */
  requestRefresh(): void {
    if (this.stopped || this.refreshTimer) return;
    const wait = this.lastRefreshAt + REFRESH_DEBOUNCE_MS - this.now();
    if (wait <= 0) {
      this.lastRefreshAt = this.now();
      void this.scan(true);
      return;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.lastRefreshAt = this.now();
      void this.scan(true);
    }, wait);
  }

  /** Rescan; send when forced, changed, or the last send is over an hour old. Never rejects. */
  async scan(force: boolean): Promise<void> {
    if (this.running) {
      this.pendingForce ||= force;
      await this.running;
      return;
    }
    this.running = this.doScan(force).finally(() => {
      this.running = null;
      if (this.pendingForce && !this.stopped) {
        this.pendingForce = false;
        void this.scan(true);
      }
    });
    await this.running;
  }

  private async doScan(force: boolean): Promise<void> {
    const { roots, machineId } = this.opts;
    let projects: ProjectSnapshotEntry[] = [];
    if (roots.length === 0) {
      if (!this.warnedNoRoot) {
        this.warnedNoRoot = true;
        this.opts.log?.info({}, 'No defaultCwd configured; sending an empty project snapshot');
      }
    } else {
      try {
        projects = await this.discover({ roots, machineId, homeDir: this.homeDir });
      } catch (err) {
        this.opts.log?.warn({ err: String(err) }, 'Project discovery failed');
        return;
      }
    }
    if (this.stopped) return;
    const signature = snapshotSignature(projects);
    const at = this.now();
    const stale = at - this.lastSentAt >= MAX_SEND_AGE_MS;
    if (!force && !stale && signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.lastSentAt = at;
    this.opts.send({
      type: 'agent:projects',
      machineId,
      at: Math.floor(at / 1000),
      projects,
    });
  }
}
