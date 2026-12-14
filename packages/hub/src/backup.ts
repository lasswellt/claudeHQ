import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BACKUP_PREFIX = 'chq-backup-';
const PRE_MIGRATE_PREFIX = 'chq-pre-migrate-';
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const KEEP_BACKUPS = 7;

export interface BackupLogger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Backup directory: CHQ_HUB_BACKUP_DIR, else `backups/` next to the db file. Null for in-memory dbs. */
export function resolveBackupDir(db: Database.Database): string | null {
  const fromEnv = process.env.CHQ_HUB_BACKUP_DIR?.trim();
  if (fromEnv) return fromEnv;
  if (db.memory || !db.name) return null;
  return path.join(path.dirname(db.name), 'backups');
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function hasUnappliedMigration(db: Database.Database, migrationsDir: string): boolean {
  let files: string[];
  try {
    files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
  } catch {
    return false;
  }
  const applied = new Set(
    db
      .prepare('SELECT name FROM _migrations')
      .all()
      .map((row) => (row as { name: string }).name),
  );
  return files.some((f) => !applied.has(f));
}

/**
 * Synchronously snapshot the database (VACUUM INTO) when migrations are pending on an
 * already-migrated database. Returns the snapshot path, or null when nothing was written.
 */
export function snapshotBeforeMigrations(
  db: Database.Database,
  dir: string,
  migrationsDir: string = path.join(__dirname, 'migrations'),
): string | null {
  const row = db.prepare('SELECT COUNT(*) AS n FROM _migrations').get() as { n: number };
  if (row.n === 0) return null;
  if (!hasUnappliedMigration(db, migrationsDir)) return null;
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${PRE_MIGRATE_PREFIX}${stamp()}.db`);
  db.exec(`VACUUM INTO ${quoteSqlString(target)}`);
  return target;
}

/** Online backup via better-sqlite3 db.backup(); returns the written path. */
export async function backupDatabase(db: Database.Database, dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${BACKUP_PREFIX}${stamp()}.db`);
  await db.backup(target);
  return target;
}

function pruneBackups(dir: string, keep: number): void {
  const names = readdirSync(dir)
    .filter((f) => f.startsWith(BACKUP_PREFIX) && f.endsWith('.db'))
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    unlinkSync(path.join(dir, name));
  }
}

/** Back up every 24h, keeping the newest 7. Returns a stop function. */
export function startBackupSchedule(
  db: Database.Database,
  dir: string,
  logger: BackupLogger,
): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const target = await backupDatabase(db, dir);
      if (existsSync(dir)) pruneBackups(dir, KEEP_BACKUPS);
      logger.info({ target }, 'database backup written');
    } catch (err) {
      logger.error({ err }, 'database backup failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, BACKUP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
