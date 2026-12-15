import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DAL } from '../dal.js';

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

export async function historyRoutes(app: FastifyInstance, dal: DAL): Promise<void> {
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
}
