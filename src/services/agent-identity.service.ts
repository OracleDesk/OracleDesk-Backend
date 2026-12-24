import { config } from '../config';
import { agentAddresses } from './stellar/clients';

/** Current and explicitly configured historical identities controlled by us. */
export function ourAgentKeys(): Set<string> {
  return new Set([...Object.values(agentAddresses()), ...config.AGENT_PREVIOUS_PUBLIC_KEYS].map((key) => key.toUpperCase()));
}

export function isOurAgent(agent: string | null | undefined): boolean {
  return Boolean(agent && ourAgentKeys().has(agent.toUpperCase()));
}
