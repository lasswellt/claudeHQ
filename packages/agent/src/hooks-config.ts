import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  existsSync,
  statSync,
  chmodSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  OTEL_ENV_KEYS,
  OTEL_METRICS_PATH,
  installOtelHeadersHelper,
  otelEnvVars,
  otelHelperPath,
  removeOtelHeadersHelper,
  setActiveOtelEnv,
} from './otel-env.js';

interface ClaudeSettings {
  hooks?: Record<string, unknown>;
  env?: unknown;
  otelHeadersHelper?: unknown;
  [key: string]: unknown;
}

export interface HooksConfigOptions {
  /** Machine id sent as x-chq-machine. Defaults to CHQ_MACHINE_ID env, then os.hostname(). */
  machineId?: string;
  /** Settings file path. Defaults to ~/.claude/settings.json. */
  settingsPath?: string;
  /** Hook token for the OTel headers helper. Defaults to CHQ_HOOK_TOKEN; telemetry is skipped without one. */
  otelToken?: string;
}

interface HttpHookEntry {
  type: 'http';
  url: string;
  timeout: number;
  headers: Record<string, string>;
  allowedEnvVars: string[];
}

const MACHINE_HEADER = 'x-chq-machine';
const TOKEN_HEADER = 'x-hook-token';

/** event name -> [hub route, timeout seconds] */
const EVENTS: ReadonlyArray<readonly [string, string, number]> = [
  ['SessionStart', 'session-start', 10],
  ['Stop', 'stop', 10],
  ['Notification', 'notification', 10],
  ['PreToolUse', 'pre-tool-use', 10],
  ['PostToolUse', 'post-tool-use', 10],
  ['SubagentStart', 'subagent-start', 10],
  ['SubagentStop', 'subagent-stop', 10],
  ['PreCompact', 'pre-compact', 10],
  ['StopFailure', 'stop-failure', 10],
  ['SessionEnd', 'session-end', 10],
  ['UserPromptSubmit', 'user-prompt-submit', 10],
  // Must exceed the hub's max permission wait (290s).
  ['PermissionRequest', 'permission-request', 300],
];

function toHttpUrl(hubUrl: string): string {
  return hubUrl
    .replace(/^ws:\/\//, 'http://')
    .replace(/^wss:\/\//, 'https://')
    .replace(/\/+$/, '')
    // Tolerate a hubUrl configured with the agent WS path.
    .replace(/\/ws\/agent$/, '');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Ownership rule: an entry belongs to claudeHQ if it is an http hook AND either
 * its url starts with `${httpUrl}/hooks/` (current hub) OR it carries an
 * `x-chq-machine` header (marker that survives hub URL changes).
 */
function isOwned(entry: unknown, prefix: string): boolean {
  if (!isRecord(entry) || entry.type !== 'http') return false;
  if (typeof entry.url === 'string' && entry.url.startsWith(prefix)) return true;
  if (isRecord(entry.headers)) {
    return Object.keys(entry.headers).some((k) => k.toLowerCase() === MACHINE_HEADER);
  }
  return false;
}

/** Strip owned entries from an event's group array; drops groups left empty. */
function stripOwned(groups: unknown[], prefix: string): unknown[] {
  const out: unknown[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) {
      out.push(group);
      continue;
    }
    const kept = group.hooks.filter((h) => !isOwned(h, prefix));
    if (kept.length === group.hooks.length) out.push(group);
    else if (kept.length > 0) out.push({ ...group, hooks: kept });
  }
  return out;
}

function resolveSettingsPath(opts?: HooksConfigOptions): string {
  return opts?.settingsPath ?? path.join(os.homedir(), '.claude', 'settings.json');
}

function readSettings(settingsPath: string): ClaudeSettings {
  if (!existsSync(settingsPath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'));
  } catch (err) {
    throw new Error(
      `Refusing to modify ${settingsPath}: not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`Refusing to modify ${settingsPath}: top-level value is not an object`);
  }
  return parsed as ClaudeSettings;
}

function getHooksMap(settings: ClaudeSettings, settingsPath: string): Record<string, unknown> {
  if (settings.hooks === undefined) return {};
  if (!isRecord(settings.hooks)) {
    throw new Error(`Refusing to modify ${settingsPath}: "hooks" is not an object`);
  }
  return settings.hooks;
}

function eventGroups(
  hooks: Record<string, unknown>,
  event: string,
  settingsPath: string,
): unknown[] {
  const v = hooks[event];
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    throw new Error(`Refusing to modify ${settingsPath}: hooks.${event} is not an array`);
  }
  return v;
}

function atomicWrite(settingsPath: string, settings: ClaudeSettings): void {
  const dir = path.dirname(settingsPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const mode = existsSync(settingsPath) ? statSync(settingsPath).mode & 0o777 : undefined;
  // Atomic write: write to .tmp then rename (atomic on POSIX).
  const tmpPath = settingsPath + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(settings, null, 2));
  if (mode !== undefined) chmodSync(tmpPath, mode);
  renameSync(tmpPath, settingsPath);
}

/**
 * Install claudeHQ http hooks into Claude settings, preserving user hooks.
 * The hook token is never written; headers reference $CHQ_HOOK_TOKEN via allowedEnvVars.
 * @throws Error if the existing settings file is not valid JSON (file left untouched)
 */
export function writeHooksConfig(hubUrl: string, opts?: HooksConfigOptions): void {
  const settingsPath = resolveSettingsPath(opts);
  const httpUrl = toHttpUrl(hubUrl);
  const prefix = `${httpUrl}/hooks/`;

  const settings = readSettings(settingsPath);
  const hooks = { ...getHooksMap(settings, settingsPath) };

  for (const [event, route, timeout] of EVENTS) {
    const entry: HttpHookEntry = {
      type: 'http',
      url: `${prefix}${route}`,
      timeout,
      headers: {
        [TOKEN_HEADER]: '${CHQ_HOOK_TOKEN}',
        [MACHINE_HEADER]: '${CHQ_MACHINE_ID}',
      },
      allowedEnvVars: ['CHQ_HOOK_TOKEN', 'CHQ_MACHINE_ID'],
    };
    hooks[event] = [
      ...stripOwned(eventGroups(hooks, event, settingsPath), prefix),
      { matcher: '', hooks: [entry] },
    ];
  }

  settings.hooks = hooks;
  applyOtel(settings, settingsPath, httpUrl, opts);
  atomicWrite(settingsPath, settings);
}

/**
 * Enable Claude Code metrics export to the hub: non-secret vars in settings `env` plus
 * `otelHeadersHelper` pointing at a script that reads a 0600 headers file (token never in settings).
 */
function applyOtel(
  settings: ClaudeSettings,
  settingsPath: string,
  httpUrl: string,
  opts?: HooksConfigOptions,
): void {
  const token = opts?.otelToken ?? process.env.CHQ_HOOK_TOKEN;
  if (!token) {
    setActiveOtelEnv(undefined);
    return;
  }
  if (settings.env !== undefined && !isRecord(settings.env)) {
    throw new Error(`Refusing to modify ${settingsPath}: "env" is not an object`);
  }
  const machineId = opts?.machineId ?? process.env.CHQ_MACHINE_ID ?? os.hostname();
  const vars = otelEnvVars(httpUrl);
  const helper = installOtelHeadersHelper(path.dirname(settingsPath), {
    [TOKEN_HEADER]: token,
    [MACHINE_HEADER]: machineId,
  });
  settings.env = { ...(settings.env ?? {}), ...vars };
  settings.otelHeadersHelper = helper;
  setActiveOtelEnv(vars);
}

/** True when settings carry our telemetry: our helper script, or an endpoint under this hub. */
function ownsOtel(settings: ClaudeSettings, settingsPath: string, httpUrl: string): boolean {
  if (settings.otelHeadersHelper === otelHelperPath(path.dirname(settingsPath))) return true;
  return (
    isRecord(settings.env) &&
    settings.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT === `${httpUrl}${OTEL_METRICS_PATH}`
  );
}

/**
 * Remove only claudeHQ-owned hook entries (and groups/events left empty).
 * @throws Error if the existing settings file is not valid JSON (file left untouched)
 */
export function removeHooksConfig(hubUrl: string, opts?: HooksConfigOptions): void {
  const settingsPath = resolveSettingsPath(opts);
  if (!existsSync(settingsPath)) return;
  const httpUrl = toHttpUrl(hubUrl);
  const prefix = `${httpUrl}/hooks/`;

  const settings = readSettings(settingsPath);
  const otelOwned = ownsOtel(settings, settingsPath, httpUrl);
  if (otelOwned) {
    if (isRecord(settings.env)) {
      const env = { ...settings.env };
      for (const key of OTEL_ENV_KEYS) delete env[key];
      if (Object.keys(env).length === 0) delete settings.env;
      else settings.env = env;
    }
    if (settings.otelHeadersHelper === otelHelperPath(path.dirname(settingsPath))) {
      delete settings.otelHeadersHelper;
    }
    removeOtelHeadersHelper(path.dirname(settingsPath));
    setActiveOtelEnv(undefined);
  }
  if (settings.hooks === undefined) {
    if (otelOwned) atomicWrite(settingsPath, settings);
    return;
  }
  const hooks = { ...getHooksMap(settings, settingsPath) };

  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const stripped = stripOwned(groups, prefix);
    if (stripped.length === groups.length && stripped.every((g, i) => g === groups[i])) continue;
    if (stripped.length === 0) delete hooks[event];
    else hooks[event] = stripped;
  }

  if (Object.keys(hooks).length === 0) delete settings.hooks;
  else settings.hooks = hooks;
  atomicWrite(settingsPath, settings);
}
