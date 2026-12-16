/** Wire protocol version. Bump on any breaking change or added hub -> agent message type. */
export const PROTOCOL_VERSION = 2;

/** Lowest agent protocol the hub accepts. Agents that report none count as protocol 1. */
export const MIN_AGENT_PROTOCOL = 1;

/** Fine-grained feature flags an agent can advertise in agent:register. */
export const AGENT_CAPABILITIES = ['projects', 'history', 'resume', 'resync', 'history-content'] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/** Environment variable carrying the git sha a hub or agent was built from. */
export const BUILD_ID_ENV = 'CHQ_BUILD_ID';
