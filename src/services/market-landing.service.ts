import type { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';

export const IN_FLIGHT_OUTBOX = ['BUILT', 'SIGNED', 'SUBMITTED', 'PENDING'] as const;
export type LandingState = 'LANDED' | 'IN_FLIGHT' | 'AMBIGUOUS' | 'NEVER_SUBMITTED' | 'CANCELLED';

export async function classifyMarketLanding(
  marketId: string,
  now = new Date(),
  db: PrismaClient | any = prisma,
): Promise<{ state: LandingState; since: Date }> {
  const market = await db.market.findUnique({
    where: { id: marketId },
    select: {
      onChainMarketId: true, status: true, createdAt: true,
      creationAttempt: { select: { status: true, txHash: true, claimLeaseExpiresAt: true, updatedAt: true } },
    },
  });
  if (!market || market.status === 'CANCELLED') return { state: 'CANCELLED', since: now };
  if (market.onChainMarketId != null) return { state: 'LANDED', since: now };
  const pending = await db.chainTransaction.count({
    where: { kind: 'market.create', refId: marketId, status: { in: [...IN_FLIGHT_OUTBOX] } },
  });
  if (pending > 0) return { state: 'IN_FLIGHT', since: market.createdAt };
  const attempt = market.creationAttempt;
  if (attempt?.status === 'SUBMITTED' || attempt?.status === 'UNKNOWN' || attempt?.status === 'EXPIRED' || attempt?.txHash) {
    return { state: 'AMBIGUOUS', since: attempt.updatedAt };
  }
  if (attempt?.status === 'CLAIMED' && attempt.claimLeaseExpiresAt && attempt.claimLeaseExpiresAt.getTime() > now.getTime() - 60_000) {
    return { state: 'IN_FLIGHT', since: market.createdAt };
  }
  return { state: 'NEVER_SUBMITTED', since: attempt?.updatedAt ?? market.createdAt };
}

export async function reviveTracePublicationsForMarket(marketId: string, tx: any): Promise<number> {
  const result = await tx.tracePublication.updateMany({
    where: { status: 'FAILED', lastError: { in: ['MARKET_NEVER_LANDED', 'ENTRY_TRACE_UNPUBLISHABLE'] }, trace: { marketId } },
    data: { status: 'AWAITING_MARKET', nextAttemptAt: new Date(), lastError: null, marketWaitSince: null, failedAt: null },
  });
  return result.count;
}
