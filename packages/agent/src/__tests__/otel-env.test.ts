import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { writeHooksConfig, removeHooksConfig } from '../hooks-config.js';
import {
  OTEL_ENV_KEYS,
  installOtelHeadersHelper,
  otelEnvVars,
  otelSpawnEnv,
  setActiveOtelEnv,
} from '../otel-env.js';

const HUB = 'ws://hub.local:8080';
const TOKEN = 'tok-synthetic-123';

interface Settings {
  env?: Record<string, string>;
  otelHeadersHelper?: string;
  hooks?: Record<string, unknown>;
  [k: string]: unknown;
}

let dir: string;
let file: string;
const opts = () => ({ machineId: 'm1', settingsPath: file, otelToken: TOKEN });
const read = (): Settings => JSON.parse(readFileSync(file, 'utf-8')) as Settings;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'chq-otel-'));
  file = path.join(dir, 'settings.json');
  setActiveOtelEnv(undefined);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setActiveOtelEnv(undefined);
});

describe('otelEnvVars', () => {
  it('uses http/json, delta temporality and the hub metrics endpoint', () => {
    const env = otelEnvVars('http://hub.local:8080');
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe('1');
    expect(env.OTEL_METRICS_EXPORTER).toBe('otlp');
    expect(env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL).toBe('http/json');
    expect(env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE).toBe('delta');
    expect(env.OTEL_METRIC_EXPORT_INTERVAL).toBe('15000');
    expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe(
      'http://hub.local:8080/hooks/otlp/v1/metrics',
    );
    expect(Object.keys(env).sort()).toEqual([...OTEL_ENV_KEYS].sort());
  });
});

describe('installOtelHeadersHelper', () => {
  it('writes a 0600 headers file and an executable script that prints the headers', () => {
    const script = installOtelHeadersHelper(dir, { 'x-hook-token': TOKEN, 'x-chq-machine': 'm1' });
    expect(statSync(path.join(dir, 'chq-otel-headers.json')).mode & 0o777).toBe(0o600);
    expect(statSync(script).mode & 0o100).toBeTruthy();
    expect(readFileSync(script, 'utf-8')).not.toContain(TOKEN);
    const out = execFileSync(script, { encoding: 'utf-8' });
    expect(JSON.parse(out)).toEqual({ 'x-hook-token': TOKEN, 'x-chq-machine': 'm1' });
  });
});

describe('writeHooksConfig telemetry', () => {
  it('writes non-secret env and otelHeadersHelper, never the token', () => {
    writeHooksConfig(HUB, opts());
    const raw = readFileSync(file, 'utf-8');
    const s = read();
    expect(raw).not.toContain(TOKEN);
    expect(s.env).toEqual(otelEnvVars('http://hub.local:8080'));
    expect(s.otelHeadersHelper).toBe(path.join(dir, 'chq-otel-headers.sh'));
  });

  it('gives PTY sessions the same env at spawn', () => {
    writeHooksConfig(HUB, opts());
    expect(otelSpawnEnv()).toEqual(otelEnvVars('http://hub.local:8080'));
    expect(JSON.stringify(otelSpawnEnv())).not.toContain(TOKEN);
  });

  it('skips telemetry without a token', () => {
    const saved = process.env.CHQ_HOOK_TOKEN;
    delete process.env.CHQ_HOOK_TOKEN;
    try {
      writeHooksConfig(HUB, { machineId: 'm1', settingsPath: file });
    } finally {
      if (saved !== undefined) process.env.CHQ_HOOK_TOKEN = saved;
    }
    expect(read().env).toBeUndefined();
    expect(read().otelHeadersHelper).toBeUndefined();
    expect(otelSpawnEnv()).toEqual({});
  });

  it('preserves user env keys', () => {
    writeFileSync(file, JSON.stringify({ env: { FOO: 'bar' } }));
    writeHooksConfig(HUB, opts());
    expect(read().env?.FOO).toBe('bar');
  });

  it('removeHooksConfig strips owned telemetry, keeps user env, deletes helper files', () => {
    writeFileSync(file, JSON.stringify({ env: { FOO: 'bar' } }));
    writeHooksConfig(HUB, opts());
    removeHooksConfig(HUB, opts());
    const s = read();
    expect(s.env).toEqual({ FOO: 'bar' });
    expect(s.otelHeadersHelper).toBeUndefined();
    expect(existsSync(path.join(dir, 'chq-otel-headers.sh'))).toBe(false);
    expect(existsSync(path.join(dir, 'chq-otel-headers.json'))).toBe(false);
    expect(otelSpawnEnv()).toEqual({});
  });

  it('removeHooksConfig leaves a user-owned otelHeadersHelper alone', () => {
    writeFileSync(file, JSON.stringify({ otelHeadersHelper: '/usr/bin/mine', env: { A: '1' } }));
    removeHooksConfig(HUB, opts());
    expect(read()).toEqual({ otelHeadersHelper: '/usr/bin/mine', env: { A: '1' } });
  });
});
