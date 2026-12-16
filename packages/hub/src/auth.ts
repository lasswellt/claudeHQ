import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { AuditLogger } from './audit-log.js';
import {
  createDashboardSession,
  resolveDashboardSession,
  revokeDashboardSession,
} from './machine-auth.js';

export const SESSION_COOKIE = 'chq_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Delay applied to failed login / enrolment attempts. */
export const LOGIN_DELAY_MS = 250;

const loginSchema = z.object({ token: z.string().min(1) });
const logoutAllSchema = z.object({ keepCurrent: z.boolean().optional() });
const ACTOR = 'dashboard';

/** Timing-safe token comparison; false for undefined/empty. */
export function verifyToken(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Throws when the dashboard token is unset (agents and hooks may use per-machine credentials instead), unless CHQ_INSECURE_DEV=1. */
export function assertAuthConfig(
  env: Record<string, string | undefined>,
  log?: { warn: (msg: string) => void },
): void {
  if (env.CHQ_INSECURE_DEV === '1') {
    log?.warn('CHQ_INSECURE_DEV=1: dashboard authentication is DISABLED. Never use in production.');
    return;
  }
  const missing = ['CHQ_DASHBOARD_TOKEN'].filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required auth env: ${missing.join(', ')} (set them, or CHQ_INSECURE_DEV=1 for local dev)`,
    );
  }
}

/** Builds a signed session cookie value `<expiresAt>.<hmac>`. */
export function signSession(secret: string, expiresAt: number): string {
  const mac = createHmac('sha256', secret).update(String(expiresAt)).digest('hex');
  return `${expiresAt}.${mac}`;
}

function validSession(secret: string, value: string | undefined, nowMs: number): boolean {
  if (!value) return false;
  const dot = value.indexOf('.');
  if (dot < 1) return false;
  const expiresAt = Number(value.slice(0, dot));
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  return verifyToken(value, signSession(secret, expiresAt));
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

export interface AuthOptions {
  dashboardToken: string;
  /** CHQ_SESSION_SECRET; random per-process secret when unset. */
  sessionSecret?: string;
  /**
   * When set, sign-ins are stored in `dashboard_sessions` (opaque cookie, revocable, listable).
   * Without it the legacy stateless HMAC cookie is used.
   */
  db?: Database.Database;
  audit?: AuditLogger;
}

export interface AuthHandle {
  isAuthenticated(req: FastifyRequest): boolean;
  /** Id of the stored sign-in behind the request's cookie; null for legacy cookies or none. */
  sessionId?(req: FastifyRequest): string | null;
}

function isExempt(p: string): boolean {
  if (p === '/health' || p === '/api/auth/login' || p === '/api/auth/logout') return true;
  // Code-authenticated; the route checks the one-time enrolment code itself.
  if (p === '/api/enroll') return true;
  if (p.startsWith('/hooks/') || p === '/ws/agent') return true;
  // /ws/dashboard closes with 4401 in its own handler (isAuthenticated).
  if (p === '/ws/dashboard') return true;
  return !p.startsWith('/api/');
}

/**
 * The path the router matched, not the raw URL. The router percent-decodes before matching, so
 * `/%61pi/sessions` reaches the `/api/sessions` handler; a check on the raw URL would not see `/api/`.
 * Unmatched requests fall back to the decoded raw path.
 */
export function routedPath(req: FastifyRequest): string {
  const matched = req.routeOptions?.url;
  if (matched) return matched;
  const raw = req.url.split('?')[0] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

interface SessionRow {
  id: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
}

/** Registers login/me/logout routes, stored-session management and the /api/* cookie guard. */
export async function registerAuth(app: FastifyInstance, opts: AuthOptions): Promise<AuthHandle> {
  const { db, audit } = opts;
  let secret = opts.sessionSecret;
  if (!secret && !db) {
    secret = randomBytes(32).toString('hex');
    app.log.warn('CHQ_SESSION_SECRET not set: using a random per-process secret; sessions reset on restart');
  }
  const key = secret ?? '';

  const sessionId = (req: FastifyRequest): string | null =>
    db ? (resolveDashboardSession(db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id ?? null) : null;

  const isAuthenticated = (req: FastifyRequest): boolean =>
    db ? sessionId(req) !== null : validSession(key, readCookie(req.headers.cookie, SESSION_COOKIE), Date.now());

  const cookieAttrs = (req: FastifyRequest): string =>
    `Path=/; HttpOnly; SameSite=Strict${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  const record = (action: string, entityId: string, details?: Record<string, unknown>): void =>
    audit?.append({ action, entityType: 'dashboard_session', entityId, actor: ACTOR, details });

  app.addHook('onRequest', async (req, reply) => {
    if (isExempt(routedPath(req)) || isAuthenticated(req)) return;
    return reply.code(401).send({ error: 'Unauthorized' });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });
    if (!verifyToken(parsed.data.token, opts.dashboardToken)) {
      record('auth.login_failed', 'login', { ip: req.ip });
      await new Promise((r) => setTimeout(r, LOGIN_DELAY_MS));
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    let cookieValue: string;
    if (db) {
      const ua = req.headers['user-agent'];
      const created = createDashboardSession(db, { userAgent: ua?.slice(0, 256), ip: req.ip });
      cookieValue = created.token;
      record('auth.login', created.id, { ip: req.ip });
    } else {
      cookieValue = signSession(key, Date.now() + SESSION_TTL_SECONDS * 1000);
    }
    reply.header(
      'Set-Cookie',
      `${SESSION_COOKIE}=${cookieValue}; ${cookieAttrs(req)}; Max-Age=${SESSION_TTL_SECONDS}`,
    );
    return { authenticated: true };
  });

  app.get('/api/auth/me', async (req, reply) =>
    isAuthenticated(req) ? { authenticated: true } : reply.code(401).send({ error: 'Unauthorized' }),
  );

  app.post('/api/auth/logout', async (req, reply) => {
    if (db) {
      const id = sessionId(req);
      if (id && revokeDashboardSession(db, id)) record('auth.logout', id);
    }
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; ${cookieAttrs(req)}; Max-Age=0`);
    return { authenticated: false };
  });

  if (db) {
    app.get('/api/auth/sessions', async (req) => {
      const current = sessionId(req);
      const rows = db
        .prepare(
          `SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM dashboard_sessions
           WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC, created_at DESC`,
        )
        .all(Math.floor(Date.now() / 1000)) as SessionRow[];
      return {
        sessions: rows.map((r) => ({
          id: r.id,
          createdAt: r.created_at,
          lastSeenAt: r.last_seen_at,
          expiresAt: r.expires_at,
          userAgent: r.user_agent,
          ip: r.ip,
          current: r.id === current,
        })),
      };
    });

    app.delete<{ Params: { id: string } }>('/api/auth/sessions/:id', async (req, reply) => {
      const { id } = req.params;
      if (!revokeDashboardSession(db, id)) return reply.code(404).send({ error: 'Session not found' });
      record('auth.session_revoked', id, { by: sessionId(req) });
      return { revoked: true };
    });

    app.post('/api/auth/logout-all', async (req, reply) => {
      const parsed = logoutAllSchema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });
      const current = sessionId(req);
      const keep = parsed.data.keepCurrent === true ? current : null;
      const now = Math.floor(Date.now() / 1000);
      const revoked = db
        .prepare(
          'UPDATE dashboard_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND (? IS NULL OR id != ?)',
        )
        .run(now, keep, keep).changes;
      record('auth.logout_all', current ?? 'all', { revoked, keepCurrent: keep !== null });
      if (keep === null) reply.header('Set-Cookie', `${SESSION_COOKIE}=; ${cookieAttrs(req)}; Max-Age=0`);
      return { revoked };
    });
  }

  return { isAuthenticated, sessionId };
}
