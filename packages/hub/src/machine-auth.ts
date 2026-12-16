import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';

export type CredentialKind = 'agent' | 'hook';

export type MachineAuthResult = { machineId: string } | { legacy: true } | null;

export interface IssuedCredential {
  kind: CredentialKind;
  token: string;
  prefix: string;
}

export interface EnrollmentCode {
  code: string;
  expiresAt: number;
}

export interface RedeemResult {
  machineId: string;
  agentToken: string;
  hookToken: string;
}

export interface DashboardSessionInfo {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  ip: string | null;
}

export const ENROLLMENT_CODE_TTL_SECONDS = 600;
export const SHARED_TOKENS_SETTING = 'auth.shared_tokens';
const LAST_USED_THROTTLE_SECONDS = 60;
const MACHINE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TOKEN_PREFIX: Record<CredentialKind, string> = { agent: 'chqa_', hook: 'chqh_' };

const nowSec = (): number => Math.floor(Date.now() / 1000);

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateToken(kind: CredentialKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(32).toString('base64url');
}

export function generateEnrollmentCode(): string {
  const bytes = randomBytes(10);
  let out = '';
  for (const b of bytes) out += CROCKFORD[b % 32];
  return out;
}

/** Strip dashes/spaces and uppercase so `k7qd-m2xp-9h` matches `K7QDM2XP9H`. */
function normalizeCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function getSetting(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM hub_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

export function setSetting(
  db: Database.Database,
  key: string,
  value: string,
  now: number = nowSec(),
): void {
  db.prepare(
    `INSERT INTO hub_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

/** Shared tokens allowed unless env CHQ_ALLOW_SHARED_TOKENS=0 or setting is 'off'. */
export function sharedTokensAllowed(
  db: Database.Database,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.CHQ_ALLOW_SHARED_TOKENS === '0') return false;
  return getSetting(db, SHARED_TOKENS_SETTING) !== 'off';
}

function insertCredential(
  db: Database.Database,
  machineId: string,
  kind: CredentialKind,
  now: number,
): IssuedCredential {
  const token = generateToken(kind);
  const prefix = token.slice(0, 8);
  db.prepare(
    `INSERT INTO machine_credentials (id, machine_id, kind, token_hash, prefix, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), machineId, kind, hashToken(token), prefix, now);
  return { kind, token, prefix };
}

export function createEnrollmentCode(
  db: Database.Database,
  machineId?: string,
  now: number = nowSec(),
): EnrollmentCode {
  const code = generateEnrollmentCode();
  const expiresAt = now + ENROLLMENT_CODE_TTL_SECONDS;
  db.prepare(
    `INSERT INTO enrollment_codes (code_hash, machine_id, created_at, expires_at)
     VALUES (?, ?, ?, ?)`,
  ).run(hashToken(code), machineId ?? null, now, expiresAt);
  return { code, expiresAt };
}

/**
 * Redeem a one-time code in a single transaction: mark used, revoke the
 * machine's active credentials, issue a fresh agent + hook pair.
 * Returns null for unknown / used / expired code, bad machineId, or pre-bound mismatch.
 */
export function redeemEnrollmentCode(
  db: Database.Database,
  code: string,
  machineId: string,
  now: number = nowSec(),
): RedeemResult | null {
  if (!MACHINE_ID_RE.test(machineId)) return null;
  const codeHash = hashToken(normalizeCode(code));
  const tx = db.transaction((): RedeemResult | null => {
    const row = db
      .prepare('SELECT machine_id, expires_at, used_at FROM enrollment_codes WHERE code_hash = ?')
      .get(codeHash) as
      | { machine_id: string | null; expires_at: number; used_at: number | null }
      | undefined;
    if (!row || row.used_at !== null || row.expires_at <= now) return null;
    if (row.machine_id !== null && row.machine_id !== machineId) return null;

    db.prepare('UPDATE enrollment_codes SET used_at = ?, used_by = ? WHERE code_hash = ?').run(
      now,
      machineId,
      codeHash,
    );
    db.prepare(
      'UPDATE machine_credentials SET revoked_at = ? WHERE machine_id = ? AND revoked_at IS NULL',
    ).run(now, machineId);
    const agent = insertCredential(db, machineId, 'agent', now);
    const hook = insertCredential(db, machineId, 'hook', now);
    return { machineId, agentToken: agent.token, hookToken: hook.token };
  });
  return tx();
}

export function hasActiveCredentials(db: Database.Database, machineId: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM machine_credentials WHERE machine_id = ? AND revoked_at IS NULL LIMIT 1')
      .get(machineId) !== undefined
  );
}

/** Revoke all active credentials for a machine; returns how many were revoked. */
export function revokeMachine(
  db: Database.Database,
  machineId: string,
  now: number = nowSec(),
): number {
  return db
    .prepare(
      'UPDATE machine_credentials SET revoked_at = ? WHERE machine_id = ? AND revoked_at IS NULL',
    )
    .run(now, machineId).changes;
}

/**
 * Resolve a presented token. Credential hit -> bound machineId (last_used_at
 * touched at most once a minute). Else shared env token if allowed -> legacy. Else null.
 */
export function resolveMachineAuth(
  db: Database.Database,
  kind: CredentialKind,
  token: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
  now: number = nowSec(),
): MachineAuthResult {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT id, machine_id, last_used_at FROM machine_credentials
       WHERE token_hash = ? AND kind = ? AND revoked_at IS NULL`,
    )
    .get(hashToken(token), kind) as
    | { id: string; machine_id: string; last_used_at: number | null }
    | undefined;
  if (row) {
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_THROTTLE_SECONDS) {
      db.prepare('UPDATE machine_credentials SET last_used_at = ? WHERE id = ?').run(now, row.id);
    }
    return { machineId: row.machine_id };
  }
  const shared = kind === 'agent' ? env.CHQ_AGENT_TOKEN : env.CHQ_HOOK_TOKEN;
  if (shared && sharedTokensAllowed(db, env) && safeEqual(token, shared)) return { legacy: true };
  return null;
}

export function createDashboardSession(
  db: Database.Database,
  opts: { userAgent?: string; ip?: string; ttlSeconds?: number; now?: number } = {},
): { id: string; token: string; expiresAt: number } {
  const now = opts.now ?? nowSec();
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const expiresAt = now + (opts.ttlSeconds ?? 7 * 24 * 3600);
  db.prepare(
    `INSERT INTO dashboard_sessions (id, token_hash, created_at, last_seen_at, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, hashToken(token), now, now, expiresAt, opts.userAgent ?? null, opts.ip ?? null);
  return { id, token, expiresAt };
}

/** Look up a live session by cookie value; touches last_seen_at at most once a minute. */
export function resolveDashboardSession(
  db: Database.Database,
  token: string | undefined | null,
  now: number = nowSec(),
): DashboardSessionInfo | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM dashboard_sessions
       WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
    .get(hashToken(token), now) as
    | {
        id: string;
        created_at: number;
        last_seen_at: number;
        expires_at: number;
        user_agent: string | null;
        ip: string | null;
      }
    | undefined;
  if (!row) return null;
  let lastSeenAt = row.last_seen_at;
  if (now - row.last_seen_at > LAST_USED_THROTTLE_SECONDS) {
    db.prepare('UPDATE dashboard_sessions SET last_seen_at = ? WHERE id = ?').run(now, row.id);
    lastSeenAt = now;
  }
  return {
    id: row.id,
    createdAt: row.created_at,
    lastSeenAt,
    expiresAt: row.expires_at,
    userAgent: row.user_agent,
    ip: row.ip,
  };
}

export function revokeDashboardSession(
  db: Database.Database,
  id: string,
  now: number = nowSec(),
): boolean {
  return (
    db
      .prepare('UPDATE dashboard_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, id).changes > 0
  );
}
