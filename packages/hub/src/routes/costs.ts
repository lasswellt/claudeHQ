import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { createTokenCounter } from '../costs/token-counter.js';

export async function costRoutes(app: FastifyInstance, db: Database.Database): Promise<void> {
  // CAP-072 / story 015-005: shared counter instance so the cache
  // survives across requests.
  const tokenCounter = createTokenCounter({
    apiKey: process.env.ANTHROPIC_API_KEY,
  });

  // Spend is bucketed by when it happened (incurred_at), falling back to created_at for rows
  // written before migration 030. source 'otel' = live, 'transcript' = from-transcript history.
  const sumTodayCostsStmt = db.prepare(
    `SELECT COALESCE(SUM(sc.cost_usd), 0) as total,
            COALESCE(SUM(sc.input_tokens + sc.output_tokens + sc.thinking_tokens), 0) as tokens,
            COALESCE(SUM(CASE WHEN sc.source = 'otel' THEN sc.cost_usd ELSE 0 END), 0) as live,
            COALESCE(SUM(CASE WHEN sc.source = 'transcript' THEN sc.cost_usd ELSE 0 END), 0) as transcript
     FROM session_costs sc WHERE COALESCE(sc.incurred_at, sc.created_at) >= ?`,
  );
  const sumPeriodCostStmt = db.prepare(
    `SELECT COALESCE(SUM(sc.cost_usd), 0) as total,
            COALESCE(SUM(CASE WHEN sc.source = 'otel' THEN sc.cost_usd ELSE 0 END), 0) as live,
            COALESCE(SUM(CASE WHEN sc.source = 'transcript' THEN sc.cost_usd ELSE 0 END), 0) as transcript
     FROM session_costs sc WHERE COALESCE(sc.incurred_at, sc.created_at) >= ?`,
  );
  const costByRepoStmt = db.prepare(`
    SELECT r.name as repo_name, r.id as repo_id, COALESCE(SUM(sc.cost_usd), 0) as total_cost, COUNT(sc.session_id) as session_count
    FROM repos r
    LEFT JOIN jobs j ON j.repo_id = r.id
    LEFT JOIN sessions s ON s.job_id = j.id
    LEFT JOIN session_costs sc ON sc.session_id = s.id AND COALESCE(sc.incurred_at, sc.created_at) >= ?
    GROUP BY r.id
    ORDER BY total_cost DESC
  `);
  const costByMachineStmt = db.prepare(`
    SELECT COALESCE(m.display_name, m.id) AS machine_name, m.id as machine_id, COALESCE(SUM(sc.cost_usd), 0) as total_cost, COUNT(sc.session_id) as session_count
    FROM machines m
    LEFT JOIN sessions s ON s.machine_id = m.id
    LEFT JOIN session_costs sc ON sc.session_id = s.id AND COALESCE(sc.incurred_at, sc.created_at) >= ?
    GROUP BY m.id
    ORDER BY total_cost DESC
  `);
  const costByProjectStmt = db.prepare(`
    SELECT s.project_id as project_id,
           COALESCE(p.name, 'Unassigned') as project_name,
           COALESCE(SUM(sc.cost_usd), 0) as total_cost,
           COALESCE(SUM(CASE WHEN sc.source = 'otel' THEN sc.cost_usd ELSE 0 END), 0) as live_cost,
           COALESCE(SUM(CASE WHEN sc.source = 'transcript' THEN sc.cost_usd ELSE 0 END), 0) as transcript_cost,
           COUNT(sc.session_id) as session_count
    FROM session_costs sc
    JOIN sessions s ON s.id = sc.session_id
    LEFT JOIN projects p ON p.id = s.project_id
    WHERE COALESCE(sc.incurred_at, sc.created_at) >= ?
    GROUP BY s.project_id
    ORDER BY total_cost DESC
  `);
  const dailyCostStmt = db.prepare(`
    SELECT date(COALESCE(sc.incurred_at, sc.created_at), 'unixepoch') as day,
           SUM(sc.cost_usd) as cost,
           SUM(CASE WHEN sc.source = 'otel' THEN sc.cost_usd ELSE 0 END) as live_cost,
           SUM(CASE WHEN sc.source = 'transcript' THEN sc.cost_usd ELSE 0 END) as transcript_cost,
           SUM(sc.input_tokens + sc.output_tokens) as tokens
    FROM session_costs sc
    WHERE COALESCE(sc.incurred_at, sc.created_at) >= ?
    GROUP BY day
    ORDER BY day
  `);
  const getBudgetConfigStmt = db.prepare("SELECT * FROM budget_config WHERE id = 'default'");
  const upsertBudgetConfigStmt = db.prepare(`
    INSERT INTO budget_config (id, per_session_max_usd, per_machine_daily_usd, global_daily_usd, enabled)
    VALUES ('default', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      per_session_max_usd = excluded.per_session_max_usd,
      per_machine_daily_usd = excluded.per_machine_daily_usd,
      global_daily_usd = excluded.global_daily_usd,
      enabled = excluded.enabled
  `);

  // Cost summary
  app.get('/api/costs/summary', async () => {
    const todayStart = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
    const weekStart = todayStart - 7 * 86400;
    const monthStart = todayStart - 30 * 86400;

    const today = sumTodayCostsStmt.get(todayStart) as { total: number; tokens: number; live: number; transcript: number };
    const week = sumPeriodCostStmt.get(weekStart) as { total: number; live: number; transcript: number };
    const month = sumPeriodCostStmt.get(monthStart) as { total: number; live: number; transcript: number };

    return {
      today: { cost: today.total, tokens: today.tokens, live: today.live, transcript: today.transcript },
      week: { cost: week.total, live: week.live, transcript: week.transcript },
      month: { cost: month.total, live: month.live, transcript: month.transcript },
    };
  });

  // Cost by repo
  app.get('/api/costs/by-repo', async () => {
    const monthStart = Math.floor(Date.now() / 1000) - 30 * 86400;
    return costByRepoStmt.all(monthStart);
  });

  // Cost by project (sessions.project_id), last 30 days, split live vs from-transcript
  app.get('/api/costs/by-project', async () => {
    const monthStart = Math.floor(Date.now() / 1000) - 30 * 86400;
    return costByProjectStmt.all(monthStart);
  });

  // Cost by machine
  app.get('/api/costs/by-machine', async () => {
    const monthStart = Math.floor(Date.now() / 1000) - 30 * 86400;
    return costByMachineStmt.all(monthStart);
  });

  // Daily cost timeline (last 30 days)
  app.get('/api/costs/daily', async () => {
    const monthStart = Math.floor(Date.now() / 1000) - 30 * 86400;
    return dailyCostStmt.all(monthStart);
  });

  // Budget config
  app.get('/api/costs/budget', async () => {
    const config = getBudgetConfigStmt.get();
    return config ?? { per_session_max_usd: null, per_machine_daily_usd: null, global_daily_usd: null, enabled: false };
  });

  const budgetBody = z.object({
    perSessionMaxUsd: z.number().nullable().optional(),
    perMachineDailyUsd: z.number().nullable().optional(),
    globalDailyUsd: z.number().nullable().optional(),
    enabled: z.boolean(),
  });

  app.put('/api/costs/budget', async (req) => {
    const body = budgetBody.parse(req.body);
    upsertBudgetConfigStmt.run(
      body.perSessionMaxUsd ?? null, body.perMachineDailyUsd ?? null,
      body.globalDailyUsd ?? null, body.enabled ? 1 : 0,
    );
    return { updated: true };
  });

  // CAP-072 / story 015-005: upfront cost estimate endpoint.
  const estimateBody = z.object({
    prompt: z.string().min(1),
    model: z.string().min(1),
    system: z.string().optional(),
    expectedOutputTokens: z.number().int().nonnegative().optional(),
  });

  app.post('/api/costs/estimate', async (req, reply) => {
    const parsed = estimateBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid estimate request', detail: parsed.error.issues });
    }
    return tokenCounter.count(parsed.data);
  });

  // CAP-073 / story 015-006: CSV export for cost dashboard.
  //
  // Accepts optional `from` and `to` unix-seconds query params.
  // Defaults to the last 30 days. Returns one row per session_costs
  // record with session + machine + cost columns, source (otel|transcript) and incurred_at.
  const exportRowsStmt = db.prepare(`
    SELECT
      sc.session_id,
      s.prompt,
      s.machine_id,
      sc.model,
      sc.input_tokens,
      sc.output_tokens,
      sc.cache_read_tokens,
      sc.cache_write_tokens,
      sc.cost_usd,
      sc.duration_ms,
      sc.stop_reason,
      sc.source,
      COALESCE(sc.incurred_at, sc.created_at) AS incurred_at,
      sc.created_at
    FROM session_costs sc
    LEFT JOIN sessions s ON s.id = sc.session_id
    WHERE COALESCE(sc.incurred_at, sc.created_at) >= ? AND COALESCE(sc.incurred_at, sc.created_at) <= ?
    ORDER BY COALESCE(sc.incurred_at, sc.created_at) DESC
    LIMIT 10000
  `);

  app.get<{ Querystring: { from?: string; to?: string } }>(
    '/api/costs/export',
    async (req, reply) => {
      const from = req.query.from ? parseInt(req.query.from, 10) : Math.floor(Date.now() / 1000) - 30 * 86400;
      const to = req.query.to ? parseInt(req.query.to, 10) : Math.floor(Date.now() / 1000);

      const rows = exportRowsStmt.all(from, to) as Array<Record<string, unknown>>;
      const csv = renderCsv(rows);

      reply.type('text/csv; charset=utf-8');
      reply.header(
        'Content-Disposition',
        `attachment; filename="session-costs-${from}-${to}.csv"`,
      );
      return csv;
    },
  );
}

/**
 * Tiny CSV serializer — no external dep. Header is derived from
 * the first row's keys; nested objects are JSON-stringified; commas
 * and quotes inside values are escaped per RFC 4180.
 */
function renderCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) {
    return 'session_id,prompt,machine_id,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd,duration_ms,stop_reason,source,incurred_at,created_at\n';
  }
  const firstRow = rows[0]!;
  const headers = Object.keys(firstRow);
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h])).join(','));
  }
  return lines.join('\n') + '\n';
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
