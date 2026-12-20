/**
 * Backend verdict sale policy (#438).
 *
 * Mirrors the x402 service's `VerdictPolicy` (OracleDesk-SmartContract,
 * oracledesk-stellar/x402/verdict-policy.ts) so one JSON blob can configure
 * both services. The backend previously ignored the governance verdict
 * entirely when deciding whether to advertise a sale, issue an entitlement
 * token, or release a trace's data key — this module is the single place
 * that decision is made.
 */
import { z } from 'zod';
import { TraceVerdictKind, type TraceVerdictKind as TraceVerdictKindType, getFreshTraceVerdict } from './trace-audit.service';

export type SaleAction = { kind: 'refuse'; status: 409 | 451 | 503 } | { kind: 'sell'; warn: boolean };

export interface TraceSalePolicy {
  onUnavailable: 'refuse' | 'sell_unverified';
  byTag: Partial<Record<TraceVerdictKindType, SaleAction>>;
}

export const TRACE_SALE_POLICY_DEFAULT: TraceSalePolicy = {
  onUnavailable: 'refuse',
  byTag: {
    HASH_MISMATCH: { kind: 'refuse', status: 409 },
    FLAGGED: { kind: 'refuse', status: 451 },
    AGENT_REVOKED_AFTER: { kind: 'refuse', status: 451 },
  },
};

/** The x402 service's tag spellings, mapped to backend TraceVerdictKind values. */
const X402_TAG_ALIASES: Record<string, TraceVerdictKindType> = {
  Valid: TraceVerdictKind.VALID,
  HashMismatch: TraceVerdictKind.HASH_MISMATCH,
  Flagged: TraceVerdictKind.FLAGGED,
  AgentRevokedAfter: TraceVerdictKind.AGENT_REVOKED_AFTER,
  Unknown: TraceVerdictKind.UNKNOWN,
  // Backend spellings pass through unchanged.
  VALID: TraceVerdictKind.VALID,
  HASH_MISMATCH: TraceVerdictKind.HASH_MISMATCH,
  FLAGGED: TraceVerdictKind.FLAGGED,
  AGENT_REVOKED_AFTER: TraceVerdictKind.AGENT_REVOKED_AFTER,
  UNKNOWN: TraceVerdictKind.UNKNOWN,
};

const saleActionSchema = z.union([
  z.object({ kind: z.literal('refuse'), status: z.union([z.literal(409), z.literal(451), z.literal(503)]) }),
  z.object({ kind: z.literal('sell'), warn: z.boolean() }),
]);

const policyJsonSchema = z.object({
  onUnavailable: z.enum(['refuse', 'sell_unverified']).optional(),
  byTag: z.record(z.string(), saleActionSchema).optional(),
});

/**
 * Parses and validates `TRACE_SALE_POLICY`. Throws on malformed JSON or an
 * unknown tag so a typo fails config load loudly instead of silently being
 * ignored. `raw` undefined/empty returns the default policy.
 */
export function loadTraceSalePolicy(raw?: string): TraceSalePolicy {
  if (!raw || raw.trim() === '') return TRACE_SALE_POLICY_DEFAULT;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(`TRACE_SALE_POLICY must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const result = policyJsonSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new Error(`TRACE_SALE_POLICY is malformed: ${result.error.message}`);
  }
  const byTag: Partial<Record<TraceVerdictKindType, SaleAction>> = {};
  for (const [tag, action] of Object.entries(result.data.byTag ?? {})) {
    const mapped = X402_TAG_ALIASES[tag];
    if (!mapped) throw new Error(`TRACE_SALE_POLICY: unknown verdict tag "${tag}"`);
    byTag[mapped] = action;
  }
  return {
    onUnavailable: result.data.onUnavailable ?? TRACE_SALE_POLICY_DEFAULT.onUnavailable,
    byTag: { ...TRACE_SALE_POLICY_DEFAULT.byTag, ...byTag },
  };
}

let cached: { raw: string | undefined; policy: TraceSalePolicy } | null = null;

/**
 * Lazily loads the policy from `config.TRACE_SALE_POLICY`, memoized by the
 * raw string so a config reload (tests use different env per case) picks up
 * a change. The raw value is already validated at boot (src/config/index.ts
 * superRefine), so this never throws in practice.
 */
function activePolicy(): TraceSalePolicy {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { config } = require('../config') as typeof import('../config');
  const raw = config.TRACE_SALE_POLICY || undefined;
  if (cached && cached.raw === raw) return cached.policy;
  const policy = loadTraceSalePolicy(raw);
  cached = { raw, policy };
  return policy;
}

/**
 * Decides whether a trace with the given live/fresh verdict may be sold.
 * `ctx.published` distinguishes "never checked because nothing is on chain
 * yet" from "checked and the registry/RPC is unavailable" — only the latter
 * is refused by default, so a freshly created trace is never blocked by
 * UNKNOWN before it has even been published.
 */
export function decideTraceSale(
  v: { kind: TraceVerdictKindType; liveChecked: boolean },
  ctx: { published: boolean },
  policy: TraceSalePolicy = activePolicy(),
): SaleAction {
  if (v.kind === TraceVerdictKind.VALID) return { kind: 'sell', warn: false };
  if (v.kind === TraceVerdictKind.UNKNOWN) {
    if (!ctx.published) return { kind: 'sell', warn: false };
    return policy.onUnavailable === 'sell_unverified' ? { kind: 'sell', warn: true } : { kind: 'refuse', status: 503 };
  }
  return policy.byTag[v.kind] ?? { kind: 'refuse', status: 451 };
}

export interface TraceForSale {
  id: string;
  onChainTraceId: bigint | null;
  traceHash: string | null;
  agentWallet?: string | null;
  verdict?: string | null;
  verdictReason?: string | null;
  verdictEffectiveFrom?: bigint | null;
  verdictCheckedAt?: Date | null;
  verdictVersion?: number | null;
}

/**
 * Shared helper for every point that offers, unlocks or releases premium
 * trace content (#438): reads a verdict no older than
 * `TRACE_SALE_VERDICT_MAX_AGE_SECS` and decides whether the trace may be sold.
 */
export async function resolveTraceSale(trace: TraceForSale): Promise<{
  verdict: Awaited<ReturnType<typeof getFreshTraceVerdict>>;
  action: SaleAction;
}> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { config } = require('../config') as typeof import('../config');
  const verdict = await getFreshTraceVerdict(trace, { maxAgeSecs: config.TRACE_SALE_VERDICT_MAX_AGE_SECS });
  const action = decideTraceSale(
    { kind: verdict.kind, liveChecked: verdict.liveChecked },
    { published: trace.onChainTraceId !== null },
  );
  return { verdict, action };
}
