import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DAL } from '../dal.js';
import type { AgentHandler } from '../ws/agent-handler.js';
import type { AuditLogger } from '../audit-log.js';

const RESUME_TIMEOUT_MS = 30_000;
const PERMISSION_NOTE =
  'A resumed session starts in manual permission mode: it asks before running tools, whatever mode it used before.';

const resumeBody = z.object({
  fork: z.boolean().optional(),
  prompt: z.string().min(1).max(65536),
});

interface ResumeSession {
  id: string;
  machine_id: string;
  claude_session_id?: string | null;
  kind?: string | null;
  status: string;
  agent_status?: string | null;
}

type Outcome =
  | { kind: 'resumed'; ok: boolean; resultSessionId?: string; forked: boolean; code?: string; error?: string }
  | { kind: 'timeout' };

/** Hub-side lock so two clicks cannot start two resumes of one session. */
const inFlight = new WeakMap<object, Set<string>>();

export async function resumeRoutes(
  app: FastifyInstance,
  dal: DAL,
  agentHandler: AgentHandler,
  audit: AuditLogger,
): Promise<void> {
  let locks = inFlight.get(agentHandler);
  if (!locks) {
    locks = new Set();
    inFlight.set(agentHandler, locks);
  }
  const held = locks;
  const teardowns = new Set<() => void>();
  app.addHook('onClose', async () => {
    for (const t of [...teardowns]) t();
  });

  const isLive = (s: ResumeSession): boolean => s.status === 'running' && s.agent_status !== 'dormant';

  const state = (s: ResumeSession) => {
    const machineOnline = agentHandler.getConnectedAgentIds().includes(s.machine_id);
    const agentCapable = machineOnline && agentHandler.hasCapability(s.machine_id, 'resume');
    const live = isLive(s);
    let reason: string | undefined;
    if (s.kind === 'terminal') reason = 'Terminals cannot be resumed';
    else if (!machineOnline) reason = 'Machine is offline';
    else if (!agentCapable) reason = 'Agent too old: update the agent to resume sessions';
    else if (held.has(s.id)) reason = 'A resume is already in progress for this session';
    return { canResume: reason === undefined, ...(reason ? { reason } : {}), live, machineOnline, agentCapable };
  };

  app.get<{ Params: { id: string } }>('/api/sessions/:id/resume-check', async (req, reply) => {
    const session = dal.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    return reply.code(200).send({ ...state(session), permissionNote: PERMISSION_NOTE });
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/resume', async (req, reply) => {
    const session = dal.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const parsed = resumeBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const fork = parsed.data.fork === true;
    const st = state(session);
    const record = (result: string, extra: Record<string, unknown> = {}): void => {
      audit.append({
        action: 'session.resume',
        entityType: 'session',
        entityId: session.id,
        actor: 'dashboard',
        details: { machineId: session.machine_id, fork, result, ...extra },
      });
    };

    if (session.kind === 'terminal') {
      record('terminal');
      return reply.code(409).send({ error: 'Terminals cannot be resumed' });
    }
    if (!st.machineOnline) {
      record('offline');
      return reply.code(409).send({ error: 'Machine is offline' });
    }
    if (!st.agentCapable) {
      record('agent_too_old');
      return reply.code(409).send({ error: 'agent too old' });
    }
    if (held.has(session.id)) {
      record('in_flight');
      return reply.code(409).send({ error: 'A resume is already in progress for this session' });
    }
    if (st.live && !fork) {
      record('open');
      return reply.code(200).send({ action: 'open', sessionId: session.id });
    }

    const requestId = randomUUID();
    let listener: ((msg: Record<string, unknown>) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish: (o: Outcome) => void = () => undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (listener) agentHandler.bgEvents.off('bg', listener);
      held.delete(session.id);
      teardowns.delete(stop);
    };
    const stop = (): void => finish({ kind: 'resumed', ok: false, forked: false, error: 'Hub shutting down' });
    const outcome = new Promise<Outcome>((resolve) => {
      finish = resolve;
      listener = (msg) => {
        if (msg.type !== 'agent:bg:resumed' || msg.requestId !== requestId) return;
        resolve({
          kind: 'resumed',
          ok: msg.ok === true,
          resultSessionId: typeof msg.resultSessionId === 'string' ? msg.resultSessionId : undefined,
          forked: msg.forked === true,
          code: typeof msg.code === 'string' ? msg.code : undefined,
          error: typeof msg.error === 'string' ? msg.error : undefined,
        });
      };
      agentHandler.bgEvents.on('bg', listener);
      timer = setTimeout(() => resolve({ kind: 'timeout' }), RESUME_TIMEOUT_MS);
    });
    held.add(session.id);
    teardowns.add(stop);
    const sent = agentHandler.sendToAgent(session.machine_id, {
      type: 'hub:bg:resume',
      requestId,
      sessionId: session.claude_session_id ?? session.id,
      fork,
      prompt: parsed.data.prompt,
      permissionMode: 'manual',
    });
    const result: Outcome = sent
      ? await outcome
      : { kind: 'resumed', ok: false, forked: false, error: 'Failed to reach agent' };
    cleanup();

    if (result.kind === 'timeout') {
      record('timeout');
      return reply.code(504).send({ error: 'Agent did not confirm the resume in time' });
    }
    if (!result.ok) {
      record('error', { code: result.code });
      return reply
        .code(409)
        .send({ error: result.error ?? 'Agent could not resume the session', ...(result.code ? { code: result.code } : {}) });
    }
    record('ok', { resultSessionId: result.resultSessionId });
    return reply.code(200).send({ sessionId: result.resultSessionId ?? session.id, forked: result.forked });
  });
}
