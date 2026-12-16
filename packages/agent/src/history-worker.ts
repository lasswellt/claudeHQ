import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { HistoryMessage, HistorySummary } from '@chq/shared';
import { ContentExtractor, HistoryAccumulator, type HistoryFileMeta } from './history-parse.js';

/** Lines above this size are only parsed when their prefix shows a small, needed entry type. */
export const OVERSIZE_LINE_BYTES = 1024 * 1024;
/** Hard cap on a buffered line even for a needed type. */
const HARD_LINE_BYTES = 8 * 1024 * 1024;
const PREFIX_BYTES = 4096;
const READ_CHUNK = 256 * 1024;
const TYPE_RE = /"type"\s*:\s*"([A-Za-z0-9_-]+)"/;
/** Entry types that stay small and feed the summary; everything else oversized is skipped unparsed. */
const NEEDED_WHEN_OVERSIZE = new Set([
  'custom-title',
  'agent-name',
  'ai-title',
  'last-prompt',
  'cost-state',
  'derived-from',
]);

export interface FileSummary {
  summary: HistorySummary;
  malformedLines: number;
  /** Oversized lines skipped without parsing. */
  skippedLines: number;
}

/**
 * Stream one transcript and fold it into a summary. A line split across read
 * boundaries is reassembled from raw bytes; oversized blob lines are skipped
 * (counted) once their prefix shows a type the summary does not need.
 * @param meta - filesystem facts for the file
 * @param yieldBetweenChunks - true to hand control back to the event loop after each chunk (in-thread use)
 * @returns the summary plus malformed/skipped line counts
 */
export async function summarizeFile(
  meta: HistoryFileMeta,
  yieldBetweenChunks: boolean,
): Promise<FileSummary> {
  const acc = new HistoryAccumulator(meta);
  let skipped = 0;
  let parts: Buffer[] = [];
  let lineLen = 0;
  let prefix: Buffer = Buffer.alloc(0);
  let discarding = false;

  const endLine = (): void => {
    if (discarding) skipped++;
    else if (lineLen > 0) acc.feedLine(Buffer.concat(parts).toString('utf8'));
    parts = [];
    lineLen = 0;
    prefix = Buffer.alloc(0);
    discarding = false;
  };
  const addPiece = (piece: Buffer): void => {
    if (piece.length === 0) return;
    if (lineLen === 0) prefix = Buffer.from(piece.subarray(0, PREFIX_BYTES));
    else if (prefix.length < PREFIX_BYTES) {
      prefix = Buffer.concat([prefix, piece.subarray(0, PREFIX_BYTES - prefix.length)]);
    }
    lineLen += piece.length;
    if (discarding) return;
    parts.push(piece);
    const limit = lineLen > HARD_LINE_BYTES ? 0 : OVERSIZE_LINE_BYTES;
    if (lineLen > limit) {
      const type = TYPE_RE.exec(prefix.toString('utf8'))?.[1];
      if (lineLen > HARD_LINE_BYTES || type === undefined || !NEEDED_WHEN_OVERSIZE.has(type)) {
        discarding = true;
        parts = [];
      }
    }
  };

  const fh = await open(meta.path, 'r');
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, null);
      if (bytesRead === 0) break;
      // Copy: buf is reused by the next read.
      const chunk = Buffer.from(buf.subarray(0, bytesRead));
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) {
          addPiece(chunk.subarray(start));
          break;
        }
        addPiece(chunk.subarray(start, nl));
        endLine();
        start = nl + 1;
      }
      if (yieldBetweenChunks) await yieldToLoop();
    }
    endLine();
  } finally {
    await fh.close();
  }
  return { summary: acc.finish(), malformedLines: acc.malformedLines, skippedLines: skipped };
}

export interface ContentChunk {
  messages: HistoryMessage[];
  /** Always just after a newline (or fromOffset when nothing complete was available). */
  toOffset: number;
  /** SHA-256 hex of the first 4 KiB of the file; lets the hub detect a rewritten transcript. */
  headHash: string;
  /** True when the read reached the end of the file. */
  eof: boolean;
}

export interface ContentChunkLimits {
  maxRows: number;
  maxBytes: number;
}

export const DEFAULT_CONTENT_LIMITS: ContentChunkLimits = { maxRows: 200, maxBytes: 480 * 1024 };

function rowBytes(m: HistoryMessage): number {
  return Buffer.byteLength(m.text, 'utf8') + Buffer.byteLength(m.detail ?? '', 'utf8') + 64;
}

/**
 * Read one chunk of message rows from `fromOffset`. Only whole lines are
 * consumed, so `toOffset` follows a newline; a partial trailing line is left
 * for the next pull. Stops before a line that would push the chunk past the
 * row or byte limit (a single line is always taken whole, rows capped).
 * @param path - transcript file
 * @param fromOffset - byte offset of a line start
 * @param limits - row and byte caps for the chunk
 * @returns rows, the next offset, head hash and eof flag
 */
export async function readContentChunk(
  path: string,
  fromOffset: number,
  limits: ContentChunkLimits = DEFAULT_CONTENT_LIMITS,
): Promise<ContentChunk> {
  const extractor = new ContentExtractor();
  const messages: HistoryMessage[] = [];
  let bytes = 0;
  let toOffset = fromOffset;
  let eof = false;
  let full = false;

  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(PREFIX_BYTES);
    const { bytesRead: headRead } = await fh.read(head, 0, PREFIX_BYTES, 0);
    const headHash = createHash('sha256').update(head.subarray(0, headRead)).digest('hex');

    let pos = fromOffset;
    let lineStart = fromOffset;
    let parts: Buffer[] = [];
    let lineLen = 0;
    let oversize = false;
    const buf = Buffer.alloc(READ_CHUNK);

    /** @returns false when the chunk is full and this line was not taken */
    const takeLine = (): boolean => {
      const rows = oversize
        ? [extractor.skippedRow(lineStart, lineLen)]
        : extractor
            .feedLine(Buffer.concat(parts).toString('utf8'), lineStart)
            .slice(0, limits.maxRows);
      const add = rows.reduce((n, r) => n + rowBytes(r), 0);
      if (
        messages.length > 0 &&
        (messages.length + rows.length > limits.maxRows || bytes + add > limits.maxBytes)
      ) {
        return false;
      }
      messages.push(...rows);
      bytes += add;
      return true;
    };

    while (!full) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, pos);
      if (bytesRead === 0) {
        eof = true;
        break;
      }
      const chunk = buf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 ? chunk.length : nl;
        const piece = chunk.subarray(start, end);
        lineLen += piece.length;
        if (lineLen > OVERSIZE_LINE_BYTES) {
          oversize = true;
          parts = [];
        } else if (piece.length > 0) parts.push(Buffer.from(piece));
        if (nl === -1) break;
        if (!takeLine()) {
          full = true;
          break;
        }
        // +1 for the newline
        toOffset = lineStart + lineLen + 1;
        lineStart = toOffset;
        parts = [];
        lineLen = 0;
        oversize = false;
        start = nl + 1;
      }
      pos += bytesRead;
    }
    return { messages, toOffset, headHash, eof };
  } finally {
    await fh.close();
  }
}

// Worker entry: only active when the scanner starts this file as a worker_threads Worker.
interface WorkerInput {
  chqHistoryMeta: HistoryFileMeta;
}
function isWorkerInput(v: unknown): v is WorkerInput {
  return typeof v === 'object' && v !== null && 'chqHistoryMeta' in v;
}
if (!isMainThread && parentPort && isWorkerInput(workerData)) {
  const port = parentPort;
  summarizeFile(workerData.chqHistoryMeta, false).then(
    (r) => port.postMessage({ ok: true, result: r }),
    (e: unknown) =>
      port.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
}
