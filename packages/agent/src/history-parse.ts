import { scrubText, capText } from '@chq/shared';
import type { HistoryMessage, HistorySummary } from '@chq/shared';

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
  cacheRead: number;
  cacheCreation: number;
  thinking: number;
}

type HistoryModelCost = NonNullable<HistorySummary['modelCosts']>[number];

const MODEL_COSTS_MAX = 8;

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, thinking: 0 };
}
function addUsage(into: Usage, u: Usage): void {
  into.input += u.input;
  into.output += u.output;
  into.cacheRead += u.cacheRead;
  into.cacheCreation += u.cacheCreation;
  into.thinking += u.thinking;
}

interface ModelUsage extends Usage {
  model: string;
  costUsd: number;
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
  /** Per-model breakdown of the last cost-state line that carried modelUsage (cumulative: last wins). */
  private costModels: ModelUsage[] | undefined;
  /** Assistant usage keyed by message id: streamed chunks repeat the id, the last one wins. */
  private usageById = new Map<string, ModelUsage>();
  private anonUsage: ModelUsage[] = [];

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
        const u: ModelUsage = {
          model: str(message?.model) ?? 'unknown',
          costUsd: 0,
          input: num(usage.input_tokens),
          output: num(usage.output_tokens),
          cacheRead: num(usage.cache_read_input_tokens),
          cacheCreation: num(usage.cache_creation_input_tokens),
          thinking: 0,
        };
        const id = str(message?.id);
        if (id) this.usageById.set(id, u);
        else this.anonUsage.push(u);
      }
    } else if (type === 'system' && e.subtype === 'compact_boundary') {
      this.compactionCount++;
    }
  }

  private costState(e: Record<string, unknown>): void {
    if (
      typeof e.totalCostUSD === 'number' &&
      Number.isFinite(e.totalCostUSD) &&
      e.totalCostUSD >= 0
    ) {
      this.costUsd = e.totalCostUSD;
    }
    if (isRecord(e.modelUsage)) {
      const models: ModelUsage[] = [];
      for (const [model, m] of Object.entries(e.modelUsage)) {
        if (!isRecord(m)) continue;
        models.push({
          model,
          costUsd: num(m.costUSD),
          input: num(m.inputTokens),
          output: num(m.outputTokens),
          cacheRead: num(m.cacheReadInputTokens),
          cacheCreation: num(m.cacheCreationInputTokens),
          thinking: num(m.thinkingTokens),
        });
      }
      this.costModels = models;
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
    const models = this.costModels ?? this.summedUsage();
    const tokens = emptyUsage();
    for (const m of models) addUsage(tokens, m);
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
    const last =
      this.lastPromptEntry !== undefined ? clean(this.lastPromptEntry) : this.lastTypedPrompt;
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
    const hasTokens =
      tokens.input > 0 || tokens.output > 0 || tokens.cacheRead > 0 || tokens.cacheCreation > 0;
    if (hasTokens) {
      out.inputTokens = Math.round(tokens.input);
      out.outputTokens = Math.round(tokens.output);
      out.cacheReadTokens = Math.round(tokens.cacheRead);
      out.cacheCreationTokens = Math.round(tokens.cacheCreation);
      if (tokens.thinking > 0) out.thinkingTokens = Math.round(tokens.thinking);
    }
    if (this.costUsd !== undefined || this.costModels !== undefined) out.costSource = 'cost-state';
    else if (hasTokens) out.costSource = 'usage';
    if (hasTokens) {
      // Usage fallback carries no USD (costUsd 0): pricing is the hub's job.
      const costs: HistoryModelCost[] = models
        .map((m) => ({
          model: m.model.slice(0, 128),
          costUsd: m.costUsd,
          inputTokens: Math.round(m.input),
          outputTokens: Math.round(m.output),
          cacheReadTokens: Math.round(m.cacheRead),
          cacheCreationTokens: Math.round(m.cacheCreation),
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.outputTokens - a.outputTokens)
        .slice(0, MODEL_COSTS_MAX);
      if (costs.length > 0) out.modelCosts = costs;
    }
    return out;
  }

  /** Message usage summed per model; the fallback when no cost-state carried modelUsage. */
  private summedUsage(): ModelUsage[] {
    const byModel = new Map<string, ModelUsage>();
    for (const u of [...this.anonUsage, ...this.usageById.values()]) {
      const t = byModel.get(u.model) ?? { ...emptyUsage(), model: u.model, costUsd: 0 };
      addUsage(t, u);
      byModel.set(u.model, t);
    }
    return [...byModel.values()];
  }
}

const TEXT_CAP = 16 * 1024;
const TOOL_SUMMARY_CAP = 300;
const TOOL_INPUT_CAP = 2 * 1024;
const WIDE_INPUT_CAP = 8 * 1024;
const TOOL_RESULT_CAP = 2 * 1024;
const WIDE_INPUT_TOOLS = new Set(['Edit', 'Write']);
const SUMMARY_FIELDS = ['command', 'file_path', 'pattern', 'description', 'url', 'prompt'] as const;

interface Capped {
  value: string;
  truncated: boolean;
  origBytes: number;
}

/** Cap by UTF-8 bytes without splitting a code point. */
function capBytes(text: string, max: number): Capped {
  const origBytes = Buffer.byteLength(text, 'utf8');
  if (origBytes <= max) return { value: text, truncated: false, origBytes };
  const value = Buffer.from(text, 'utf8').subarray(0, max).toString('utf8').replace(/�+$/, '');
  return { value, truncated: true, origBytes };
}

/** Scrub every string leaf of a JSON value. */
function scrubLeaves(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return scrubText(v);
  if (depth > 12) return null;
  if (Array.isArray(v)) return v.map((x) => scrubLeaves(x, depth + 1));
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = scrubLeaves(x, depth + 1);
    return out;
  }
  return v;
}

function toolSummary(input: unknown): string {
  if (!isRecord(input)) return '';
  for (const f of SUMMARY_FIELDS) {
    const v = input[f];
    if (typeof v === 'string' && v.length > 0)
      return scrubText(v).replace(/\s+/g, ' ').slice(0, TOOL_SUMMARY_CAP);
  }
  return '';
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (isRecord(b) && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n');
}

/**
 * Turns transcript lines into scrubbed, capped message rows. Pure: the caller
 * supplies the byte offset of each line. Skips thinking, images, isMeta,
 * sidechain entries and non-message entry types.
 */
export class ContentExtractor {
  /**
   * Rows for one transcript line.
   * @param line - raw JSONL line
   * @param lineOffset - byte offset of the line start in the file
   * @returns zero or more rows; malformed lines yield none
   */
  feedLine(line: string, lineOffset: number): HistoryMessage[] {
    if (line.trim() === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    const e = parsed;
    if (e.type !== 'user' && e.type !== 'assistant') return [];
    if (e.isMeta === true || e.isSidechain === true) return [];
    const message = isRecord(e.message) ? e.message : undefined;
    if (!message) return [];
    const role = e.type;
    const uuid = str(e.uuid)?.slice(0, 128);
    const parsedTs = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    const ts = Number.isFinite(parsedTs) ? Math.floor(parsedTs / 1000) : undefined;
    const rows: HistoryMessage[] = [];
    const push = (
      row: Omit<HistoryMessage, 'uuid' | 'lineOffset' | 'block' | 'ts' | 'role'>,
    ): void => {
      const m: HistoryMessage = { lineOffset, block: rows.length, role, ...row };
      if (uuid !== undefined) m.uuid = uuid;
      if (ts !== undefined) m.ts = ts;
      rows.push(m);
    };
    const textRow = (raw: string, kind: string): void => {
      if (raw.trim() === '') return;
      const c = capBytes(scrubText(raw.trim()), TEXT_CAP);
      const row: Omit<HistoryMessage, 'uuid' | 'lineOffset' | 'block' | 'ts' | 'role'> = {
        kind,
        text: c.value,
      };
      if (c.truncated) {
        row.truncated = true;
        row.origBytes = c.origBytes;
      }
      push(row);
    };

    const content = message.content;
    const textKind =
      role === 'user' ? (e.isCompactSummary === true ? 'compact' : 'prompt') : 'text';
    if (typeof content === 'string') {
      textRow(content, textKind);
      return rows;
    }
    if (!Array.isArray(content)) return rows;
    for (const b of content) {
      if (!isRecord(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string') textRow(b.text, textKind);
      else if (b.type === 'tool_use' && role === 'assistant') {
        const toolName = (str(b.name) ?? 'unknown').slice(0, 128);
        const cap = WIDE_INPUT_TOOLS.has(toolName) ? WIDE_INPUT_CAP : TOOL_INPUT_CAP;
        const c = capBytes(JSON.stringify(scrubLeaves(b.input ?? {})), cap);
        const row: Omit<HistoryMessage, 'uuid' | 'lineOffset' | 'block' | 'ts' | 'role'> = {
          kind: 'tool_use',
          toolName,
          text: toolSummary(b.input),
          detail: c.value,
        };
        if (c.truncated) {
          row.truncated = true;
          row.origBytes = c.origBytes;
        }
        push(row);
      } else if (b.type === 'tool_result' && role === 'user') {
        const c = capBytes(scrubText(resultText(b.content)), TOOL_RESULT_CAP);
        const row: Omit<HistoryMessage, 'uuid' | 'lineOffset' | 'block' | 'ts' | 'role'> = {
          kind: 'tool_result',
          text: b.is_error === true ? 'error' : '',
          detail: c.value,
        };
        if (c.truncated) {
          row.truncated = true;
          row.origBytes = c.origBytes;
        }
        push(row);
      }
    }
    return rows;
  }

  /**
   * Placeholder row for a line too large to parse.
   * @param lineOffset - byte offset of the line start
   * @param bytes - size of the skipped line
   * @returns a `skipped` row carrying only its size
   */
  skippedRow(lineOffset: number, bytes: number): HistoryMessage {
    return { lineOffset, block: 0, role: 'system', kind: 'skipped', text: '', origBytes: bytes };
  }
}
