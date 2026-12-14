import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initDatabase } from '../db.js';
import {
  backupDatabase,
  resolveBackupDir,
  snapshotBeforeMigrations,
  startBackupSchedule,
} from '../backup.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'chq-backup-'));
  delete process.env.CHQ_HUB_BACKUP_DIR;
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function migrationsWith(files: string[]): string {
  const dir = path.join(root, 'migrations');
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeFileSync(path.join(dir, f), 'SELECT 1;');
  return dir;
}

function seeded(): Database.Database {
  const db = new Database(path.join(root, 'hub.db'));
  db.exec('CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  return db;
}

describe('snapshotBeforeMigrations', () => {
  it('skips a fresh database with no applied migrations', () => {
    const db = seeded();
    const out = path.join(root, 'out');
    expect(snapshotBeforeMigrations(db, out, migrationsWith(['001.sql']))).toBeNull();
    db.close();
  });

  it('skips when every migration file is applied', () => {
    const db = seeded();
    db.prepare('INSERT INTO _migrations (name) VALUES (?)').run('001.sql');
    expect(
      snapshotBeforeMigrations(db, path.join(root, 'out'), migrationsWith(['001.sql'])),
    ).toBeNull();
    db.close();
  });

  it('writes a restorable snapshot when a migration is pending', () => {
    const db = seeded();
    db.exec('CREATE TABLE t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('keep');
    db.prepare('INSERT INTO _migrations (name) VALUES (?)').run('001.sql');
    const out = path.join(root, "o'ut");
    const snap = snapshotBeforeMigrations(db, out, migrationsWith(['001.sql', '002.sql']));
    expect(snap).not.toBeNull();
    const copy = new Database(snap as string, { readonly: true });
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'keep' });
    copy.close();
    db.close();
  });

  it('is invoked by initDatabase only when real migrations are pending', () => {
    const file = path.join(root, 'hub.db');
    initDatabase(file).close();
    expect(readdirSync(root).includes('backups')).toBe(false);
    const db = new Database(file);
    db.exec('DELETE FROM _migrations WHERE id = (SELECT MAX(id) FROM _migrations)');
    db.close();
    // Migrations are forward-only and need not be re-runnable (ALTER TABLE ADD COLUMN is not);
    // what matters is that the snapshot exists before the pending migration runs, even when it fails.
    try {
      initDatabase(file).close();
    } catch {
      /* re-running an already-applied migration may fail; the snapshot is taken first */
    }
    expect(readdirSync(path.join(root, 'backups')).length).toBe(1);
  });
});

describe('backupDatabase', () => {
  it('copies the database via the online backup API', async () => {
    const db = seeded();
    db.exec('CREATE TABLE t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
    const target = await backupDatabase(db, path.join(root, 'b'));
    const copy = new Database(target, { readonly: true });
    expect(copy.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 1 });
    copy.close();
    db.close();
  });
});

describe('startBackupSchedule', () => {
  it('backs up every 24h, keeps newest 7, and stops', async () => {
    const db = seeded();
    const dir = path.join(root, 'sched');
    const logger = { info: vi.fn(), error: vi.fn() };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const stop = startBackupSchedule(db, dir, logger);
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      await vi.waitFor(() => expect(logger.info).toHaveBeenCalledTimes(i + 1), { interval: 1 });
    }
    expect(readdirSync(dir).length).toBe(7);
    stop();
    await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
    expect(logger.info).toHaveBeenCalledTimes(9);
    expect(logger.error).not.toHaveBeenCalled();
    db.close();
  });
});

describe('resolveBackupDir', () => {
  it('prefers CHQ_HUB_BACKUP_DIR, else sits beside the db file, null in memory', () => {
    const db = seeded();
    expect(resolveBackupDir(db)).toBe(path.join(root, 'backups'));
    process.env.CHQ_HUB_BACKUP_DIR = '/x/y';
    expect(resolveBackupDir(db)).toBe('/x/y');
    delete process.env.CHQ_HUB_BACKUP_DIR;
    db.close();
    const mem = new Database(':memory:');
    expect(resolveBackupDir(mem)).toBeNull();
    mem.close();
  });
});
