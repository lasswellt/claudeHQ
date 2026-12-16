import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { recordOtelDelta, type OtelDelta } from '../costs/cost-dal.js';
import { authenticateHook, hookMachineId } from './hooks.js';

const COST_METRIC = 'claude_code.cost.usage';
const TOKEN_METRIC = 'claude_code.token.usage';
const DELTA_TEMPORALITY = 1;

/** int64 fields arrive as JSON strings (or numbers from lenient exporters). */
const int64 = z.union([z.string(), z.number()]);

const anyValueSchema = z
  .object({
    stringValue: z.string().optional(),
    intValue: int64.optional(),
    doubleValue: z.number().optional(),
  })
  .passthrough();

const keyValueSchema = z.object({ key: z.string(), value: anyValueSchema.optional() }).passthrough();

const dataPointSchema = z
  .object({
    attributes: z.array(keyValueSchema).optional(),
    startTimeUnixNano: int64.optional(),
    timeUnixNano: int64.optional(),
    asDouble: z.number().optional(),
    asInt: int64.optional(),
  })
  .passthrough();

const metricSchema = z
  .object({
    name: z.string(),
    sum: z
      .object({
        aggregationTemporality: z.number().optional(),
        dataPoints: z.array(dataPointSchema).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const exportMetricsSchema = z
  .object({
    resourceMetrics: z
      .array(
        z
          .object({
            resource: z.object({ attributes: z.array(keyValueSchema).optional() }).passthrough().optional(),
            scopeMetrics: z
              .array(z.object({ metrics: z.array(metricSchema).optional() }).passthrough())
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

type KeyValue = z.infer<typeof keyValueSchema>;
type DataPoint = z.infer<typeof dataPointSchema>;

function attr(list: KeyValue[] | undefined, key: string): string | undefined {
  const v = list?.find((kv) => kv.key === key)?.value;
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return String(v.intValue);
  return v.doubleValue === undefined ? undefined : String(v.doubleValue);
}

function pointValue(p: DataPoint): number | undefined {
  const raw = p.asDouble ?? p.asInt;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** Nanosecond int64 string -> normalised digits string, or undefined when not a non-negative integer. */
function nanos(v: string | number | undefined): string | undefined {
  if (v === undefined) return undefined;
  const s = typeof v === 'number' ? (Number.isSafeInteger(v) ? String(v) : '') : v;
  return /^\d{1,20}$/.test(s) ? BigInt(s).toString() : undefined;
}

type TokenField = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens';
const TOKEN_FIELDS: Record<string, TokenField> = {
  input: 'inputTokens',
  output: 'outputTokens',
  cacheRead: 'cacheReadTokens',
  cacheCreation: 'cacheCreationTokens',
};

/**
 * Turn a validated export request into per-interval deltas. Points that share
 * (session, model, metric, interval) (differing only in other attributes) are summed so the
 * ledger's dedupe key does not drop them.
 */
function extractDeltas(
  body: z.infer<typeof exportMetricsSchema>,
  machineId: string,
  onCumulative: (name: string) => void,
): OtelDelta[] {
  const merged = new Map<string, OtelDelta>();
  for (const rm of body.resourceMetrics ?? []) {
    const resourceAttrs = rm.resource?.attributes;
    for (const sm of rm.scopeMetrics ?? []) {
      for (const metric of sm.metrics ?? []) {
        if (metric.name !== COST_METRIC && metric.name !== TOKEN_METRIC) continue;
        if (metric.sum?.aggregationTemporality !== DELTA_TEMPORALITY) {
          onCumulative(metric.name);
          continue;
        }
        for (const p of metric.sum.dataPoints ?? []) {
          const sessionId = attr(p.attributes, 'session.id') ?? attr(resourceAttrs, 'session.id');
          const startNs = nanos(p.startTimeUnixNano);
          const endNs = nanos(p.timeUnixNano);
          const value = pointValue(p);
          if (!sessionId || !startNs || !endNs || value === undefined) continue;
          const model = attr(p.attributes, 'model') ?? 'unknown';

          let metricKey = 'cost';
          let field: 'costUsd' | TokenField = 'costUsd';
          if (metric.name === TOKEN_METRIC) {
            const type = attr(p.attributes, 'type');
            const f = type === undefined ? undefined : TOKEN_FIELDS[type];
            if (!type || !f) continue;
            metricKey = type;
            field = f;
          }

          const key = [sessionId, model, metricKey, startNs, endNs].join('\u0000');
          const existing = merged.get(key);
          if (existing) {
            existing[field] = (existing[field] ?? 0) + value;
          } else {
            merged.set(key, {
              claudeSessionId: sessionId,
              machineId,
              model,
              metric: metricKey,
              startNs,
              endNs,
              incurredAt: Number(BigInt(endNs) / 1_000_000_000n),
              [field]: value,
            });
          }
        }
      }
    }
  }
  return [...merged.values()];
}

/**
 * OTLP/HTTP JSON metrics receiver for Claude Code's cost and token telemetry.
 * Authenticated with the machine hook token; not gated on the costs feature flag.
 */
export async function otlpRoutes(app: FastifyInstance, db: Database.Database): Promise<void> {
  app.post('/hooks/otlp/v1/metrics', async (request, reply) => {
    const auth = authenticateHook(db, request.headers);
    if (!auth) return reply.code(401).send({ error: 'Unauthorized' });

    const contentType = String(request.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return reply.code(415).send({ error: 'Only OTLP/HTTP JSON (application/json) is supported' });
    }

    const parsed = exportMetricsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid OTLP metrics payload' });

    const machineId = hookMachineId(auth, request.headers);
    const deltas = extractDeltas(parsed.data, machineId, (name) =>
      app.log.warn({ metric: name }, 'Ignoring non-delta OTLP metric; set delta temporality'),
    );
    for (const delta of deltas) recordOtelDelta(db, delta);
    return reply.code(200).send({});
  });
}
