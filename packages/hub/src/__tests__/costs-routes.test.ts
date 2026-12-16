import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { costRoutes } from '../routes/costs.js';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
let db: Database.Database;
let app: FastifyInstance;

interface CostSeed {
  id: string;
  projectId?: string | null;
  source: 'otel' | 'transcript';
  cost: number;
  createdAt: number;
  incurredAt?: number | null;
}

function seedCost(c: CostSeed): void {
  db.prepare('INSERT OR IGNORE INTO machines (id, last_seen, status, max_sessions) VALUES (?, ?, ?, ?)').run(
    'm1',
    1,
    'online',
    1,
  );
  db.prepare(
    `INSERT INTO sessions (id, machine_id, prompt, cwd, status, project_id, created_at)
     VALUES (?, 'm1', 'p', '/tmp', 'completed', ?, ?)`,
  ).run(c.id, c.projectId ?? null, c.createdAt);
  db.prepare(
    `INSERT INTO session_costs (session_id, cost_usd, input_tokens, output_tokens, source, incurred_at, created_at)
     VALUES (?, ?, 10, 5, ?, ?, ?)`,
  ).run(c.id, c.cost, c.source, c.incurredAt ?? null, c.createdAt);
}

async function getJson<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode).toBe(200);
  return res.json() as T;
}

beforeEach(async () => {
  db = initDatabase(':memory:');
  app = Fastify();
  await costRoutes(app, db);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
});

describe('cost routes', () => {
  it('dates spend by incurred_at, not by when the row was written', async () => {
    // Old transcript spend ingested just now must not count toward today
    seedCost({ id: 's-old', source: 'transcript', cost: 7, createdAt: NOW, incurredAt: NOW - 20 * DAY });
    seedCost({ id: 's-new', source: 'otel', cost: 2, createdAt: NOW, incurredAt: NOW });

    const summary = await getJson<{
      today: { cost: number; live: number; transcript: number };
      month: { cost: number; live: number; transcript: number };
    }>('/api/costs/summary');

    expect(summary.today).toMatchObject({ cost: 2, live: 2, transcript: 0 });
    expect(summary.month).toMatchObject({ cost: 9, live: 2, transcript: 7 });
  });

  it('falls back to created_at when incurred_at is null', async () => {
    seedCost({ id: 's-legacy', source: 'otel', cost: 3, createdAt: NOW, incurredAt: null });

    const summary = await getJson<{ today: { cost: number } }>('/api/costs/summary');

    expect(summary.today.cost).toBe(3);
  });

  it('daily timeline buckets by incurred day and splits live from transcript', async () => {
    seedCost({ id: 's-old', source: 'transcript', cost: 7, createdAt: NOW, incurredAt: NOW - 10 * DAY });
    seedCost({ id: 's-new', source: 'otel', cost: 2, createdAt: NOW, incurredAt: NOW });

    const daily = await getJson<Array<{ day: string; live_cost: number; transcript_cost: number }>>(
      '/api/costs/daily',
    );

    expect(daily).toHaveLength(2);
    expect(daily[0]).toMatchObject({ live_cost: 0, transcript_cost: 7 });
    expect(daily[1]).toMatchObject({ live_cost: 2, transcript_cost: 0 });
  });

  it('by-project groups spend via sessions.project_id with an Unassigned bucket', async () => {
    db.prepare("INSERT INTO projects (id, name) VALUES ('p1', 'alpha')").run();
    seedCost({ id: 's1', projectId: 'p1', source: 'otel', cost: 4, createdAt: NOW, incurredAt: NOW });
    seedCost({ id: 's2', projectId: 'p1', source: 'transcript', cost: 6, createdAt: NOW, incurredAt: NOW - DAY });
    seedCost({ id: 's3', source: 'otel', cost: 1, createdAt: NOW, incurredAt: NOW });

    const rows = await getJson<
      Array<{
        project_id: string | null;
        project_name: string;
        total_cost: number;
        live_cost: number;
        transcript_cost: number;
        session_count: number;
      }>
    >('/api/costs/by-project');

    expect(rows).toEqual([
      { project_id: 'p1', project_name: 'alpha', total_cost: 10, live_cost: 4, transcript_cost: 6, session_count: 2 },
      { project_id: null, project_name: 'Unassigned', total_cost: 1, live_cost: 1, transcript_cost: 0, session_count: 1 },
    ]);
  });

  it('export includes source and incurred_at columns', async () => {
    seedCost({ id: 's1', source: 'transcript', cost: 5, createdAt: NOW, incurredAt: NOW - 2 * DAY });

    const res = await app.inject({ method: 'GET', url: '/api/costs/export' });
    const [header, line] = res.body.trim().split('\n') as [string, string];

    const cols = header.split(',');
    const cells = line.split(',');
    expect(cols).toContain('source');
    expect(cells[cols.indexOf('source')]).toBe('transcript');
    expect(cells[cols.indexOf('incurred_at')]).toBe(String(NOW - 2 * DAY));
  });
});
