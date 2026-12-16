import { writeFileSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

/** Hub route that receives OTLP/HTTP JSON metrics (behind the hook token check). */
export const OTEL_METRICS_PATH = '/hooks/otlp/v1/metrics';

const HELPER_SCRIPT = 'chq-otel-headers.sh';
const HELPER_HEADERS = 'chq-otel-headers.json';

/** Env keys this module owns inside Claude settings `env`. */
export const OTEL_ENV_KEYS = [
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'OTEL_METRICS_EXPORTER',
  'OTEL_EXPORTER_OTLP_METRICS_PROTOCOL',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE',
  'OTEL_METRIC_EXPORT_INTERVAL',
] as const;

let activeEnv: Record<string, string> = {};

/**
 * Non-secret exporter variables: http/json, delta temporality, 15 s interval.
 * The hook token is never part of these; headers come from the otelHeadersHelper script.
 * @param httpUrl - hub base URL with an http(s) scheme and no trailing slash
 * @returns env vars for Claude Code metrics export
 */
export function otelEnvVars(httpUrl: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${httpUrl}${OTEL_METRICS_PATH}`,
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
    OTEL_METRIC_EXPORT_INTERVAL: '15000',
  };
}

/** Remember the env PTY sessions get at spawn (set when settings are written). */
export function setActiveOtelEnv(env: Record<string, string> | undefined): void {
  activeEnv = env ? { ...env } : {};
}

/** @returns the non-secret OTel env for a spawned PTY session; empty when telemetry is off */
export function otelSpawnEnv(): Record<string, string> {
  return { ...activeEnv };
}

/** @returns the otelHeadersHelper script path for a directory */
export function otelHelperPath(dir: string): string {
  return path.join(dir, HELPER_SCRIPT);
}

/**
 * Install the otelHeadersHelper script and its 0600 headers file.
 * The script prints the headers JSON; the token lives only in the 0600 file.
 * @param dir - directory to install into (created if missing)
 * @param headers - header name to value, printed verbatim by the helper
 * @returns absolute path of the executable helper script
 */
export function installOtelHeadersHelper(dir: string, headers: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  const headersFile = path.join(dir, HELPER_HEADERS);
  writeFileSync(headersFile, JSON.stringify(headers), { mode: 0o600 });
  chmodSync(headersFile, 0o600);
  const script = otelHelperPath(dir);
  const quoted = `'${headersFile.replace(/'/g, `'\\''`)}'`;
  writeFileSync(script, `#!/bin/sh\nexec cat ${quoted}\n`, { mode: 0o700 });
  chmodSync(script, 0o700);
  return script;
}

/** Delete the helper script and headers file; missing files are fine. */
export function removeOtelHeadersHelper(dir: string): void {
  rmSync(otelHelperPath(dir), { force: true });
  rmSync(path.join(dir, HELPER_HEADERS), { force: true });
}
