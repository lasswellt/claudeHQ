import { readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type Database from 'better-sqlite3';
import { forgetContent } from './history-content-dal.js';

export interface RetentionConfig {
  maxAgeDays: number;
  maxSizeGb: number;
}

export function cleanupRecordings(
  recordingsPath: string,
  config: RetentionConfig,
  logger: FastifyBaseLogger,
): { deleted: number; freedBytes: number } {
  let deleted = 0;
  let freedBytes = 0;

  const now = Date.now();
  const maxAgeMs = config.maxAgeDays * 24 * 60 * 60 * 1000;
  const maxSizeBytes = config.maxSizeGb * 1024 * 1024 * 1024;

  let files: Array<{ name: string; path: string; size: number; mtime: number }>;

  try {
    files = readdirSync(recordingsPath)
      .filter((f) => f.endsWith('.jsonl'))
      .map((name) => {
        const fullPath = path.join(recordingsPath, name);
        const stat = statSync(fullPath);
        return { name, path: fullPath, size: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => a.mtime - b.mtime); // oldest first
  } catch {
    return { deleted: 0, freedBytes: 0 };
  }

  // Delete files older than max age
  for (const file of files) {
    if (now - file.mtime > maxAgeMs) {
      try {
        unlinkSync(file.path);
        deleted++;
        freedBytes += file.size;
        logger.info({ file: file.name, ageDays: Math.floor((now - file.mtime) / 86400000) }, 'Deleted old recording');
      } catch (err) {
        logger.warn({ file: file.name, err }, 'Failed to delete recording');
      }
    }
  }

  // If still over size limit, delete oldest files
  let totalSize = files.reduce((sum, f) => sum + f.size, 0) - freedBytes;

  for (const file of files) {
    if (totalSize <= maxSizeBytes) break;
    // Skip already deleted
    if (now - file.mtime > maxAgeMs) continue;

    try {
      unlinkSync(file.path);
      deleted++;
      freedBytes += file.size;
      totalSize -= file.size;
      logger.info({ file: file.name, sizeBytes: file.size }, 'Deleted recording (size limit)');
    } catch {
      // Continue with next file
    }
  }

  return { deleted, freedBytes };
}

export function startRetentionCron(
  recordingsPath: string,
  config: RetentionConfig,
  logger: FastifyBaseLogger,
  intervalMs: number = 6 * 60 * 60 * 1000, // 6 hours
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    const result = cleanupRecordings(recordingsPath, config, logger);
    if (result.deleted > 0) {
      logger.info(result, 'Retention cleanup completed');
    }
  }, intervalMs);
}

/** Deletes revoked/expired dashboard sign-ins and used/expired enrolment codes older than `maxAgeDays`. */
export function cleanupAuthRecords(
  db: Database.Database,
  maxAgeDays: number = 30,
  now: number = Math.floor(Date.now() / 1000),
): { sessions: number; codes: number } {
  const cutoff = now - maxAgeDays * 24 * 60 * 60;
  const tx = db.transaction(() => ({
    sessions: db
      .prepare(
        'DELETE FROM dashboard_sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?',
      )
      .run(cutoff, cutoff).changes,
    codes: db
      .prepare('DELETE FROM enrollment_codes WHERE (used_at IS NOT NULL AND used_at < ?) OR expires_at < ?')
      .run(cutoff, cutoff).changes,
  }));
  return tx();
}

export interface ContentCaps {
  maxTotalBytes: number;
  maxPerSessionBytes: number;
}

/**
 * Keeps stored conversation content under its caps. Sessions over the per-session cap are pruned
 * first, then the oldest sessions go until the total fits. Pruned sessions get content_state 'pruned'.
 * Returns the ids pruned.
 */
export function pruneContent(db: Database.Database, caps: ContentCaps): string[] {
  const pruned: string[] = [];
  for (const r of db
    .prepare('SELECT id FROM sessions WHERE content_bytes > ?')
    .all(caps.maxPerSessionBytes) as Array<{ id: string }>) {
    forgetContent(db, r.id);
    pruned.push(r.id);
  }
  let total = (
    db.prepare('SELECT COALESCE(SUM(content_bytes), 0) AS n FROM sessions').get() as { n: number }
  ).n;
  if (total > caps.maxTotalBytes) {
    const oldest = db
      .prepare(
        `SELECT id, content_bytes FROM sessions WHERE content_bytes > 0
         ORDER BY COALESCE(last_message_at, ended_at, started_at, created_at) ASC, id ASC`,
      )
      .all() as Array<{ id: string; content_bytes: number }>;
    for (const r of oldest) {
      if (total <= caps.maxTotalBytes) break;
      forgetContent(db, r.id);
      pruned.push(r.id);
      total -= r.content_bytes;
    }
  }
  return pruned;
}
