/**
 * The portfolio risk snapshot as a limit on trader orders (#483). Pure: the
 * caller supplies the snapshot, the limits and the clock.
 *
 * A binary-outcome buy can lose at most its collateral, so adding the whole
 * order to worst case, ES95 and VaR99 is an upper bound that needs no
 * re-simulation inside the trading loop.
 */
export interface RiskSnapshotView {
  id: string;
  evaluatedAt: Date;
  worstCaseRaw: bigint;
  es95Raw: bigint;
  var99Raw: bigint;
  flags: { truncated: boolean; unvalued: number };
  /** createdAt of the newest open position, to catch positions the snapshot never saw. */
  newestPositionAt: Date | null;
}

export interface RiskLimits {
  capitalRaw: bigint;
  worstCaseBps: number;
  es95Bps: number;
  var99Bps: number;
  maxAgeMs: number;
}

export type RiskLimitName = 'WORST_CASE' | 'ES95' | 'VAR99';

export type RiskGateResult =
  | { ok: true; allowedRaw: bigint; binding: RiskLimitName | null; headroom: Record<RiskLimitName, string> }
  | { ok: false; detail: 'missing' | 'age' | 'positions-newer' | 'degraded' };

export function evaluateOrderRisk(
  snapshot: RiskSnapshotView | null,
  cycleAddedRaw: bigint,
  orderRaw: bigint,
  limits: RiskLimits,
  now: Date,
): RiskGateResult {
  if (!snapshot) return { ok: false, detail: 'missing' };
  if (now.getTime() - snapshot.evaluatedAt.getTime() > limits.maxAgeMs) return { ok: false, detail: 'age' };
  if (snapshot.newestPositionAt && snapshot.newestPositionAt > snapshot.evaluatedAt) {
    return { ok: false, detail: 'positions-newer' };
  }
  if (snapshot.flags.truncated || snapshot.flags.unvalued > 0) return { ok: false, detail: 'degraded' };

  const room = (bps: number, used: bigint) => (limits.capitalRaw * BigInt(bps)) / 10_000n - used - cycleAddedRaw;
  const headroom: Array<[RiskLimitName, bigint]> = [
    ['WORST_CASE', room(limits.worstCaseBps, snapshot.worstCaseRaw)],
    ['ES95', room(limits.es95Bps, snapshot.es95Raw)],
    ['VAR99', room(limits.var99Bps, snapshot.var99Raw)],
  ];

  let allowedRaw = orderRaw > 0n ? orderRaw : 0n;
  let binding: RiskLimitName | null = null;
  for (const [name, value] of headroom) {
    const cap = value > 0n ? value : 0n;
    if (cap < allowedRaw) {
      allowedRaw = cap;
      binding = name;
    }
  }
  const asText = Object.fromEntries(headroom.map(([name, value]) => [name, value.toString()]));
  return { ok: true, allowedRaw, binding, headroom: asText as Record<RiskLimitName, string> };
}
