/**
 * Payment invariants for the money audit (#435).
 *
 * The existing eight invariants (invariants.ts) never looked at the money
 * users pay: settleVerifiedTransfer() writes up to five records in one
 * transaction (allowance charge, subscription, payment event, claims,
 * receipt), two of which are optional at the Prisma-client level — if a
 * delegate is missing (#425), a pass is sold with no claim and no receipt,
 * and nothing reports it. These invariants close that gap.
 *
 * Only `type`-level imports are taken from invariants.ts to avoid a runtime
 * import cycle (invariants.ts's own INVARIANTS array is extended with this
 * module's PAYMENT_INVARIANTS from money-audit/run.ts, not from within
 * invariants.ts itself).
 */
import type { AuditSnapshot, Candidate, Invariant } from './invariants';

/** Local copy of invariants.ts's amount parser: never trust the Float mirror. */
const toBig = (v: string | null | undefined): bigint => (v == null || v === '' ? 0n : BigInt(v.split('.')[0]));

function lookback(ctx: { now: Date }, days: number): Date {
  return new Date(ctx.now.getTime() - days * 24 * 60 * 60 * 1000);
}

/** (a) Claims of a CONFIRMED event do not add up to amountRaw. REFUND claims never count toward the sum. */
export const paymentClaimsSumMismatch: Invariant = {
  id: 'PAYMENT_CLAIMS_SUM_MISMATCH',
  severity: 'HIGH',
  async find(db, ctx) {
    const out: Candidate[] = [];
    const lookbackDays = ctx.paymentLookbackDays ?? 30;
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'CONFIRMED' || e.amountRaw == null) continue;
      const nonRefundClaims = e.claims.filter((c) => c.channel !== 'REFUND');
      if (nonRefundClaims.length === 0) continue; // PAYMENT_EVENT_WITHOUT_CLAIM covers the "no claims at all" case
      const sum = nonRefundClaims.reduce((s, c) => s + toBig(c.amountRaw), 0n);
      if (sum === toBig(e.amountRaw)) continue;
      out.push({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event',
        subjectId: e.id,
        evidence: { userId: e.userId, txHash: e.txHash, paymentIntentId: e.paymentIntentId, amountRaw: e.amountRaw, claimedRaw: sum.toString(), claims: e.claims },
        core: { amountRaw: e.amountRaw, claimedRaw: sum.toString() },
        suggestedRepair: null,
        inFlight: { updatedAt: [e.confirmedAt] },
      });
    }
    // Refunded events must have exactly one CONFIRMED refund row and a REFUND claim.
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'REFUNDED') continue;
      const hasRefundClaim = e.claims.some((c) => c.channel === 'REFUND');
      const refundOk = e.refund?.status === 'CONFIRMED';
      if (hasRefundClaim && refundOk) continue;
      out.push({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event',
        subjectId: e.id,
        evidence: { userId: e.userId, txHash: e.txHash, refund: e.refund, hasRefundClaim },
        core: { refundStatus: e.refund?.status ?? null, hasRefundClaim },
        suggestedRepair: null,
      });
    }
    return out;
  },
};

/** (b) A CONFIRMED event created after the claims cut-over ledger with no claim row at all. */
export const paymentEventWithoutClaim: Invariant = {
  id: 'PAYMENT_EVENT_WITHOUT_CLAIM',
  severity: 'HIGH',
  async find(db, ctx) {
    const out: Candidate[] = [];
    const sinceLedger = ctx.claimsSinceLedger ?? 0;
    const lookbackDays = ctx.paymentLookbackDays ?? 30;
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'CONFIRMED') continue;
      if (e.ledger == null || e.ledger < sinceLedger) continue; // legacy row: ledger IS NULL counts as legacy too
      if (e.claims.length > 0) continue;
      out.push({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event',
        subjectId: e.id,
        evidence: { userId: e.userId, txHash: e.txHash, ledger: e.ledger },
        core: { ledger: e.ledger },
        suggestedRepair: null,
        inFlight: { updatedAt: [e.confirmedAt] },
      });
    }
    return out;
  },
};

/** (c) A CONFIRMED DAILY_PASS/PER_TRACE event with no subscription for its txHash: paid, got nothing. */
export const paymentEventWithoutSubscription: Invariant = {
  id: 'PAYMENT_EVENT_WITHOUT_SUBSCRIPTION',
  severity: 'CRITICAL',
  async find(db, ctx) {
    const out: Candidate[] = [];
    const lookbackDays = ctx.paymentLookbackDays ?? 30;
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'CONFIRMED') continue;
      if (e.type !== 'DAILY_PASS' && e.type !== 'PER_TRACE') continue; // x402-only events have no subscription by design
      if (e.subscription) continue;
      out.push({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event',
        subjectId: e.id,
        evidence: { userId: e.userId, txHash: e.txHash, paymentIntentId: e.paymentIntentId, type: e.type },
        core: { txHash: e.txHash },
        suggestedRepair: null,
        inFlight: { updatedAt: [e.confirmedAt] },
      });
    }
    return out;
  },
};

/** (d) An ACTIVE subscription with a txHash and no CONFIRMED event: access granted without payment. */
export const subscriptionWithoutPayment: Invariant = {
  id: 'SUBSCRIPTION_WITHOUT_PAYMENT',
  severity: 'CRITICAL',
  async find(db) {
    return (await db.activeSubscriptionsWithoutConfirmedEvent()).map((s) => ({
      invariant: this.id,
      severity: this.severity,
      subjectType: 'subscription' as const,
      subjectId: s.id,
      evidence: { userId: s.userId, status: s.status, type: s.type, txHash: s.txHash },
      core: { txHash: s.txHash },
      suggestedRepair: null,
      inFlight: { updatedAt: [s.updatedAt] },
    }));
  },
};

/** (e) A CONFIRMED event after the receipts cut-over ledger with no Receipt. Only repairable invariant. */
export const paymentWithoutReceipt: Invariant = {
  id: 'PAYMENT_WITHOUT_RECEIPT',
  severity: 'MEDIUM',
  async find(db, ctx) {
    const out: Candidate[] = [];
    const sinceLedger = ctx.receiptsSinceLedger ?? 0;
    const lookbackDays = ctx.paymentLookbackDays ?? 30;
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'CONFIRMED') continue;
      if (e.ledger == null || e.ledger < sinceLedger) continue;
      if (e.receiptId) continue;
      out.push({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event',
        subjectId: e.id,
        evidence: { userId: e.userId, txHash: e.txHash, ledger: e.ledger },
        core: { ledger: e.ledger },
        suggestedRepair: 'issueMissingReceipt',
        inFlight: { updatedAt: [e.confirmedAt] },
        repairInput: { paymentEventId: e.id },
      });
    }
    return out;
  },
  async repair(f, deps) {
    const paymentEventId = f.repairInput?.paymentEventId;
    if (typeof paymentEventId !== 'string') return 'SKIPPED';
    return deps.issueMissingReceipt(paymentEventId);
  },
};

/** (f) A PASS_CLAIM/PAYMENT_INTENT event with no COMMITTED allowance charge for its txHash, or a mismatched amount. */
export const allowanceChargeMismatch: Invariant = {
  id: 'ALLOWANCE_CHARGE_MISMATCH',
  severity: 'MEDIUM',
  async find(db, ctx) {
    const out: Candidate[] = [];
    const lookbackDays = ctx.paymentLookbackDays ?? 30;
    for (const e of await db.confirmedPaymentEvents(lookback(ctx, lookbackDays))) {
      if (e.status !== 'CONFIRMED' || e.amountRaw == null) continue;
      if (e.type !== 'DAILY_PASS' && e.type !== 'PER_TRACE') continue; // x402-only events have no charge by design
      if (!e.charge || e.charge.status !== 'COMMITTED' || toBig(e.charge.amountRaw) !== toBig(e.amountRaw)) {
        out.push({
          invariant: this.id,
          severity: this.severity,
          subjectType: 'payment_event',
          subjectId: e.id,
          evidence: { userId: e.userId, txHash: e.txHash, amountRaw: e.amountRaw, charge: e.charge },
          core: { chargeStatus: e.charge?.status ?? null, chargeAmountRaw: e.charge?.amountRaw ?? null },
          suggestedRepair: null,
          inFlight: { updatedAt: [e.confirmedAt] },
        });
      }
    }
    return out;
  },
};

/** (g) A RESERVED charge whose expiresAt passed more than graceMs ago. */
export const allowanceReservationStale: Invariant = {
  id: 'ALLOWANCE_RESERVATION_STALE',
  severity: 'MEDIUM',
  async find(db, ctx) {
    const graceMs = ctx.graceMs ?? 120_000;
    const cutoff = new Date(ctx.now.getTime() - graceMs);
    return (await db.staleReservedCharges(cutoff)).map((c) => ({
      invariant: this.id,
      severity: this.severity,
      subjectType: 'allowance_charge' as const,
      subjectId: c.id,
      evidence: { userId: c.userId, source: c.source, amountRaw: c.amountRaw, expiresAt: c.expiresAt, txHash: c.txHash },
      core: { expiresAt: c.expiresAt?.toISOString() ?? null },
      suggestedRepair: null,
      inFlight: { updatedAt: [c.updatedAt] },
    }));
  },
};

/** (h) An x402_settlements row stuck RECEIVED past the grace window, or RECORDED with no X402_SETTLEMENT claim. */
export const x402SettlementUnrecorded: Invariant = {
  id: 'X402_SETTLEMENT_UNRECORDED',
  severity: 'HIGH',
  async find(db, ctx) {
    const graceMs = ctx.graceMs ?? 120_000;
    const cutoff = new Date(ctx.now.getTime() - graceMs);
    const out: Candidate[] = [];
    for (const row of await db.x402Settlements(cutoff)) {
      if (row.status === 'RECEIVED') {
        out.push({
          invariant: this.id,
          severity: this.severity,
          subjectType: 'x402_settlement',
          subjectId: row.txHash,
          evidence: { userId: row.userId, status: row.status, amountRaw: row.amountRaw },
          core: { status: row.status },
          suggestedRepair: null,
          inFlight: { updatedAt: [row.updatedAt] },
        });
      } else if (row.status === 'RECORDED' && !row.hasClaim) {
        out.push({
          invariant: this.id,
          severity: this.severity,
          subjectType: 'x402_settlement',
          subjectId: row.txHash,
          evidence: { userId: row.userId, status: row.status, amountRaw: row.amountRaw, hasClaim: false },
          core: { status: row.status, hasClaim: false },
          suggestedRepair: null,
          inFlight: { updatedAt: [row.updatedAt] },
        });
      }
    }
    return out;
  },
};

/** (i) A non-REFUND/BACKFILL claim with neither a matching event nor an x402 settlement. */
export const claimOrphaned: Invariant = {
  id: 'CLAIM_ORPHANED',
  severity: 'HIGH',
  async find(db) {
    return (await db.orphanedClaims())
      .filter((c) => c.channel !== 'REFUND' && c.channel !== 'BACKFILL' && !c.hasEvent && !c.hasX402Settlement)
      .map((c) => ({
        invariant: this.id,
        severity: this.severity,
        subjectType: 'payment_event' as const,
        subjectId: c.id,
        evidence: { userId: c.userId, txHash: c.txHash, channel: c.channel, amountRaw: c.amountRaw },
        core: { txHash: c.txHash, channel: c.channel },
        suggestedRepair: null,
      }));
  },
};

export const PAYMENT_INVARIANTS: readonly Invariant[] = [
  paymentClaimsSumMismatch,
  paymentEventWithoutClaim,
  paymentEventWithoutSubscription,
  subscriptionWithoutPayment,
  paymentWithoutReceipt,
  allowanceChargeMismatch,
  allowanceReservationStale,
  x402SettlementUnrecorded,
  claimOrphaned,
];
