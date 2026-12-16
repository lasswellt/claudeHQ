import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { DAL } from '../dal.js';
import type { AuditLogger } from '../audit-log.js';
import {
  forgetContent,
  getMessage,
  listMessages,
  searchMessages,
} from '../history-content-dal.js';

export const projectFilterSchema = z.union([z.literal('none'), z.string().uuid()]);

const historyQuery = z.object({
  q: z.string().max(200).optional(),
  machine: z.string().min(1).optional(),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().nonnegative().optional(),
  status: z.string().min(1).optional(),
  project: projectFilterSchema.optional(),
  origin: z.enum(['cli', 'all']).default('cli'),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const messagesQuery = z.object({
  after: z.coerce.number().int().nonnegative().optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  kinds: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? [] : v.split(',').filter((k) => k.length > 0))),
});

const searchQuery = z.object({
  q: z.string().max(200).default(''),
  machine: z.string().min(1).optional(),
  project: z.string().uuid().optional(),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().nonnegative().optional(),
  page: z.coerce.number().int().nonnegative().default(0),
});

const messageIdParam = z.coerce.number().int().positive();

function encodeCursor(c: { sortAt: number; id: string }): string {
  return Buffer.from(JSON.stringify([c.sortAt, c.id]), 'utf-8').toString('base64url');
}

function decodeCursor(raw: string): { sortAt: number; id: string } | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf-8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      Number.isFinite(parsed[0]) &&
      typeof parsed[1] === 'string'
    ) {
      return { sortAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // malformed cursor
  }
  return null;
}

export async function historyRoutes(
  app: FastifyInstance,
  dal: DAL,
  db?: Database.Database,
  audit?: AuditLogger,
): Promise<void> {
  app.get('/api/history', async (request, reply) => {
    const parsed = historyQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid query' });
    }
    const q = parsed.data;
    let cursor: { sortAt: number; id: string } | undefined;
    if (q.cursor) {
      const decoded = decodeCursor(q.cursor);
      if (!decoded) return reply.code(400).send({ error: 'Invalid cursor' });
      cursor = decoded;
    }
    const page = dal.listHistory({
      q: q.q,
      machineId: q.machine,
      from: q.from,
      to: q.to,
      status: q.status,
      projectId: q.project,
      origin: q.origin,
      cursor,
      limit: q.limit,
    });
    return {
      sessions: page.sessions,
      ...(page.nextCursor ? { nextCursor: encodeCursor(page.nextCursor) } : {}),
    };
  });

  if (db === undefined) return;

  app.get<{ Params: { id: string } }>('/api/sessions/:id/messages', async (request, reply) => {
    const session = dal.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const parsed = messagesQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid query' });
    }
    return listMessages(db, session.id, parsed.data);
  });

  app.get<{ Params: { id: string; mid: string } }>(
    '/api/sessions/:id/messages/:mid',
    async (request, reply) => {
      const session = dal.getSession(request.params.id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const mid = messageIdParam.safeParse(request.params.mid);
      if (!mid.success) return reply.code(400).send({ error: 'Invalid message id' });
      const message = getMessage(db, session.id, mid.data);
      if (!message) return reply.code(404).send({ error: 'Message not found' });
      return { message };
    },
  );

  app.get('/api/history/search', async (request, reply) => {
    const parsed = searchQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid query' });
    }
    const { q, ...filters } = parsed.data;
    const hits = searchMessages(db, q, filters);
    if (hits === null) return reply.code(400).send({ error: 'Invalid search' });
    const sessions = hits.flatMap((h) => {
      const session = dal.getSession(h.sessionId);
      return session ? [{ ...session, score: h.score, hit: h.hit }] : [];
    });
    return { sessions };
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id/messages', async (request, reply) => {
    const session = dal.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const removed = forgetContent(db, session.id);
    audit?.append({
      action: 'session.content.forget',
      entityType: 'session',
      entityId: session.id,
      actor: 'user',
      details: { removed },
    });
    return { removed, contentState: 'pruned' };
  });
}
