import { scrubText, capText } from '@chq/shared';
import type { HistorySummary } from '@chq/shared';

/** Fields the caller knows from the filesystem, not from the transcript. */
export interface HistoryFileMeta {
  sessionId: string;
  path: string;
  sizeBytes: number;
  /** Epoch seconds. */
  mtime: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROMPT_CAP = 500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}
function clean(text: string): string {
  return capText(scrubText(text.trim()), PROMPT_CAP);
}

interface Usage {
  input: number;
  output: number;
}

/**
 * Folds one Claude Code transcript, line by line, into a scrubbed HistorySummary.
 * Pure: no I/O, so a caller can stream a file in chunks and yield between them.
 */
export class HistoryAccumulator {
  /** Lines that were not valid JSON objects. Never thrown. */
  malformedLines = 0;

  private launchCwd: string | undefined;
  private lastCwd: string | undefined;
  private customTitle: string | undefined;
  private agentName: string | undefined;
  private aiTitle: string | undefined;
  private firstPrompt: string | undefined;
  private lastTypedPrompt: string | undefined;
  private lastPromptEntry: string | undefined;
  private model: string | undefined;
  private entrypoint: string | undefined;
  private ccVersion: string | undefined;
  private gitBranch: string | undefined;
  private firstAt: number | undefined;
  private lastAt: number | undefined;
  private messageCount = 0;
  private turnCount = 0;
  private compactionCount = 0;
  private parentSessionId: string | undefined;
  private lineageVia: string | undefined;
  private costUsd: number | undefined;
  private costTokens: Usage | undefined;
  /** Assistant usage keyed by message id: streamed chunks repeat the id, the last one wins. */
  private usageById = new Map<string, Usage>();
  private anonUsage: Usage = { input: 0, output: 0 };

  constructor(private readonly meta: HistoryFileMeta) {}

  /**
   * Feed one transcript line.
   * @param line - raw JSONL line
   */
  feedLine(line: string): void {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.malformedLines++;
      return;
    }
    if (!isRecord(parsed)) {
      this.malformedLines++;
      return;
    }
    const e = parsed;
    const type = e.type;
    if (typeof type !== 'string') return;

    switch (type) {
      case 'user':
      case 'assistant':
      case 'system':
      case 'attachment':
        this.envelope(e, type);
        break;
      case 'custom-title':
        this.customTitle = str(e.customTitle) ?? this.customTitle;
        break;
      case 'agent-name':
        this.agentName = str(e.agentName) ?? this.agentName;
        break;
      case 'ai-title':
        this.aiTitle = str(e.aiTitle) ?? this.aiTitle;
        break;
      case 'last-prompt':
        this.lastPromptEntry = str(e.lastPrompt) ?? this.lastPromptEntry;
        break;
      case 'cost-state':
        this.costState(e);
        break;
      case 'derived-from':
        this.derivedFrom(e);
        break;
      default:
        break;
    }
  }

  private envelope(e: Record<string, unknown>, type: string): void {
    if (e.isSidechain === true) return;
    const cwd = str(e.cwd);
    if (cwd !== undefined) {
      this.launchCwd ??= cwd;
      this.lastCwd = cwd;
    }
    this.entrypoint ??= str(e.entrypoint);
    this.ccVersion = str(e.version) ?? this.ccVersion;
    this.gitBranch = str(e.gitBranch) ?? this.gitBranch;
    const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      const secs = Math.floor(ts / 1000);
      this.firstAt = this.firstAt === undefined ? secs : Math.min(this.firstAt, secs);
      this.lastAt = this.lastAt === undefined ? secs : Math.max(this.lastAt, secs);
    }
    const message = isRecord(e.message) ? e.message : undefined;

    if (type === 'user') {
      this.messageCount++;
      if (e.isMeta === true || e.isCompactSummary === true) return;
      const content = message?.content;
      if (typeof content === 'string' && content.trim() !== '') {
        this.turnCount++;
        const p = clean(content);
        this.firstPrompt ??= p;
        this.lastTypedPrompt = p;
      }
    } else if (type === 'assistant') {
      this.messageCount++;
      this.model = str(message?.model) ?? this.model;
      const usage = isRecord(message?.usage) ? message.usage : undefined;
      if (usage) {
        const u = { input: num(usage.input_tokens), output: num(usage.output_tokens) };
        const id = str(message?.id);
        if (id) this.usageById.set(id, u);
        else {
          this.anonUsage.input += u.input;
          this.anonUsage.output += u.output;
        }
      }
    } else if (type === 'system' && e.subtype === 'compact_boundary') {
      this.compactionCount++;
    }
  }

  private costState(e: Record<string, unknown>): void {
    if (typeof e.totalCostUSD === 'number' && Number.isFinite(e.totalCostUSD) && e.totalCostUSD >= 0) {
      this.costUsd = e.totalCostUSD;
    }
    if (isRecord(e.modelUsage)) {
      const t: Usage = { input: 0, output: 0 };
      for (const m of Object.values(e.modelUsage)) {
        if (!isRecord(m)) continue;
        t.input += num(m.inputTokens);
        t.output += num(m.outputTokens);
      }
      this.costTokens = t;
    }
  }

  private derivedFrom(e: Record<string, unknown>): void {
    if (this.parentSessionId !== undefined || !Array.isArray(e.sessions)) return;
    for (const s of e.sessions) {
      if (!isRecord(s)) continue;
      const id = str(s.id);
      if (id && UUID_RE.test(id)) {
        this.parentSessionId = id;
        this.lineageVia = str(s.via);
        return;
      }
    }
  }

  /**
   * Produce the summary of everything fed so far.
   * @returns scrubbed, capped HistorySummary
   */
  finish(): HistorySummary {
    const tokens = this.costTokens ?? this.summedUsage();
    const title = this.customTitle ?? this.agentName ?? this.aiTitle ?? this.firstPrompt;
    const out: HistorySummary = {
      sessionId: this.meta.sessionId,
      path: this.meta.path,
      sizeBytes: this.meta.sizeBytes,
      mtime: this.meta.mtime,
      launchCwd: (this.launchCwd ?? '').slice(0, 1024),
      lastCwd: (this.lastCwd ?? '').slice(0, 1024),
      messageCount: this.messageCount,
      turnCount: this.turnCount,
      compactionCount: this.compactionCount,
    };
    if (title !== undefined) out.title = clean(title);
    if (this.firstPrompt !== undefined) out.firstPrompt = this.firstPrompt;
    const last = this.lastPromptEntry !== undefined ? clean(this.lastPromptEntry) : this.lastTypedPrompt;
    if (last !== undefined) out.lastPrompt = last;
    if (this.model !== undefined) out.model = this.model.slice(0, 128);
    if (this.entrypoint !== undefined) out.entrypoint = this.entrypoint.slice(0, 64);
    if (this.ccVersion !== undefined) out.ccVersion = this.ccVersion.slice(0, 64);
    if (this.gitBranch !== undefined) out.gitBranch = this.gitBranch.slice(0, 256);
    if (this.firstAt !== undefined) out.firstMessageAt = this.firstAt;
    if (this.lastAt !== undefined) out.lastMessageAt = this.lastAt;
    if (this.parentSessionId !== undefined) {
      out.parentSessionId = this.parentSessionId;
      if (this.lineageVia !== undefined) out.lineageVia = this.lineageVia.slice(0, 64);
    }
    if (this.costUsd !== undefined) out.costUsd = this.costUsd;
    if (tokens.input > 0 || tokens.output > 0) {
      out.inputTokens = Math.round(tokens.input);
      out.outputTokens = Math.round(tokens.output);
    }
    return out;
  }

  private summedUsage(): Usage {
    const t: Usage = { ...this.anonUsage };
    for (const u of this.usageById.values()) {
      t.input += u.input;
      t.output += u.output;
    }
    return t;
  }
}
