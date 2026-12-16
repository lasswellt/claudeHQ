import { PROTOCOL_VERSION } from '@chq/shared/browser';
import type { MachineRecord } from '@chq/shared/browser';

type AgentMeta = MachineRecord['meta'];

/**
 * True when the agent speaks an older protocol than this dashboard build.
 * An agent that registered without a protocol version counts as protocol 1.
 * A machine with no meta at all has never registered, so its version is unknown (not outdated).
 */
export function isAgentOutdated(meta: AgentMeta, current: number = PROTOCOL_VERSION): boolean {
  if (!meta) return false;
  if (meta.outdated === true) return true;
  return (meta.protocolVersion ?? 1) < current;
}

/** Agent version text such as "1.0.0 (abc1234)"; "unknown" when the agent never reported one. */
export function agentVersionLabel(meta: AgentMeta): string {
  if (!meta?.version) return 'unknown';
  return meta.buildId ? `${meta.version} (${meta.buildId})` : meta.version;
}
