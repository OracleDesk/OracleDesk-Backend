import { randomBytes } from 'node:crypto';
import { Account, MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import {
  PaymentEventStatus,
  PaymentEventType,
  PaymentIntentStatus,
  Prisma,
  SettlementCurrency,
  SubscriptionType,
} from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { CONTRACTS, PAYMENTS_RECIPIENT } from '../config/contracts';
import { AppError } from '../middlewares/error.middleware';
import { logger } from '../lib/logger';
import { decimalToBigint, toDisplayUsdc } from '../lib/amounts';
import { ledgerCloseDate } from '../lib/time';
import {
  withAdvisoryLocksWait,
} from '../lib/advisory-lock';
import {
  paymentClaimLockKey,
  preauthorizeSpending,
  settleVerifiedTransfer,
  userPaymentLockKey,
} from './subscription.service';
import { currentPrice } from './pricing';
import { evaluateTransfer, getTxFacts, TxFacts, verifyUsdcTransfer, VerifiedTransfer } from './payment-verification.service';

export interface PaymentIntentView {
  instructions: { recipient: string; amountRaw: string; memo: { type: 'text'; value: string }; muxedRecipient: string | null; preferred: 'memo' | 'muxed' };
  id: string;
  status: PaymentIntentStatus;
  type: SubscriptionType;
  amountRaw: string;
  currency: SettlementCurrency;
  recipient: string;
  token: string;
  memo: string;
  nonce: string;
  txHash: string | null;
  subscriptionId: string | null;
  paymentEventId: string | null;
  overpaymentRaw: string | null;
  underpaymentRaw: string | null;
  latePayment: boolean;
  refundRequired: boolean;
  attempts: number;
  expiresAt: Date;
  confirmedAt: Date | null;
  createdAt: Date;
  priceScheduleVersion: number | null;
}

function view(intent: any): PaymentIntentView {
  return {
    ...intent,
    amountRaw: intent.amountRaw.toString(),
    instructions: {
      recipient: intent.recipient,
      amountRaw: intent.amountRaw.toString(),
      memo: { type: 'text', value: intent.memo },
      muxedRecipient: intent.muxedRecipient ?? null,
      preferred: intent.muxedRecipient ? 'muxed' : 'memo',
    },
    overpaymentRaw: intent.overpaymentRaw?.toString() ?? null,
    underpaymentRaw: intent.underpaymentRaw?.toString() ?? null,
  };
}

function retryDelayMs(attempts: number): number {
  const base = config.PAYMENT_INTENT_RETRY_BASE_MS;
  return Math.min(config.PAYMENT_INTENT_RETRY_MAX_MS, base * 2 ** Math.min(attempts, 10));
}

/** Creates a server-priced daily-pass intent (#52). */
export async function createPaymentIntent(userId: string, walletAddress: string): Promise<{
  intent: PaymentIntentView;
  allowance: Awaited<ReturnType<typeof preauthorizeSpending>>;
}> {
  const now = new Date();
  const open = await prisma.paymentIntent.count({
    where: {
      userId,
      status: { in: [PaymentIntentStatus.OPEN, PaymentIntentStatus.PENDING_PAYMENT] },
      expiresAt: { gt: now },
    },
  });
  if (open >= config.PAYMENT_INTENT_MAX_OPEN) {
    throw new AppError(429, 'TOO_MANY_PAYMENT_INTENTS', 'Too many open payment intents; submit or let them expire first');
  }

  const nonce = randomBytes(16).toString('hex');
  const memo = `od-${nonce.slice(0, 24)}`;
  const quote = await currentPrice(now);
  const allowance = await preauthorizeSpending(userId, 'DAILY_PASS', quote.dailyPassPriceRaw, now);
  const intent = await prisma.paymentIntent.create({
    data: {
      userId,
      walletAddress,
      type: SubscriptionType.DAILY_PASS,
      amountRaw: quote.dailyPassPriceRaw.toString(),
      priceScheduleVersion: quote.version,
      currency: SettlementCurrency.USDC,
      recipient: PAYMENTS_RECIPIENT,
      ...(config.PAYMENT_INTENT_MUXED_ENABLED && StrKey.isValidEd25519PublicKey(PAYMENTS_RECIPIENT)
        ? (() => {
            const muxedId = (BigInt(`0x${randomBytes(8).toString('hex')}`) | (1n << 63n)).toString();
            return { muxedId, muxedRecipient: new MuxedAccount(new Account(PAYMENTS_RECIPIENT, '0'), muxedId).accountId() };
          })()
        : {}),
      token: CONTRACTS.usdc,
      memo,
      nonce,
      expiresAt: new Date(now.getTime() + config.PAYMENT_INTENT_TTL_SECONDS * 1000),
    },
  });
  return { intent: view(intent), allowance };
}

export async function getPaymentIntent(userId: string, id: string): Promise<PaymentIntentView> {
  const intent = await prisma.paymentIntent.findUnique({ where: { id } });
  if (!intent || intent.userId !== userId) {
    throw new AppError(404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found');
  }
  return view(intent);
}

async function existingHashReplay(
  tx: Prisma.TransactionClient,
  txHash: string,
  intent: { id: string; userId: string },
): Promise<boolean> {
  const event = await tx.paymentEvent.findUnique({ where: { txHash } });
  if (!event) return false;
  if (event.userId === intent.userId && event.paymentIntentId === intent.id) return true;
  throw new AppError(409, 'PAYMENT_ALREADY_USED', 'This payment has already been used');
}

async function recordUnappliedPayment(
  tx: Prisma.TransactionClient,
  params: {
    intent: { id: string; userId: string };
    transfer: VerifiedTransfer;
    reason: 'UNDERPAYMENT' | 'LATE_PAYMENT';
    underpaymentRaw?: bigint;
    latePayment?: boolean;
  },
): Promise<string> {
  const { intent, transfer } = params;
  const event = await tx.paymentEvent.create({
    data: {
      userId: intent.userId,
      txHash: transfer.txHash.toLowerCase(),
      type: PaymentEventType.DAILY_PASS,
      amount: toDisplayUsdc(transfer.amount),
      amountRaw: transfer.amount.toString(),
      fromAddress: transfer.from,
      currency: SettlementCurrency.USDC,
      status: PaymentEventStatus.CONFIRMED,
      ledger: transfer.ledger,
      ledgerCloseTime: ledgerCloseDate(transfer.createdAt),
      paymentIntentId: intent.id,
      confirmedAt: new Date(),
      metadata: {
        paymentIntentId: intent.id,
        reason: params.reason,
        underpaymentRaw: params.underpaymentRaw?.toString() ?? null,
        latePayment: params.latePayment ?? false,
        noCoverage: true,
      } as any,
    },
  });
  return event.id;
}

export type SubmitIntentResult =
  | { status: 'CONFIRMED'; intent: PaymentIntentView }
  | { status: 'PENDING_PAYMENT'; intent: PaymentIntentView }
  | { status: 'REFUND_REQUIRED'; intent: PaymentIntentView };

/**
 * Attaches a transaction hash to an intent and verifies/settles it. The same
 * path is used by the client and the background confirmer, so retries are
 * idempotent and a pending tx can be completed without another client action.
 */
export async function submitPaymentIntent(params: {
  userId: string;
  walletAddress: string;
  id: string;
  txHash: string;
}): Promise<SubmitIntentResult> {
  const { userId, walletAddress, id } = params;
  const txHash = params.txHash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txHash)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'txHash must be a 64-character lowercase hex Stellar transaction hash');
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // Phase A (unlocked, #305): read the intent to learn expected terms and
    // fetch immutable chain facts before acquiring advisory locks.
    const initial = await prisma.paymentIntent.findUnique({ where: { id } });
    if (!initial || initial.userId !== userId) {
      throw new AppError(404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found');
    }
    if (initial.status === PaymentIntentStatus.CONFIRMED) {
      return { status: 'CONFIRMED', intent: view(initial) };
    }
    if (initial.status === PaymentIntentStatus.REFUND_REQUIRED) {
      return { status: 'REFUND_REQUIRED', intent: view(initial) };
    }
    if (initial.status === PaymentIntentStatus.FAILED || initial.status === PaymentIntentStatus.EXPIRED) {
      throw new AppError(409, 'PAYMENT_INTENT_CLOSED', 'This payment intent is no longer open');
    }
    if (initial.txHash && initial.txHash !== txHash) {
      throw new AppError(409, 'PAYMENT_INTENT_TX_MISMATCH', 'A different transaction is already attached to this intent');
    }

    const expectedSnapshot = {
      token: initial.token,
      recipient: initial.recipient,
      memo: initial.memo,
      amountRaw: initial.amountRaw.toString(),
    };

    type PhaseAOutcome =
      | { kind: 'NOT_FOUND' }
      | { kind: 'FAILED'; facts: TxFacts }
      | { kind: 'SUCCESS'; facts: TxFacts };

    let phaseA: PhaseAOutcome;
    try {
      const facts = await getTxFacts(txHash, { notBefore: Math.floor(initial.createdAt.getTime() / 1000), userId });
      phaseA = facts.status === 'FAILED' ? { kind: 'FAILED', facts } : { kind: 'SUCCESS', facts };
    } catch (err) {
      if (err instanceof AppError && err.code === 'PAYMENT_NOT_FOUND') {
        phaseA = { kind: 'NOT_FOUND' };
      } else {
        throw err;
      }
    }

    type LockedOutcome =
      | { kind: 'RESULT'; result: SubmitIntentResult }
      | { kind: 'RESTART' }
      | { kind: 'THROW_FAILED' };

    // Phase B (locked, DB-only): re-check every intent invariant and settle
    // against the already-fetched immutable facts.
    const claim = await withAdvisoryLocksWait<LockedOutcome>(
      [paymentClaimLockKey(txHash), userPaymentLockKey(userId)],
      async (tx) => {
        const intent = await tx.paymentIntent.findUnique({ where: { id } });
        if (!intent || intent.userId !== userId) {
          throw new AppError(404, 'PAYMENT_INTENT_NOT_FOUND', 'Payment intent not found');
        }
        if (intent.status === PaymentIntentStatus.CONFIRMED) {
          return { kind: 'RESULT' as const, result: { status: 'CONFIRMED' as const, intent: view(intent) } };
        }
        if (intent.status === PaymentIntentStatus.REFUND_REQUIRED) {
          return { kind: 'RESULT' as const, result: { status: 'REFUND_REQUIRED' as const, intent: view(intent) } };
        }
        if (intent.status === PaymentIntentStatus.FAILED || intent.status === PaymentIntentStatus.EXPIRED) {
          throw new AppError(409, 'PAYMENT_INTENT_CLOSED', 'This payment intent is no longer open');
        }
        if (intent.txHash && intent.txHash !== txHash) {
          throw new AppError(409, 'PAYMENT_INTENT_TX_MISMATCH', 'A different transaction is already attached to this intent');
        }
        if (await existingHashReplay(tx, txHash, intent)) {
          const settled = await tx.paymentIntent.findUnique({ where: { id } });
          return { kind: 'RESULT' as const, result: { status: 'CONFIRMED' as const, intent: view(settled) } };
        }

        if (
          intent.token !== expectedSnapshot.token ||
          intent.recipient !== expectedSnapshot.recipient ||
          intent.memo !== expectedSnapshot.memo ||
          intent.amountRaw.toString() !== expectedSnapshot.amountRaw
        ) {
          return { kind: 'RESTART' as const };
        }

        const now = new Date();

        if (phaseA.kind === 'NOT_FOUND') {
          const attempts = intent.attempts + 1;
          const pending = await tx.paymentIntent.update({
            where: { id },
            data: {
              status: PaymentIntentStatus.PENDING_PAYMENT,
              txHash,
              submittedAt: intent.submittedAt ?? now,
              attempts: { increment: 1 },
              nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts)),
              failureCode: 'PAYMENT_NOT_FOUND',
            },
          });
          return { kind: 'RESULT' as const, result: { status: 'PENDING_PAYMENT' as const, intent: view(pending) } };
        }

        if (phaseA.kind === 'FAILED') {
          await tx.paymentIntent.update({
            where: { id },
            data: { status: PaymentIntentStatus.FAILED, txHash, failureCode: 'PAYMENT_FAILED', nextAttemptAt: null },
          });
          return { kind: 'THROW_FAILED' as const };
        }

        const requiredRaw = decimalToBigint(intent.amountRaw);
        // Pure evaluation against immutable facts (no RPC I/O inside the lock).
        const transfer: VerifiedTransfer = evaluateTransfer(phaseA.facts, {
          txHash,
          token: intent.token,
          from: walletAddress,
          to: intent.recipient,
          // Read the actual amount so underpayments can be recorded and routed
          // to manual review instead of vanishing behind a 402.
          minAmount: 0n,
          memo: { type: 'text', value: intent.memo },
        });

        const closeAt = ledgerCloseDate(transfer.createdAt) ?? now;
        const late = closeAt.getTime() > intent.expiresAt.getTime();
        const underpaymentRaw = transfer.amount < requiredRaw ? requiredRaw - transfer.amount : 0n;
        const overpaymentRaw = transfer.amount > requiredRaw ? transfer.amount - requiredRaw : 0n;

        if (late || underpaymentRaw > 0n) {
          const eventId = await recordUnappliedPayment(tx, {
            intent,
            transfer,
            reason: late ? 'LATE_PAYMENT' : 'UNDERPAYMENT',
            underpaymentRaw,
            latePayment: late,
          });
          const updated = await tx.paymentIntent.update({
            where: { id },
            data: {
              status: PaymentIntentStatus.REFUND_REQUIRED,
              txHash,
              paymentEventId: eventId,
              underpaymentRaw: underpaymentRaw > 0n ? underpaymentRaw.toString() : null,
              overpaymentRaw: overpaymentRaw > 0n ? overpaymentRaw.toString() : null,
              latePayment: late,
              refundRequired: true,
              expiredAt: late ? intent.expiresAt : null,
              confirmedAt: null,
              nextAttemptAt: null,
              failureCode: late ? 'LATE_PAYMENT' : 'UNDERPAYMENT',
            },
          });
          return { kind: 'RESULT' as const, result: { status: 'REFUND_REQUIRED' as const, intent: view(updated) } };
        }

        const settlement = await settleVerifiedTransfer(tx, {
          userId,
          type: 'DAILY_PASS',
          transfer,
          paymentIntentId: intent.id,
          priceScheduleVersion: intent.priceScheduleVersion,
        });
        const updated = await tx.paymentIntent.update({
          where: { id },
          data: {
            status: PaymentIntentStatus.CONFIRMED,
            txHash,
            subscriptionId: settlement.subscription.id,
            paymentEventId: settlement.paymentEventId,
            overpaymentRaw: overpaymentRaw > 0n ? overpaymentRaw.toString() : null,
            underpaymentRaw: null,
            latePayment: false,
            refundRequired: false,
            confirmedAt: new Date(),
            nextAttemptAt: null,
            failureCode: null,
          },
        });
        return { kind: 'RESULT' as const, result: { status: 'CONFIRMED' as const, intent: view(updated) } };
      },
      { waitMs: 30_000, timeoutMs: 60_000 },
    );

    if (!claim.acquired) {
      throw new AppError(409, 'PAYMENT_CLAIM_IN_PROGRESS', 'This payment is being processed; retry shortly');
    }
    if (claim.value.kind === 'RESTART') {
      continue;
    }
    if (claim.value.kind === 'THROW_FAILED') {
      throw new AppError(402, 'PAYMENT_FAILED', 'The payment transaction failed on-chain');
    }
    logger.info({ intentId: id, status: claim.value.result.status, txHash }, 'Payment intent submission processed');
    return claim.value.result;
  }

  throw new AppError(409, 'PAYMENT_CLAIM_IN_PROGRESS', 'Payment intent changed during verification; retry shortly');
}

/**
 * Bounded background sweep: retries pending transactions with backoff and
 * expires intents that never received a transaction. Every state transition is
 * conditional/idempotent; the advisory lock in submitPaymentIntent prevents
 * double settlement.
 */
export async function confirmPendingPaymentIntents(now = new Date()): Promise<{ checked: number; expired: number }> {
  const staleBefore = new Date(now.getTime() - config.PAYMENT_INTENT_LATE_GRACE_SECONDS * 1000);
  const expired = await prisma.paymentIntent.updateMany({
    where: {
      status: { in: [PaymentIntentStatus.OPEN, PaymentIntentStatus.PENDING_PAYMENT] },
      txHash: null,
      expiresAt: { lt: staleBefore },
    },
    data: { status: PaymentIntentStatus.EXPIRED, expiredAt: now, nextAttemptAt: null, failureCode: 'EXPIRED' },
  });

  const pending = await prisma.paymentIntent.findMany({
    where: {
      status: PaymentIntentStatus.PENDING_PAYMENT,
      txHash: { not: null },
      nextAttemptAt: { lte: now },
      attempts: { lt: config.PAYMENT_INTENT_MAX_ATTEMPTS },
      expiresAt: { gt: staleBefore },
    },
    orderBy: { nextAttemptAt: 'asc' },
    take: config.PAYMENT_INTENT_CONFIRM_BATCH,
  });

  let checked = 0;
  for (const intent of pending) {
    if (!intent.txHash) continue;
    checked++;
    try {
      await submitPaymentIntent({
        userId: intent.userId,
        walletAddress: intent.walletAddress,
        id: intent.id,
        txHash: intent.txHash,
      });
    } catch (err) {
      if (err instanceof AppError && err.code === 'PAYMENT_BEYOND_RETENTION') {
        await prisma.paymentIntent.updateMany({
          where: { id: intent.id, status: PaymentIntentStatus.PENDING_PAYMENT },
          data: { status: PaymentIntentStatus.EXPIRED, expiredAt: now, nextAttemptAt: null, failureCode: 'BEYOND_RETENTION' },
        });
        continue;
      }
      logger.warn({ err, intentId: intent.id }, 'Payment intent confirmation failed; will retry');
    }
  }

  const abandoned = await prisma.paymentIntent.updateMany({
    where: {
      status: PaymentIntentStatus.PENDING_PAYMENT,
      failureCode: null,
      expiresAt: { lt: staleBefore },
      attempts: { gte: config.PAYMENT_INTENT_MAX_ATTEMPTS },
    },
    data: { status: PaymentIntentStatus.EXPIRED, expiredAt: now, nextAttemptAt: null, failureCode: 'NOT_CONFIRMED' },
  });

  if (checked > 0 || expired.count > 0 || abandoned.count > 0) {
    logger.info(
      { checked, expired: expired.count, abandoned: abandoned.count },
      'Payment intent sweep completed',
    );
  }
  return { checked, expired: expired.count + abandoned.count };
}
