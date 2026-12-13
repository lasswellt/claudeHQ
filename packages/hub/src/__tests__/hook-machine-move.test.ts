import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { initDatabase } from '../db.js';
import { createDAL } from '../dal.js';
import { hookRoutes } from '../routes/hooks.js';

const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'test-hook-token';

describe('hooks re-file a session moved to another machine', () => {
  let app: FastifyInstance;
  let dal: ReturnType<typeof createDAL>;

  beforeEach(async () => {
    vi.stubEnv('CHQ_HOOK_TOKEN', TOKEN);
    dal = createDAL(initDatabase(':memory:'));
    app = Fastify();
    await hookRoutes(app, dal);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  const hook = (url: string, machine: string, cwd = '/home/u/Projects/app') =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'x-hook-token': TOKEN, 'x-chq-machine': machine },
      payload: { session_id: SESSION_ID, cwd },
    });

  it('moves the session and records a machine_moved event', async () => {
    expect((await hook('/hooks/session-start', 'laptop')).statusCode).toBe(200);
    expect(dal.getSession(SESSION_ID)!.machine_id).toBe('laptop');

    expect((await hook('/hooks/session-start', 'devbox')).statusCode).toBe(200);

    expect(dal.getSession(SESSION_ID)!.machine_id).toBe('devbox');
    const events = dal.listSessionEvents(SESSION_ID).map((e) => e.event_type);
    expect(events).toEqual(['session_start', 'machine_moved', 'session_start']);
    const moved = dal.listSessionEvents(SESSION_ID).find((e) => e.event_type === 'machine_moved')!;
    expect(JSON.parse(moved.payload)).toEqual({ from: 'laptop', to: 'devbox' });
  });

  it('records no move for repeat hooks from the same machine', async () => {
    await hook('/hooks/session-start', 'devbox');
    await hook('/hooks/subagent-stop', 'devbox');
    const events = dal.listSessionEvents(SESSION_ID).map((e) => e.event_type);
    expect(events).toEqual(['session_start', 'subagent_stop']);
  });
});
