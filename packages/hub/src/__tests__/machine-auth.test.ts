import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import {
  createDashboardSession,
  createEnrollmentCode,
  hasActiveCredentials,
  redeemEnrollmentCode,
  resolveDashboardSession,
  resolveMachineAuth,
  revokeDashboardSession,
  revokeMachine,
  setSetting,
} from '../machine-auth.js';

let db: Database.Database;
const T0 = 1_000_000;

beforeEach(() => {
  db = initDatabase(':memory:');
});
afterEach(() => {
  db.close();
});

function enrol(machineId: string, now = T0): { agentToken: string; hookToken: string } {
  const { code } = createEnrollmentCode(db, undefined, now);
  const res = redeemEnrollmentCode(db, code, machineId, now + 1);
  if (!res) throw new Error('redeem failed');
  return res;
}

describe('enrolment codes', () => {
  it('redeems once and issues prefixed tokens stored as hashes', () => {
    const { code, expiresAt } = createEnrollmentCode(db, undefined, T0);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(expiresAt).toBe(T0 + 600);

    const res = redeemEnrollmentCode(db, code, 'devbox', T0 + 5);
    expect(res?.agentToken.startsWith('chqa_')).toBe(true);
    expect(res?.hookToken.startsWith('chqh_')).toBe(true);
    expect(redeemEnrollmentCode(db, code, 'devbox', T0 + 6)).toBeNull();

    const rows = db.prepare('SELECT token_hash, prefix FROM machine_credentials').all() as {
      token_hash: string;
      prefix: string;
    }[];
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.prefix).toHaveLength(8);
      expect(r.token_hash).not.toContain(res?.agentToken ?? 'x');
    }
  });

  it('accepts a dashed, lowercase code', () => {
    const { code } = createEnrollmentCode(db, undefined, T0);
    const typed = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`.toLowerCase();
    expect(redeemEnrollmentCode(db, typed, 'devbox', T0 + 1)).not.toBeNull();
  });

  it('rejects expired codes, unknown codes and bad machine ids', () => {
    const { code } = createEnrollmentCode(db, undefined, T0);
    expect(redeemEnrollmentCode(db, code, 'devbox', T0 + 600)).toBeNull();
    expect(redeemEnrollmentCode(db, 'ZZZZZZZZZZ', 'devbox', T0)).toBeNull();
    const fresh = createEnrollmentCode(db, undefined, T0);
    expect(redeemEnrollmentCode(db, fresh.code, 'bad id!', T0 + 1)).toBeNull();
    expect(redeemEnrollmentCode(db, fresh.code, 'devbox', T0 + 1)).not.toBeNull();
  });

  it('enforces a pre-bound machine id', () => {
    const { code } = createEnrollmentCode(db, 'devbox', T0);
    expect(redeemEnrollmentCode(db, code, 'other', T0 + 1)).toBeNull();
    expect(redeemEnrollmentCode(db, code, 'devbox', T0 + 2)).not.toBeNull();
  });

  it('re-enrolling revokes the previous credentials', () => {
    const first = enrol('devbox', T0);
    const second = enrol('devbox', T0 + 100);
    expect(resolveMachineAuth(db, 'agent', first.agentToken, {}, T0 + 200)).toBeNull();
    expect(resolveMachineAuth(db, 'agent', second.agentToken, {}, T0 + 200)).toEqual({
      machineId: 'devbox',
    });
  });
});

describe('resolveMachineAuth', () => {
  it('binds agent and hook tokens to their kind and machine', () => {
    const a = enrol('devbox');
    const b = enrol('laptop');
    expect(resolveMachineAuth(db, 'agent', a.agentToken, {})).toEqual({ machineId: 'devbox' });
    expect(resolveMachineAuth(db, 'hook', b.hookToken, {})).toEqual({ machineId: 'laptop' });
    expect(resolveMachineAuth(db, 'hook', a.agentToken, {})).toBeNull();
    expect(resolveMachineAuth(db, 'agent', undefined, {})).toBeNull();
  });

  it('rejects revoked credentials', () => {
    const a = enrol('devbox');
    expect(hasActiveCredentials(db, 'devbox')).toBe(true);
    expect(revokeMachine(db, 'devbox', T0 + 10)).toBe(2);
    expect(hasActiveCredentials(db, 'devbox')).toBe(false);
    expect(resolveMachineAuth(db, 'agent', a.agentToken, {})).toBeNull();
  });

  it('throttles last_used_at to once a minute', () => {
    const a = enrol('devbox', T0);
    const lastUsed = (): number | null =>
      (
        db
          .prepare("SELECT last_used_at FROM machine_credentials WHERE kind = 'agent'")
          .get() as { last_used_at: number | null }
      ).last_used_at;
    resolveMachineAuth(db, 'agent', a.agentToken, {}, T0 + 10);
    expect(lastUsed()).toBe(T0 + 10);
    resolveMachineAuth(db, 'agent', a.agentToken, {}, T0 + 40);
    expect(lastUsed()).toBe(T0 + 10);
    resolveMachineAuth(db, 'agent', a.agentToken, {}, T0 + 80);
    expect(lastUsed()).toBe(T0 + 80);
  });

  it('honours shared tokens per setting and env kill switch', () => {
    const env = { CHQ_AGENT_TOKEN: 'shared-a', CHQ_HOOK_TOKEN: 'shared-h' };
    expect(resolveMachineAuth(db, 'agent', 'shared-a', env)).toEqual({ legacy: true });
    expect(resolveMachineAuth(db, 'hook', 'shared-h', env)).toEqual({ legacy: true });
    expect(resolveMachineAuth(db, 'agent', 'wrong', env)).toBeNull();
    expect(resolveMachineAuth(db, 'agent', 'shared-a', {})).toBeNull();

    expect(
      resolveMachineAuth(db, 'agent', 'shared-a', { ...env, CHQ_ALLOW_SHARED_TOKENS: '0' }),
    ).toBeNull();

    setSetting(db, 'auth.shared_tokens', 'off');
    expect(resolveMachineAuth(db, 'agent', 'shared-a', env)).toBeNull();
    setSetting(db, 'auth.shared_tokens', 'on');
    expect(resolveMachineAuth(db, 'agent', 'shared-a', env)).toEqual({ legacy: true });
  });
});

describe('dashboard sessions', () => {
  it('stores only a hash and resolves by cookie value', () => {
    const s = createDashboardSession(db, { userAgent: 'ua', ip: '1.2.3.4', now: T0 });
    const stored = db.prepare('SELECT token_hash FROM dashboard_sessions').get() as {
      token_hash: string;
    };
    expect(stored.token_hash).not.toBe(s.token);
    expect(resolveDashboardSession(db, s.token, T0 + 5)?.id).toBe(s.id);
    expect(resolveDashboardSession(db, 'nope', T0 + 5)).toBeNull();
  });

  it('expires and revokes', () => {
    const s = createDashboardSession(db, { ttlSeconds: 100, now: T0 });
    expect(resolveDashboardSession(db, s.token, T0 + 100)).toBeNull();
    const s2 = createDashboardSession(db, { now: T0 });
    expect(revokeDashboardSession(db, s2.id, T0 + 1)).toBe(true);
    expect(revokeDashboardSession(db, s2.id, T0 + 2)).toBe(false);
    expect(resolveDashboardSession(db, s2.token, T0 + 3)).toBeNull();
  });

  it('touches last_seen_at only when older than 60s', () => {
    const s = createDashboardSession(db, { now: T0 });
    expect(resolveDashboardSession(db, s.token, T0 + 30)?.lastSeenAt).toBe(T0);
    expect(resolveDashboardSession(db, s.token, T0 + 90)?.lastSeenAt).toBe(T0 + 90);
  });
});
