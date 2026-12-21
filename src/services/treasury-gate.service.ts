import { config } from '../config';
import { CONTRACTS } from '../config/contracts';
import { chainKey, getChainCache } from '../lib/chain-cache';
import { AppError } from '../middlewares/error.middleware';
import { agentAddresses, readClients } from './stellar/clients';
import type { AgentScope } from './agent-controls.service';

export type TreasuryMode = 'Normal' | 'AgentsHalted' | 'Paused' | 'Emergency' | 'Unwinding' | 'unknown';
export type TreasuryOp = 'AgentOpen' | 'AgentReduce' | 'AgentSettle';
export const ROLE_CREATE = 1;
export const ROLE_TRADE = 2;
export const ROLE_SETTLE = 4;

export const METHOD_OPS: Record<string, { op: TreasuryOp; role: number }> = {
  agent_create_market: { op: 'AgentOpen', role: ROLE_CREATE },
  agent_buy: { op: 'AgentOpen', role: ROLE_TRADE },
  agent_buy_traced: { op: 'AgentOpen', role: ROLE_TRADE },
  agent_sell: { op: 'AgentReduce', role: ROLE_TRADE },
  agent_sell_traced: { op: 'AgentReduce', role: ROLE_TRADE },
  close_trade: { op: 'AgentReduce', role: ROLE_TRADE },
  redeem: { op: 'AgentSettle', role: ROLE_SETTLE },
};

export interface TreasuryGateState {
  mode: TreasuryMode;
  modeState: unknown;
  agents: Partial<Record<AgentScope, { address: string; policy: { active: boolean; roles: number } | null }>>;
  ledger: number | null;
}

export class TreasuryModeError extends AppError {
  constructor(details: { mode: TreasuryMode; op: TreasuryOp; scope: AgentScope; agent?: string; reason?: string }) {
    super(423, 'TREASURY_MODE_BLOCKED', `Treasury mode ${details.mode} blocks ${details.op}`, details);
    this.name = 'TreasuryModeError';
  }
}

export function modeAllows(mode: TreasuryMode, op: TreasuryOp): boolean {
  if (op === 'AgentSettle') return true;
  if (mode === 'Normal') return true;
  if (op === 'AgentReduce' && (mode === 'AgentsHalted' || mode === 'Unwinding')) return true;
  return false;
}

const roleAddress = (scope: AgentScope) => agentAddresses()[scope];
const ttlMs = config.TREASURY_GATE_TTL_MS;

export async function readTreasuryGate(signal?: AbortSignal, fresh = false): Promise<TreasuryGateState> {
  const client = readClients.treasury() as any;
  const cache = getChainCache();
  const modeKey = chainKey(CONTRACTS.treasury, 'mode', {});
  const modeRead = async () => ({ value: await client.mode(), ledger: 0, readAt: Date.now(), gen: 0 });
  const modeEntry = fresh ? await modeRead() : await cache.get(modeKey, { ttlMs, tags: ['treasury:mode'] }, modeRead);
  const state = modeEntry.value as { tag?: TreasuryMode; values?: unknown } | TreasuryMode;
  const mode = typeof state === 'string' ? state : state?.tag ?? 'unknown';
  const modeState = typeof client.mode_state === 'function' ? await client.mode_state() : null;
  const agents = {} as TreasuryGateState['agents'];
  for (const scope of ['MARKET_MAKER', 'TRADER'] as const) {
    const address = roleAddress(scope);
    const key = chainKey(CONTRACTS.treasury, 'get_agent', { agent: address });
    const read = async () => ({ value: await client.get_agent({ agent: address }), ledger: 0, readAt: Date.now(), gen: 0 });
    const entry = fresh ? await read() : await cache.get(key, { ttlMs, tags: [`treasury:agent:${address}`] }, read);
    const raw = entry.value as { active: boolean; roles: number } | null | undefined;
    agents[scope] = { address, policy: raw ?? null };
  }
  return { mode, modeState, agents, ledger: modeEntry.ledger ?? null };
}

export async function assertTreasuryAllows(scope: AgentScope, method: string, fresh = false): Promise<void> {
  const rule = METHOD_OPS[method];
  if (!rule) return;
  let state: TreasuryGateState;
  try {
    state = await readTreasuryGate(undefined, fresh);
  } catch (err) {
    if (rule.op === 'AgentReduce' || rule.op === 'AgentSettle') return;
    throw new TreasuryModeError({ mode: 'unknown', op: rule.op, scope, reason: 'treasury gate read unavailable' });
  }
  const agent = state.agents[scope];
  if (!modeAllows(state.mode, rule.op)) throw new TreasuryModeError({ mode: state.mode, op: rule.op, scope, agent: agent?.address });
  if (!agent?.policy?.active || (agent.policy.roles & rule.role) === 0) {
    throw new TreasuryModeError({ mode: state.mode, op: rule.op, scope, agent: agent?.address, reason: agent?.policy ? 'agent_policy' : 'agent_unregistered' });
  }
}
