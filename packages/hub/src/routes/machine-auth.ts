import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { AuditLogger } from '../audit-log.js';
import { LOGIN_DELAY_MS } from '../auth.js';
import type { AgentHandler } from '../ws/agent-handler.js';
import {
  SHARED_TOKENS_SETTING,
  createEnrollmentCode,
  redeemEnrollmentCode,
  revokeMachine,
  setSetting,
  sharedTokensAllowed,
} from '../machine-auth.js';

const MACHINE_ID = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const SEEN_WINDOW_SECONDS = 7 * 24 * 3600;

const createCodeSchema = z.object({ machineId: MACHINE_ID.optional() });
const enrollSchema = z.object({
  code: z.string().min(1).max(64),
  machineId: z.string().min(1).max(128),
});
const settingsSchema = z.object({ sharedTokens: z.boolean(), force: z.boolean().optional() });

interface CredentialRow {
  id: string;
  kind: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** `K7QDM2XP9H` -> `K7QD-M2XP-9H` for display. */
function formatCode(code: string): string {
  return code.match(/.{1,4}/g)?.join('-') ?? code;
}

function machinesOnShared(db: Database.Database, now: number): string[] {
  const rows = db
    .prepare("SELECT id FROM machines WHERE last_auth = 'shared' AND last_seen >= ? ORDER BY id")
    .all(now - SEEN_WINDOW_SECONDS) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Enrolment and credential management. `/api/enroll` is cookie-exempt (see auth.ts) and
 * rate limited in server.ts; every other route here sits behind the dashboard cookie guard.
 */
export async function machineAuthRoutes(
  app: FastifyInstance,
  db: Database.Database,
  audit: AuditLogger,
  agentHandler?: Pick<AgentHandler, 'disconnect'>,
): Promise<void> {
  app.post('/api/enrollment-codes', async (req, reply) => {
    const parsed = createCodeSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid machineId' });
    const { code, expiresAt } = createEnrollmentCode(db, parsed.data.machineId);
    audit.append({
      action: 'enrollment_code.create',
      entityType: 'machine',
      entityId: parsed.data.machineId ?? '*',
      actor: 'dashboard',
      details: { expiresAt },
    });
    return reply.code(201).send({ code: formatCode(code), expiresAt });
  });

  app.post('/api/enroll', async (req, reply) => {
    const parsed = enrollSchema.safeParse(req.body);
    if (!parsed.success) {
      await new Promise((r) => setTimeout(r, LOGIN_DELAY_MS));
      return reply.code(400).send({ error: 'Invalid request' });
    }
    const res = redeemEnrollmentCode(db, parsed.data.code, parsed.data.machineId);
    if (!res) {
      await new Promise((r) => setTimeout(r, LOGIN_DELAY_MS));
      audit.append({
        action: 'enroll.failed',
        entityType: 'machine',
        entityId: '-',
        actor: `ip:${req.ip}`,
      });
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    audit.append({
      action: 'machine.enroll',
      entityType: 'machine',
      entityId: res.machineId,
      actor: `ip:${req.ip}`,
    });
    return reply.send(res);
  });

  app.get<{ Params: { id: string } }>('/api/machines/:id/credentials', async (req) => {
    const rows = db
      .prepare(
        `SELECT id, kind, prefix, created_at, last_used_at, revoked_at FROM machine_credentials
         WHERE machine_id = ? ORDER BY created_at DESC, kind`,
      )
      .all(req.params.id) as CredentialRow[];
    return {
      credentials: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        prefix: r.prefix,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
        revokedAt: r.revoked_at,
      })),
    };
  });

  app.delete<{ Params: { id: string } }>('/api/machines/:id/credentials', async (req, reply) => {
    const revoked = revokeMachine(db, req.params.id);
    if (revoked === 0) return reply.code(404).send({ error: 'No active credentials' });
    agentHandler?.disconnect(req.params.id, 4401);
    audit.append({
      action: 'machine.credentials_revoke',
      entityType: 'machine',
      entityId: req.params.id,
      actor: 'dashboard',
      details: { revoked },
    });
    return { revoked };
  });

  app.get('/api/settings/auth', async () => {
    const onShared = machinesOnShared(db, Math.floor(Date.now() / 1000));
    return {
      sharedTokens: sharedTokensAllowed(db),
      machinesOnShared: onShared.length,
      machineIdsOnShared: onShared,
    };
  });

  app.put('/api/settings/auth', async (req, reply) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });
    const { sharedTokens, force } = parsed.data;
    const onShared = machinesOnShared(db, Math.floor(Date.now() / 1000));
    if (!sharedTokens && onShared.length > 0 && !force) {
      return reply.code(409).send({
        error: 'Machines seen in the last 7 days still use the shared token',
        machinesOnShared: onShared.length,
        machineIdsOnShared: onShared,
      });
    }
    setSetting(db, SHARED_TOKENS_SETTING, sharedTokens ? 'on' : 'off');
    audit.append({
      action: 'settings.shared_tokens',
      entityType: 'settings',
      entityId: SHARED_TOKENS_SETTING,
      actor: 'dashboard',
      details: { sharedTokens, force: force === true, machinesOnShared: onShared.length },
    });
    return {
      sharedTokens: sharedTokensAllowed(db),
      machinesOnShared: onShared.length,
      machineIdsOnShared: onShared,
    };
  });
}
