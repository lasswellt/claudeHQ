import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { HistorySummary } from '@chq/shared';
import type { HistoryFileMeta } from './history-parse.js';
import { summarizeFile, type FileSummary } from './history-worker.js';

const UUID_JSONL_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const HEAD_BYTES = 4096;

interface CacheEntry {
  size: number;
  mtimeMs: number;
  head: string;
  summary: HistorySummary;
}

/**
 * Where parsing runs. Chosen: a worker_threads Worker when the sibling compiled
 * `history-worker.js` exists next to this module (built dist). Under vitest or
 * tsx, import.meta.url is the .ts source, no .js sibling exists, so parsing
 * runs in-thread with a setImmediate yield after every 256 KiB chunk. The
 * same applies if a worker fails to start. Note: tsup must list
 * src/history-worker.ts as an entry for the worker path to exist in dist.
 */
function workerFile(): string | undefined {
  const here = fileURLToPath(import.meta.url);
  const candidate = path.join(path.dirname(here), 'history-worker.js');
  return existsSync(candidate) && here !== candidate ? candidate : undefined;
}

function runInWorker(file: string, meta: HistoryFileMeta): Promise<FileSummary> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(file, { workerData: { chqHistoryMeta: meta } });
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    worker.once('message', (m: unknown) => {
      const msg = m as { ok: boolean; result?: FileSummary; error?: string };
      if (msg.ok && msg.result) done(() => resolve(msg.result as FileSummary));
      else done(() => reject(new Error(msg.error ?? 'worker failed')));
    });
    worker.once('error', (e) => done(() => reject(e)));
    worker.once('exit', (code) => done(() => reject(new Error(`worker exited ${code}`))));
  });
}

export interface HistoryScannerOptions {
  /** Defaults to $CLAUDE_CONFIG_DIR or ~/.claude. */
  configDir?: string;
}

/** Indexes past Claude Code transcripts and reports only files that changed since the last scan. */
export class HistoryScanner {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly configDir: string;

  constructor(opts: HistoryScannerOptions = {}) {
    this.configDir = opts.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  }

  /**
   * Walk the transcripts and parse the new or changed ones, one file at a time.
   * @returns summaries of files that are new or changed since the previous scan
   */
  async scan(): Promise<HistorySummary[]> {
    const files = await this.listFiles();
    const seen = new Set<string>();
    const changed: HistorySummary[] = [];
    for (const f of files) {
      seen.add(f.path);
      let st;
      try {
        st = await stat(f.path);
      } catch {
        continue; // vanished between readdir and stat
      }
      const head = await this.headFingerprint(f.path);
      if (head === undefined) continue;
      const prev = this.cache.get(f.path);
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.head === head) continue;
      const meta: HistoryFileMeta = {
        sessionId: f.sessionId,
        path: f.path,
        sizeBytes: st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
      };
      let result: FileSummary;
      try {
        result = await this.parse(meta);
      } catch {
        continue; // unreadable now; retried next scan since the cache is untouched
      }
      this.cache.set(f.path, { size: st.size, mtimeMs: st.mtimeMs, head, summary: result.summary });
      changed.push(result.summary);
    }
    for (const p of this.cache.keys()) if (!seen.has(p)) this.cache.delete(p);
    return changed;
  }

  /** @returns every summary currently known, changed or not */
  fullInventory(): HistorySummary[] {
    return [...this.cache.values()].map((e) => e.summary);
  }

  private async parse(meta: HistoryFileMeta): Promise<FileSummary> {
    const wf = workerFile();
    if (wf) {
      try {
        return await runInWorker(wf, meta);
      } catch {
        // worker could not start or died: fall through to in-thread parsing
      }
    }
    return summarizeFile(meta, true);
  }

  private async headFingerprint(file: string): Promise<string | undefined> {
    let fh;
    try {
      fh = await open(file, 'r');
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      return createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex');
    } catch {
      return undefined;
    } finally {
      await fh?.close();
    }
  }

  /** Only `<projects>/<dir>/<uuid>.jsonl`: subagent transcripts live deeper, .moved/.orphaned fail the name test. */
  private async listFiles(): Promise<{ sessionId: string; path: string }[]> {
    const root = path.join(this.configDir, 'projects');
    const out: { sessionId: string; path: string }[] = [];
    let dirs;
    try {
      dirs = await readdir(root, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let entries;
      try {
        entries = await readdir(path.join(root, d.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isFile()) continue;
        const m = UUID_JSONL_RE.exec(e.name);
        if (m?.[1]) out.push({ sessionId: m[1].toLowerCase(), path: path.join(root, d.name, e.name) });
      }
    }
    return out;
  }
}
