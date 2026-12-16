import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { initDatabase } from '../db.js';
import { otlpRoutes } from '../routes/otlp.js';
import { createEnrollmentCode, redeemEnrollmentCode } from '../machine-auth.js';
import { liveSpendSince } from '../costs/cost-dal.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const T0 = '1800000000000000000';
const T1 = '1800000060000000000';
const URL = '/hooks/otlp/v1/metrics';

type Attr = { key: string; value: { stringValue: string } };
const a = (key: string, v: string): Attr => ({ key, value: { stringValue: v } });

interface PointOpts {
  session?: string;
  model?: string;
  extra?: Attr[];
  start?: string;
  end?: string;
}

function point(value: { asDouble?: number; asInt?: string }, o: PointOpts = {}): Record<string, unknown> {
  return {
    attributes: [a('session.id', o.session ?? SESSION), a('model', o.model ?? 'sonnet'), ...(o.extra ?? [])],
    startTimeUnixNano: o.start ?? T0,
    timeUnixNano: o.end ?? T1,
    ...value,
  };
}

function metric(name: string, dataPoints: unknown[], temporality = 1): Record<string, unknown> {
  return { name, sum: { aggregationTemporality: temporality, isMonotonic: true, dataPoints } };
}

function request(metrics: unknown[]): Record<string, unknown> {
  return { resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ metrics }] }] };
}

describe('POST /hooks/otlp/v1/metrics', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let hookToken: string;

  beforeEach(async () => {
    vi.stubEnv('CHQ_HOOK_TOKEN', 'shared-token');
    vi.stubEnv('CHQ_INSECURE_DEV', '');
    db = initDatabase(':memory:');
    const redeemed = redeemEnrollmentCode(db, createEnrollmentCode(db).code, 'laptop');
    if (!redeemed) throw new Error('enrolment failed');
    hookToken = redeemed.hookToken;
    app = Fastify();
    await otlpRoutes(app, db);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    vi.unstubAllEnvs();
  });

  const post = (body: unknown, headers: Record<string, string> = { 'x-hook-token': hookToken }) =>
    app.inject({ method: 'POST', url: URL, headers, payload: body as object });

  const ledger = (): Array<Record<string, unknown>> =>
    db.prepare('SELECT * FROM cost_ledger WHERE source = ? ORDER BY metric, model').all('otel') as Array<
      Record<string, unknown>
    >;

  it('401 without a valid hook token', async () => {
    const none = await post(request([]), {});
    const bad = await post(request([]), { 'x-hook-token': 'nope' });
    expect(none.statusCode).toBe(401);
    expect(bad.statusCode).toBe(401);
  });

  it('415 for protobuf content', async () => {
    const res = await app.inject({
      method: 'POST',
      url: URL,
      headers: { 'x-hook-token': hookToken, 'content-type': 'application/x-protobuf' },
      payload: Buffer.from([0x0a, 0x00]),
    });
    expect(res.statusCode).toBe(415);
  });

  it('400 on a payload that fails the schema', async () => {
    const res = await post({ resourceMetrics: 'nope' });
    expect(res.statusCode).toBe(400);
  });

  it('records a cost delta stamped with the token machine and the interval end', async () => {
    const res = await post(request([metric('claude_code.cost.usage', [point({ asDouble: 0.25 })])]));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    const rows = ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      claude_session_id: SESSION,
      machine_id: 'laptop',
      model: 'sonnet',
      metric: 'cost',
      start_ns: T0,
      end_ns: T1,
      incurred_at: 1_800_000_060,
      cost_usd: 0.25,
    });
    expect(liveSpendSince(db, 0)).toBeCloseTo(0.25);
  });

  it('maps token types onto their columns, reading int64 asInt strings', async () => {
    const tok = (type: string, n: string): Record<string, unknown> =>
      point({ asInt: n }, { extra: [a('type', type)] });
    await post(
      request([
        metric('claude_code.token.usage', [
          tok('input', '100'),
          tok('output', '50'),
          tok('cacheRead', '7'),
          tok('cacheCreation', '3'),
        ]),
      ]),
    );

    const byMetric = Object.fromEntries(ledger().map((r) => [r.metric as string, r]));
    expect(byMetric.input).toMatchObject({ input_tokens: 100 });
    expect(byMetric.output).toMatchObject({ output_tokens: 50 });
    expect(byMetric.cacheRead).toMatchObject({ cache_read_tokens: 7 });
    expect(byMetric.cacheCreation).toMatchObject({ cache_creation_tokens: 3 });
  });

  it('ignores other metrics and cumulative points', async () => {
    const res = await post(
      request([
        metric('claude_code.session.count', [point({ asInt: '1' })]),
        metric('claude_code.cost.usage', [point({ asDouble: 9 })], 2),
      ]),
    );

    expect(res.statusCode).toBe(200);
    expect(ledger()).toHaveLength(0);
  });

  it('is idempotent when an exporter retries the same interval', async () => {
    const body = request([metric('claude_code.cost.usage', [point({ asDouble: 0.1 })])]);
    await post(body);
    await post(body);

    expect(ledger()).toHaveLength(1);
    expect(liveSpendSince(db, 0)).toBeCloseTo(0.1);
  });

  it('sums points that differ only in other attributes within one request', async () => {
    await post(
      request([
        metric('claude_code.cost.usage', [
          point({ asDouble: 0.1 }, { extra: [a('query_source', 'main')] }),
          point({ asDouble: 0.2 }, { extra: [a('query_source', 'subagent')] }),
        ]),
      ]),
    );

    const rows = ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cost_usd).toBeCloseTo(0.3);
  });

  it('accepts the shared token with the x-chq-machine header', async () => {
    const res = await post(request([metric('claude_code.cost.usage', [point({ asDouble: 1 })])]), {
      'x-hook-token': 'shared-token',
      'x-chq-machine': 'desk',
    });

    expect(res.statusCode).toBe(200);
    expect(ledger()[0]).toMatchObject({ machine_id: 'desk' });
  });
});
