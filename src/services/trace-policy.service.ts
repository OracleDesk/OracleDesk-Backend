import { config } from '../config';
import { CONTRACTS } from '../config/contracts';
import { chainKey, getChainCache } from '../lib/chain-cache';
import { agentAddresses, readClients } from './stellar/clients';
import { supports } from './stellar/capabilities';
import type { AgentScope } from './agent-controls.service';

export type TradeBackingPlan = 'untraced' | 'traced' | 'blocked';

export async function readTracePolicy(): Promise<{ policy: 'Off' | 'Optional' | 'Required'; maxTraceAgeLedgers: number }> {
  const key = chainKey(CONTRACTS.treasury, 'trace_policy', {});
  const result = await getChainCache().get(key, { ttlMs: config.CHAIN_CACHE_TTL_MS, tags: ['treasury:trace-policy'] }, async () => ({
    value: await readClients.treasury().trace_policy(), ledger: 0, readAt: Date.now(), gen: 0,
  }));
  const policy = result.value as unknown as { policy: { tag: 'Off' | 'Optional' | 'Required' }; max_trace_age_ledgers: number };
  return { policy: policy.policy.tag, maxTraceAgeLedgers: Number(policy.max_trace_age_ledgers) };
}

export function tracedTradingCapability(): boolean {
  return supports('treasury', 'agent_buy_traced') && supports('reasoningRegistry', 'publish_decision_trace') && supports('reasoningRegistry', 'consume_trace_for');
}

export async function planTradeBacking(scope: AgentScope): Promise<TradeBackingPlan> {
  const policy = await readTracePolicy();
  const capable = tracedTradingCapability() && agentAddresses()[scope] === agentAddresses().OPS;
  if (policy.policy === 'Required') return capable ? 'traced' : 'blocked';
  return policy.policy === 'Optional' && config.TRACE_BACKED_TRADES && capable ? 'traced' : 'untraced';
}
