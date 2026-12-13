import type { SessionRecord } from '@chq/shared/browser';

/** State readout value; a stale 'ended' attention_state is ignored while the session is still running. */
export function displayState(
  s: Pick<SessionRecord, 'status' | 'attention_state' | 'agent_status'>,
): string | null | undefined {
  const attention = s.attention_state === 'ended' && s.status === 'running' ? null : s.attention_state;
  return attention ?? s.agent_status ?? s.status;
}
