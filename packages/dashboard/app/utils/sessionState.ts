import type { SessionRecord } from '@chq/shared/browser';

/** True when the agent view reports the session as dormant (no live process). */
export function isDormant(s: Pick<SessionRecord, 'agent_status'>): boolean {
  return s.agent_status === 'dormant';
}

/** State readout value; a stale 'ended' attention_state is ignored while the session is still running. */
export function displayState(
  s: Pick<SessionRecord, 'status' | 'attention_state' | 'agent_status'>,
): string {
  const attention = s.attention_state === 'ended' && s.status === 'running' ? null : s.attention_state;
  return attention ?? s.agent_status ?? s.status;
}
