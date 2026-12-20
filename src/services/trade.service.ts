import { prisma } from '../lib/prisma';
import { writeAgentLog } from '../lib/agent-log';
import { logger } from '../lib/logger';
import { AppError } from '../middlewares/error.middleware';
import { AgentPausedError } from './agent-controls.service';
import type { KellyResult, TradePayload, KellyInput } from '../types';
import { agentBuy, agentBuyTraced, commitTrace, getOnChainMarket, Outcomes, quoteBuy, wouldTripBreaker, ExpiredError } from './chain.service';
import { boundsColumns, buyWithinLimit, deadlinePassed } from './trade-bounds';
import { ChainPendingError, TransactionError } from './stellar/errors';

/** Collateral in base units: amountRaw when the trader sized in base units (#76), else the display amount. */
const collateralOf = (payload: TradePayload): bigint => payload.amountRaw ?? usdcFromNumber(payload.amount);
import { isPermanentFailure } from './stellar/failures';
import { registerHandler, type ChainTransactionRow, type CompletionContext, type CompletionOutcome } from './stellar/outbox';
import { Prisma } from '@prisma/client';
import { enqueueTracePublication, publishDecisionTraceInline } from './trace-publish.service';
import { markTraceExecuted, retractTrace } from './trace-execution.service';
import { attachTracePredicatesToPosition } from './hedge-predicate.service';
import {
  classifyLiquidityBucket,
  markExecutionReportOutcome,
  recordExecutionQuoteAttempt,
} from './execution-quality.service';
import { priceYesBps } from '../generated/fpmm';
import { tradeTraceAction } from '../lib/trace-actions';
import {
  bigintToDecimalString,
  decimalToBigint,
  mulDivCeil,
  priceBpsFromRaw,
  priceToBps,
  toDisplayUsdc,
  usdcFromNumber,
} from '../lib/amounts';
import { config } from '../config';
import { supports } from './stellar/capabilities';
import { prepareDocument } from './ipfs.service';
import { newTraceSalt, persistableSalt, revealableSalt, traceCommitment } from '../lib/trace-commitment';
import { agentSigner } from './stellar/clients';
import { TREASURY_CAP_ERRORS } from './treasury-budget.service';
import { ChainError } from './stellar/errors';
import { checkFillDiscrepancies, resolveAgentTradeFill, type AgentTradeFill } from './agent-fill.service';
import { decisionHashBuy } from '../lib/decision-hash';
import { timeoutFor } from './stellar/timebounds';
import { planTradeBacking } from './trace-policy.service';
import { placeControlHold, releaseControlHold } from './agent-controls.service';

// ─── Risk constants ───
const MAX_CORRELATED_EXPOSURE  = 0.05;   // 5% total correlated exposure
const MIN_EDGE_THRESHOLD       = 0.08;   // 8 percentage points minimum edge
const MIN_LIQUIDITY_USD        = 500;    // $500 minimum market liquidity
const AGENT_SLIPPAGE_BPS       = 100n;   // min_shares_out = quote − 1%
type TradeDb = Pick<Prisma.TransactionClient, 'trade' | 'position' | 'reasoningTrace' | 'positionPredicate'>;

/**
 * A bounded order (#245) whose limit or deadline can no longer be met, or
 * whose fresh average price has eaten the conservative edge (#225): skipped,
 * never sent.
 */
export class TradeBoundError extends AppError {
  constructor(
    code: 'LIMIT_PRICE_UNREACHABLE' | 'TRADE_DEADLINE_PASSED' | 'EDGE_CONSUMED' | 'BREAKER_WOULD_TRIP' | 'TRACE_BOUND_STALE',
    message: string,
    details: Record<string, unknown>,
  ) {
    super(409, code, message, details);
    this.name = 'TradeBoundError';
  }
}

export { calculateKellySize } from './kelly';

/**
 * Applies a confirmed buy exactly once (#35): Trade → EXECUTED guarded on
 * PENDING, Position created under its unique tradeId (a P2002 means a
 * previous run already created it). Shared by the trade.buy completion
 * handler (inline and crash recovery) and executeTrade's direct path.
 */
export async function applyBuySuccess(
  tradeId: string,
  fill: {
    sharesOut: bigint;
    collateralIn: bigint;
    feeRaw: bigint;
    txHash: string | null;
    innerTxHash: string | null;
    traceId?: string | null;
    reserveYes?: bigint;
    reserveNo?: bigint;
    ledger?: number | null;
    mismatch?: Record<string, unknown> | null;
  },
  db: TradeDb = prisma,
): Promise<void> {
  const trade = await db.trade.findUnique({
    where: { id: tradeId },
    select: { id: true, marketId: true, direction: true, amount: true, traceId: true },
  });
  if (!trade) return;
  // The buy applied, so the trace now describes a real position (#448).
  if (trade.traceId) await markTraceExecuted(db, trade.traceId);

  const fillPriceBps = priceBpsFromRaw(fill.collateralIn, fill.sharesOut);
  const effectivePrice = fillPriceBps === null ? 0 : fillPriceBps / 10_000;

  await db.trade.updateMany({
    where: { id: tradeId, status: { in: ['PENDING'] } },
    data: {
      status: 'EXECUTED',
      txHash: fill.txHash,
      innerTxHash: fill.innerTxHash ?? fill.txHash,
      executedAt: new Date(),
      collateralRaw: bigintToDecimalString(fill.collateralIn),
      sharesRaw: bigintToDecimalString(fill.sharesOut),
      feeRaw: bigintToDecimalString(fill.feeRaw),
      ...(fill.reserveYes != null ? { reserveYesRaw: bigintToDecimalString(fill.reserveYes) } : {}),
      ...(fill.reserveNo != null ? { reserveNoRaw: bigintToDecimalString(fill.reserveNo) } : {}),
      ...(fill.ledger != null ? { fillLedger: fill.ledger } : {}),
      ...(fill.mismatch != null ? { fillMismatch: fill.mismatch as Prisma.InputJsonValue } : {}),
      ...(fillPriceBps === null ? {} : { fillPriceBps }),
    },
  });
  const existingPos = await db.position.findUnique({ where: { tradeId: trade.id }, select: { id: true } });
  if (existingPos) return;
  try {
    const position = await db.position.create({
      data: {
        marketId: trade.marketId,
        tradeId: trade.id,
        traceId: trade.traceId,
        direction: trade.direction,
        status: 'OPEN',
        entryPrice: effectivePrice,
        currentPrice: effectivePrice,
        size: toDisplayUsdc(fill.collateralIn),
        pnl: 0,
        sharesRaw: bigintToDecimalString(fill.sharesOut),
        entryPriceBps: fillPriceBps,
        costBasisRaw: bigintToDecimalString(fill.collateralIn),
        feesPaidRaw: bigintToDecimalString(fill.feeRaw),
        entryTraceId: fill.traceId ?? null,
      },
    });
    if (trade.traceId) {
      await attachTracePredicatesToPosition(position.id, trade.traceId, db).catch((err) => {
        logger.warn({ err, positionId: position.id, traceId: trade.traceId }, 'Failed to attach trace predicates to position');
      });
    }
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    if (fill.traceId) {
      await db.position.updateMany({ where: { tradeId, entryTraceId: null }, data: { entryTraceId: fill.traceId } });
    }
  }
}

/**
 * Completion handler for `trade.buy` outbox rows (#35, #290): runs inside the
 * outbox completion transaction using `ctx.tx` (never global `prisma`).
 */
export async function handleTradeBuyOutcome(
  row: ChainTransactionRow,
  outcome: CompletionOutcome,
  ctx: CompletionContext,
): Promise<void> {
  const tradeId = row.refId;
  if (!tradeId) return;

  if (outcome.status !== 'SUCCESS') {
    const errText = outcome.error ?? outcome.status;
    // EXPIRED rows the worker resolves were abandoned mid-rebuild or after a
    // crash: the envelope never landed, so the trade definitively failed.
    await ctx.tx.trade.updateMany({
      where: { id: tradeId, status: 'PENDING' },
      data: {
        status: 'FAILED',
        errorMessage: errText,
      },
    });
    // Definitive non-execution: the trace describes an order that never happened (#448).
    const failed = await ctx.tx.trade.findUnique({ where: { id: tradeId }, select: { status: true, traceId: true } });
    if (failed?.traceId && failed.status === 'FAILED') await retractTrace(ctx.tx, failed.traceId, `trade ${outcome.status}`);
    const isSlippage = /SlippageExceeded/i.test(errText);
    await markExecutionReportOutcome({
      tradeId,
      status: isSlippage ? 'SLIPPAGE_EXCEEDED' : 'FAILED',
      failureCode: isSlippage ? 'SlippageExceeded' : outcome.status,
    });
    return;
  }

  const args = (row.args ?? {}) as {
  market_id?: string;
  collateral_in?: string;
  feeRaw?: string;
  traceId?: string;
  };
  const trade = await ctx.tx.trade.findUnique({
  where: { id: tradeId },
  select: { direction: true, market: { select: { onChainMarketId: true } } },
  });
  const eventFill = await resolveAgentTradeFill({
  confirmedTx: outcome.confirmedTx,
  txHashes: [outcome.txHash, row.landedHash, row.hash],
  onChainMarketId: trade?.market.onChainMarketId ?? (args.market_id ? BigInt(args.market_id) : undefined),
  isBuy: true,
  outcome: trade?.direction === 'NO' ? 'No' : 'Yes',
  });
  const simulatedShares = outcome.value !== undefined
  ? BigInt(String(outcome.value))
  : BigInt(String(row.simulated ?? '0'));
  const requestedCollateral = BigInt(args.collateral_in ?? '0');
  const fillMismatch = eventFill
  ? await checkFillDiscrepancies(eventFill, {
      simulatedShares,
      requestedCollateral,
      refId: tradeId,
      marketId: args.market_id ?? null,
      kind: 'buy',
    })
  : null;
  await applyBuySuccess(tradeId, {
  sharesOut: eventFill?.shares ?? simulatedShares,
  collateralIn: eventFill?.collateral ?? requestedCollateral,
    feeRaw: eventFill ? eventFill.fee : BigInt(args.feeRaw ?? '0'),
    txHash: outcome.txHash ?? row.landedHash ?? null,
    innerTxHash: row.hash,
    traceId: args.traceId ?? null,
  reserveYes: eventFill?.reserveYes,
  reserveNo: eventFill?.reserveNo,
  ledger: eventFill?.ledger,
  mismatch: fillMismatch,
  }, ctx.tx);
}

registerHandler('trade.buy', handleTradeBuyOutcome);

/**
 * Executes an agent trade through treasury.agent_buy (the treasury's caps apply).
 *
 * Steps:
 * 1. Validate risk limits (edge, liquidity, position size)
 * 2. Create a PENDING trade record in DB
 * 3. Build and submit the on-chain transaction
 * 4. On success: mark trade EXECUTED, create Position record
 * 5. On failure: mark trade FAILED — position is NEVER created
 *
 * Atomic DB update ensures position state is never corrupted by a
 * partial failure (e.g. TX submitted but DB write failed).
 */
export async function executeTrade(payload: TradePayload): Promise<{
  trade: any;
  position: any;
}> {
  const backing = await planTradeBacking('TRADER');
  if (backing === 'blocked') {
    await placeControlHold('TRADER', { source: 'trace_policy', reason: 'treasury trace policy is Required but deployed trace registry capability is unavailable' });
    throw new AppError(409, 'TRACE_POLICY_UNSATISFIABLE', 'Required trace backing is unavailable on the deployed contracts');
  }
  await releaseControlHold('TRADER', 'trace_policy', 'system', 'trace policy is satisfiable');
  // ── Step 1: Validate risk limits ──
  if (Math.abs(payload.edgeDetected) < MIN_EDGE_THRESHOLD) {
    throw new AppError(400, 'INSUFFICIENT_EDGE', 
      `Edge ${payload.edgeDetected} below minimum ${MIN_EDGE_THRESHOLD}`);
  }

  // Fetch market to check platform
  const market = await prisma.market.findUnique({
    where: { id: payload.marketId },
  });

  if (!market) {
    throw new AppError(404, 'MARKET_NOT_FOUND', 'Market not found');
  }

  if (market.status !== 'ACTIVE' || market.expiryTimestamp <= new Date()) {
    throw new AppError(409, 'MARKET_NOT_TRADABLE', 'This market is closed or no longer active');
  }
  if (market.onChainMarketId !== null) {
    const pendingResolution = await prisma.disputeReview.findFirst({
      where: { onChainMarketId: market.onChainMarketId, resolvedAs: null },
      select: { id: true },
    });
    if (pendingResolution) {
      throw new AppError(409, 'MARKET_RESOLUTION_PENDING', 'Trading is paused while this market resolution is proposed or disputed');
    }
  }

  // Check existing exposure for this market
  const existingPosition = await prisma.position.findFirst({
    where: { marketId: payload.marketId, status: 'OPEN' },
  });
  if (existingPosition) {
    throw new AppError(409, 'POSITION_EXISTS', 'Open position already exists for this market');
  }

  // ── Step 2: Create PENDING trade record ──
  const trade = await prisma.trade.create({
    data: {
      marketId:      payload.marketId,
      traceId:       payload.traceId ?? null,
      direction:     payload.direction,
      status:        'PENDING',
      amount:        payload.amount,
      amountRaw:     bigintToDecimalString(collateralOf(payload)),
      priceBps:      priceToBps(payload.price),
      edgeBps:       Math.round(payload.edgeDetected * 10_000),
      price:         payload.price,
      edgeDetected:  payload.edgeDetected,
      kellyFraction: payload.kellyFraction,
      ...boundsColumns(payload.bounds),
    },
  });

  let decisionBacking: { traceId: bigint; minSharesOut: bigint; limitPriceBps: number; deadline: bigint; decisionHash: Buffer } | null = null;
  if (backing === 'traced') {
    if (market.onChainMarketId === null || !payload.traceId || !payload.tracePayload) {
      await prisma.trade.update({ where: { id: trade.id }, data: { status: 'CANCELLED', errorMessage: 'TRACE_POLICY_UNSATISFIABLE: trade has no on-chain market or decision trace' } });
      throw new AppError(409, 'TRACE_POLICY_UNSATISFIABLE', 'Decision trace data is unavailable for this trade');
    }
    const collateralIn = collateralOf(payload);
    const quote = await quoteBuy(market.onChainMarketId, payload.direction === 'YES' ? Outcomes.Yes : Outcomes.No, collateralIn);
    const minSharesOut = (quote * (10_000n - AGENT_SLIPPAGE_BPS)) / 10_000n;
    const deadline = payload.bounds?.deadline ?? BigInt(Math.floor(Date.now() / 1000) + config.TRADE_DECISION_TTL_SECONDS);
    const limitPriceBps = payload.bounds?.limitPriceBps ?? priceToBps(payload.price);
    const remaining = Number(deadline) - Math.floor(Date.now() / 1000);
    if (remaining < Math.ceil(config.TRACE_BACKING_WAIT_MS / 1000) + timeoutFor('trade')) {
      await prisma.trade.update({ where: { id: trade.id }, data: { status: 'CANCELLED', errorMessage: 'TRACE_BOUND_STALE: deadline cannot cover trace confirmation and trade submission' } });
      throw new TradeBoundError('TRACE_BOUND_STALE', 'Decision deadline cannot cover trace confirmation and trade submission', { remaining });
    }
    const decisionHash = decisionHashBuy({ marketId: market.onChainMarketId, outcome: payload.direction, collateral: collateralIn, bound: minSharesOut, limitPriceBps, deadline });
    if (config.CHAIN_EXECUTION_MODE === 'dry-run') {
      logger.info({ marketId: payload.marketId, decisionHash: decisionHash.toString('hex'), plannedBacking: 'traced' }, 'dry-run: simulating regular agent_buy for a trace-backed plan');
    } else {
      let trace: bigint | null;
      try {
        trace = await publishDecisionTraceInline({ traceId: payload.traceId, payload: payload.tracePayload, action: tradeTraceAction(payload.direction), marketId: market.onChainMarketId, decisionHash,
          frozen: { collateralIn, minSharesOut, limitPriceBps, deadline } });
      } catch (err) {
        await prisma.trade.update({ where: { id: trade.id }, data: { status: 'CANCELLED', errorMessage: `TRACE_NOT_CONFIRMED: ${String((err as Error)?.message ?? err).slice(0, 300)}` } });
        throw err;
      }
      if (trace === null) throw new AppError(409, 'TRACE_NOT_CONFIRMED', 'Decision trace did not produce a confirmed on-chain id');
      decisionBacking = { traceId: trace, minSharesOut, limitPriceBps, deadline, decisionHash };
    }
  }

  let commitRevealPlanned = false;
  if (!decisionBacking && config.TRACE_COMMIT_REVEAL_ENABLED && config.CHAIN_EXECUTION_MODE !== 'dry-run' &&
      payload.traceId && payload.tracePayload && market.onChainMarketId !== null &&
      supports('reasoningRegistry', 'commit_trace') && supports('reasoningRegistry', 'reveal_trace')) {
    try {
      const prepared = prepareDocument(payload.tracePayload, `oracledesk-trace-${payload.traceId}`);
      let journal = await prisma.traceCommit.findUnique({ where: { traceId: payload.traceId } });
      let salt: Buffer;
      let submitCommit = false;
      const alreadyOnChain = journal?.commitId !== null && journal?.commitId !== undefined;
      if (journal && (journal.status !== 'FAILED' || alreadyOnChain)) {
        if (journal.traceHash !== prepared.hash || !journal.salt || !journal.saltKid) {
          throw new Error('stored trace commitment is incomplete or does not match the prepared payload');
        }
        salt = revealableSalt(Buffer.from(journal.salt), journal.saltKid);
        const expected = traceCommitment(Buffer.from(prepared.hash, 'hex'), salt).toString('hex');
        if (expected !== journal.commitment.toLowerCase()) throw new Error('stored trace commitment does not match its encrypted salt');
        if (!alreadyOnChain && journal.status === 'PENDING_COMMIT') {
          const attempts = await prisma.chainTransaction.findMany({
            where: { kind: 'trace.commit', refId: payload.traceId },
            select: { id: true, status: true },
          });
          const priorSuccess = attempts.some((attempt) => attempt.status === 'SUCCESS');
          const priorInFlight = attempts.some((attempt) => ['BUILT', 'SIGNED', 'SUBMITTED', 'PENDING'].includes(attempt.status));
          submitCommit = !priorSuccess && !priorInFlight;
        }
      } else {
        salt = newTraceSalt();
        const encrypted = persistableSalt(salt, payload.traceId);
        const commitment = traceCommitment(Buffer.from(prepared.hash, 'hex'), salt).toString('hex');
        journal = await prisma.traceCommit.upsert({
          where: { traceId: payload.traceId },
          create: {
            traceId: payload.traceId,
            traceHash: prepared.hash,
            commitment,
            salt: encrypted.bytes,
            saltKid: encrypted.kid,
            status: 'PENDING_COMMIT',
          },
          update: {
            commitId: null,
            revealTraceId: null,
            revealDeadline: null,
            missedAt: null,
            outboxId: null,
            traceHash: prepared.hash,
            commitment,
            salt: encrypted.bytes,
            saltKid: encrypted.kid,
            status: 'PENDING_COMMIT',
          },
        });
        submitCommit = true;
      }
      await enqueueTracePublication({ traceId: payload.traceId, payload: payload.tracePayload,
        action: tradeTraceAction(payload.direction), mode: 'reveal' }, { processNow: false });
      commitRevealPlanned = true;
      if (submitCommit) {
        const action = { tag: 'Buy', values: undefined } as const;
        const call = commitTrace({ agent: agentSigner().publicKey, market_id: market.onChainMarketId, action,
          commitment: traceCommitment(Buffer.from(prepared.hash, 'hex'), salt), reveal_deadline_secs: BigInt(config.TRACE_REVEAL_DEADLINE_SECS) },
          undefined, { kind: 'trace.commit', refId: payload.traceId });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const completed = await Promise.race([
          call.then((value) => ({ kind: 'done' as const, value })).catch((error) => ({ kind: 'error' as const, error })),
          new Promise<{ kind: 'timeout' }>((resolve) => { timer = setTimeout(() => resolve({ kind: 'timeout' }), config.TRACE_COMMIT_WAIT_MS); }),
        ]);
        if (timer) clearTimeout(timer);
        if (completed.kind === 'done' && completed.value.mode === 'live') {
          await prisma.traceCommit.updateMany({
            where: { traceId: payload.traceId, status: { not: 'REVEALED' } },
            data: { commitId: completed.value.value, status: 'COMMITTED' },
          });
        } else if (completed.kind === 'error' && completed.error instanceof ChainPendingError) {
          await prisma.traceCommit.updateMany({
            where: { traceId: payload.traceId },
            data: { status: 'PENDING_COMMIT', outboxId: completed.error.outboxId ?? null },
          });
          logger.warn({ traceId: payload.traceId, outboxId: completed.error.outboxId }, 'Trace commit is pending confirmation; reveal remains queued');
        } else if (completed.kind === 'error' || (completed.kind === 'done' && completed.value.mode !== 'live')) {
          commitRevealPlanned = false;
          await prisma.traceCommit.updateMany({
            where: { traceId: payload.traceId, commitId: null },
            data: { status: 'FAILED' },
          });
          logger.warn({ traceId: payload.traceId, reason: completed.kind }, 'TRACE_COMMIT_SKIPPED; trade continues without commit/reveal');
        } else {
          logger.warn({ traceId: payload.traceId }, 'Trace commit confirmation timed out; reveal remains queued');
        }
      }
    } catch (err) {
      commitRevealPlanned = false;
      if (payload.traceId) {
        try {
          await prisma.traceCommit.updateMany({
            where: { traceId: payload.traceId, commitId: null },
            data: { status: 'FAILED' },
          });
        } catch (persistError) {
          logger.error({ traceId: payload.traceId, err: persistError }, 'Failed to record skipped trace commitment');
        }
      }
      logger.warn({ traceId: payload.traceId, err }, 'TRACE_COMMIT_SKIPPED; trade continues without commit/reveal');
    }
  }

  // ── Step 3: Attempt on-chain execution with safe rebuild on EXPIRED ──
  let txHash: string | null = null;
  let dryRun = false;
  let fill: (Pick<SubmittedTrade, 'sharesOut' | 'collateralIn' | 'feeRaw'> & { outboxId?: string }) | null = null;
  let rebuildAttempt = 0;
  let prevTxHash: string | null = null;

  while (true) {
    try {
      const submitted = await submitTradeTransaction(payload, market, trade.id, rebuildAttempt, decisionBacking ?? undefined);
      txHash = submitted.txHash;
      dryRun = submitted.dryRun;
      fill = submitted;
      break;
    } catch (err: any) {
      // Submitted but unconfirmed (#35): the outbox row owns resolution. The
      // trade stays PENDING; the trade.buy handler finishes it either way.
      if (err instanceof ChainPendingError) {
        await prisma.trade.update({
          where: { id: trade.id },
          data: { errorMessage: `awaiting confirmation ${err.txHash ?? ''}`.trim() },
        });
        await logAgentAction('TRADER', 'WARN', 'TRADE_PENDING_CONFIRMATION', payload.marketId, {
          tradeId: trade.id,
          txHash: err.txHash,
          outboxId: err.outboxId,
        });
        if (!decisionBacking && commitRevealPlanned && payload.traceId && payload.tracePayload) {
          await enqueueTracePublication({ traceId: payload.traceId, payload: payload.tracePayload,
            action: tradeTraceAction(payload.direction), mode: 'reveal' }).catch((publicationError) =>
            logger.warn({ traceId: payload.traceId, publicationError }, 'Committed trace reveal waits for trade recovery'));
        }
        return { trade: { ...trade, status: 'PENDING' }, position: null };
      }

      // A paused agent is not a failed trade: nothing was sent (#79).
      if (err instanceof AgentPausedError) {
        await prisma.trade.update({
          where: { id: trade.id },
          data:  { status: 'CANCELLED', errorMessage: `${err.code}: ${err.message}` },
        });
        await logAgentAction('TRADER', 'INFO', 'TRADE_SKIPPED_PAUSED', payload.marketId, { tradeId: trade.id });
        throw err;
      }

      // #245: the decision's limit price or deadline can no longer be met. Nothing
      // was sent; the trader re-decides on the next cycle with a fresh quote.
      if (err instanceof TradeBoundError) {
        await prisma.trade.update({
          where: { id: trade.id },
          data:  { status: 'CANCELLED', errorMessage: err.code === 'EDGE_CONSUMED' ? err.message : `${err.code}: ${err.message}` },
        });
        await logAgentAction('TRADER', 'WARN', err.code, payload.marketId, { tradeId: trade.id, ...(err.details as object) });
        throw err;
      }

      // Safe rebuild if expired and within MAX_REBUILD_COUNT
      const isExpired = err instanceof ExpiredError || err?.code === 'CHAIN_TX_EXPIRED' || /expired/i.test(err?.message ?? '');
      if (isExpired && rebuildAttempt < config.MAX_REBUILD_COUNT) {
        rebuildAttempt++;
        prevTxHash = err?.txHash ?? txHash;
        logger.info(
          { marketId: payload.marketId, tradeId: trade.id, rebuildAttempt, prevTxHash },
          'Trade transaction expired; re-quoting and checking edge before rebuild',
        );

        // Re-quote market to verify edge
        const outcome = payload.direction === 'YES' ? Outcomes.Yes : Outcomes.No;
        const collateralIn = collateralOf(payload);
        const freshQuoted = await quoteBuy(market.onChainMarketId!, outcome, collateralIn);
        const freshPrice = Math.min(1, Number(collateralIn) / Number(freshQuoted));
        const freshEdge = Math.abs(payload.price - freshPrice);

        if (freshEdge < MIN_EDGE_THRESHOLD) {
          logger.warn(
            { marketId: payload.marketId, freshEdge, threshold: MIN_EDGE_THRESHOLD },
            'Fresh price removes edge; aborting rebuild',
          );
          await prisma.trade.update({
            where: { id: trade.id },
            data:  { status: 'CANCELLED', errorMessage: `EDGE_DEGRADED: fresh edge ${freshEdge} below minimum ${MIN_EDGE_THRESHOLD}` },
          });
          await logAgentAction('TRADER', 'WARN', 'TRADE_REBUILD_EDGE_LOST', payload.marketId, {
            tradeId: trade.id,
            freshEdge,
            rebuildAttempt,
          });
          throw new AppError(400, 'INSUFFICIENT_EDGE', `Edge degraded on re-quote (${freshEdge} < ${MIN_EDGE_THRESHOLD})`);
        }

        // Edge holds; resubmit linked to old attempt
        await logAgentAction('TRADER', 'INFO', 'TRADE_REBUILD_ATTEMPT', payload.marketId, {
          tradeId: trade.id,
          rebuildAttempt,
          prevTxHash,
        });
        continue;
      }

      // #40: only a permanent classification marks the trade FAILED. A retryable
      // failure that exhausted its attempts, and an ambiguous outcome (the
      // transaction may have been applied), are left PENDING for a later retry or
      // reconciliation instead of being recorded as a definite failure.
      const failure = err instanceof TransactionError
        ? (err.details as { failureClass?: string } | undefined)?.failureClass
        : null;
      const permanent = failure ? isPermanentFailure(failure as any) : !(err instanceof TransactionError);

      // The treasury refused the spend on a cap (#76): the budget estimate and
      // the chain disagreed. Logged with the snapshot the size came from.
      const contractError = err instanceof ChainError ? err.contractError : null;
      if (contractError && TREASURY_CAP_ERRORS.has(contractError)) {
        await logAgentAction('TRADER', 'WARN', 'TREASURY_CAP_REJECTED', payload.marketId, {
          tradeId: trade.id,
          contractError,
          amountRaw: collateralOf(payload).toString(),
          budget: payload.budget ?? null,
        });
      }

      if (permanent) {
        await prisma.trade.update({
          where: { id: trade.id },
          data:  { status: 'FAILED', errorMessage: String(err) },
        });
        await logAgentAction(
          'TRADER',
          failure === 'BREAKER_TRIPPED' ? 'WARN' : 'ERROR',
          failure === 'BREAKER_TRIPPED' ? 'TRADE_BREAKER_TRIPPED' : 'TRADE_EXECUTION_FAILED',
          payload.marketId,
          {
            tradeId: trade.id,
            failureClass: failure,
            contractError,
            error: String(err),
          },
        );
        if (!decisionBacking && commitRevealPlanned && payload.traceId && payload.tracePayload) {
          await enqueueTracePublication({ traceId: payload.traceId, payload: payload.tracePayload, action: tradeTraceAction(payload.direction), mode: 'reveal' }).catch((publicationError) =>
            logger.error({ traceId: payload.traceId, publicationError }, 'Failed to queue abandoned committed trace reveal'));
        }
      } else {
        await prisma.trade.update({
          where: { id: trade.id },
          data:  { errorMessage: String(err) },
        });
        await logAgentAction('TRADER', 'WARN', 'TRADE_DEFERRED', payload.marketId, {
          tradeId: trade.id,
          failureClass: failure,
          error:   String(err),
        });
      }

      throw new AppError(502, 'TRADE_FAILED', 'On-chain trade execution failed', { error: String(err), failureClass: failure });
    }
  }

  if (dryRun) {
    // Simulated only: no funds moved, so no position exists.
    await prisma.trade.update({
      where: { id: trade.id },
      data:  { status: 'CANCELLED', errorMessage: 'dry-run: simulated, not submitted' },
    });
    await logAgentAction('TRADER', 'INFO', 'TRADE_SIMULATED', payload.marketId, {
      tradeId: trade.id, direction: payload.direction, amount: payload.amount,
    });
    return { trade: { ...trade, status: 'CANCELLED' }, position: null };
  }

  // ── Step 4: Apply the confirmed buy (idempotent, shared with recovery) ──
  // #35: the trade.buy completion handler normally applied this before
  // agentBuy resolved; applyBuySuccess is guarded (PENDING CAS, unique
  // tradeId), so this direct call is a no-op when it did and the single
  // writer when it could not run (e.g. injected chain deps).
  const { sharesOut, collateralIn, feeRaw } = fill!;
  await applyBuySuccess(trade.id, { sharesOut, collateralIn, feeRaw, txHash, innerTxHash: txHash, traceId: payload.traceId });
  const updatedTrade = await prisma.trade.findUnique({ where: { id: trade.id } });
  const position = await prisma.position.findUnique({ where: { tradeId: trade.id } });
  if (!updatedTrade || updatedTrade.status !== 'EXECUTED' || !position) {
    logger.warn({ tradeId: trade.id, txHash }, 'Trade confirmed on-chain; completion pending recovery');
    return { trade: updatedTrade ?? trade, position: position ?? null };
  }

  // ── Step 5: Queue the trace for publication to reasoning-registry (#131) ──
  // Durable: the worker pins, waits for the on-chain market and retries.
  if (!decisionBacking && payload.traceId && payload.tracePayload) {
    try {
      await enqueueTracePublication({
        traceId: payload.traceId,
        payload: payload.tracePayload,
        action: tradeTraceAction(payload.direction),
        mode: commitRevealPlanned ? 'reveal' : 'publish',
      });
    } catch (err) {
      logger.error({ err, traceId: payload.traceId }, 'Failed to queue trade trace publication');
    }
  }

  await logAgentAction('TRADER', 'INFO', 'TRADE_EXECUTED', payload.marketId, {
    tradeId: updatedTrade.id,
    txHash,
    direction: payload.direction,
    amount:    payload.amount,
    edge:      payload.edgeDetected,
  });

  logger.info({ tradeId: updatedTrade.id, txHash, amount: payload.amount }, 'Trade executed');
  return { trade: updatedTrade, position };
}

/**
 * Closes an open position in the database only. It does NOT touch the chain:
 * the treasury keeps its shares. Use it for closes that need no sale (market
 * resolution, manual bookkeeping); exits that must sell go through
 * `exitPosition()` in exit.service.ts (treasury.agent_sell).
 *
 * closeReason values:
 * - 'STOP_LOSS': Hard 15% adverse move triggered
 * - 'EDGE_DEGRADED': Agent's new probability estimate removed the edge
 * - 'MANUAL': Human override
 * - 'EXPIRY': Market approaching resolution
 */
export async function closePosition(
  positionId: string,
  closePrice: number,
  closeReason: string,
): Promise<any> {
  const position = await prisma.position.findUnique({
    where: { id: positionId },
    include: { trade: true },
  });

  if (!position) throw new AppError(404, 'POSITION_NOT_FOUND', 'Position not found');
  if (position.status !== 'OPEN') {
    throw new AppError(409, 'POSITION_CLOSED', 'Position is already closed');
  }

  if (position.sharesRaw == null || position.costBasisRaw == null) {
    throw new AppError(409, 'POSITION_ACCOUNTING_RAW_MISSING', 'Position must be backfilled before it can be closed');
  }
  const closePriceBps = priceToBps(closePrice);
  const markValueRaw = (decimalToBigint(position.sharesRaw) * BigInt(closePriceBps)) / 10_000n;
  const unrealisedPnlRaw = markValueRaw - decimalToBigint(position.costBasisRaw);
  const pnlRaw = decimalToBigint(position.realisedPnlRaw) + unrealisedPnlRaw;
  const pnl = toDisplayUsdc(pnlRaw);

  const closed = await prisma.position.update({
    where: { id: positionId },
    data:  {
      status:       closeReason === 'STOP_LOSS' ? 'STOP_LOSS' : 'CLOSED',
      currentPrice: closePriceBps / 10_000,
      markPriceBps: closePriceBps,
      markValueRaw: bigintToDecimalString(markValueRaw),
      unrealisedPnlRaw: bigintToDecimalString(unrealisedPnlRaw),
      pnl,
      closedAt:     new Date(),
      closeReason,
    },
  });

  await logAgentAction('TRADER', 'INFO', 'POSITION_CLOSED', position.marketId, {
    positionId,
    closeReason,
    pnl,
    closePrice,
  });

  logger.info({ positionId, closeReason, pnl }, 'Position closed');
  return closed;
}

export interface SubmittedTrade {
  txHash: string | null;
  dryRun: boolean;
  /** Shares agent_buy returned (i128 base units). */
  sharesOut: bigint;
  collateralIn: bigint;
  /** Fee paid on the buy, rounded up like market-core. */
  feeRaw: bigint;
  outboxId?: string;
}

/**
 * Quotes the market right before building the transaction, then buys through
 * the treasury with min_shares_out a little below that quote.
 */
async function submitTradeTransaction(
  payload: TradePayload,
  market: { id: string; onChainMarketId: bigint | null },
  attemptId?: string,
  rebuildCount = 0,
  decisionBacking?: { traceId: bigint; minSharesOut: bigint; limitPriceBps: number; deadline: bigint; decisionHash: Buffer },
): Promise<SubmittedTrade> {
  if (market.onChainMarketId === null) {
    throw new AppError(409, 'MARKET_NOT_ON_CHAIN', 'Market has no on-chain id yet');
  }
  const outcome = payload.direction === 'YES' ? Outcomes.Yes : Outcomes.No;
  // No float round trip when the trader sized in base units (#76).
  const collateralIn = collateralOf(payload);
  // fee_bps is fixed at market creation; the fee is charged on collateral in.
  const onChain = await getOnChainMarket(market.onChainMarketId);
  const feeRaw = mulDivCeil(collateralIn, BigInt(onChain.fee_bps), 10_000n);
  const reserveYes = BigInt(onChain.reserve_yes);
  const reserveNo = BigInt(onChain.reserve_no);
  const liquidityBucket = classifyLiquidityBucket(reserveYes, reserveNo);
  const yesMidBps = reserveYes > 0n && reserveNo > 0n ? Number(priceYesBps(reserveYes, reserveNo)) : null;
  const quoteMidBps = yesMidBps === null ? null : (payload.direction === 'YES' ? yesMidBps : 10_000 - yesMidBps);
  const decisionMidBps = priceToBps(payload.price);
  let quoteAttempt = 0;

  logger.info(
    {
      marketId: market.id,
      onChainMarketId: market.onChainMarketId.toString(),
      collateralIn: collateralIn.toString(),
      attemptId,
      rebuildCount,
    },
    'Executing agent_buy through the treasury',
  );
  // The min_shares_out bound is recomputed from a fresh quote on every attempt,
  // so a retry never reuses a bound that a moved price has invalidated (#40).
  // attemptId and rebuildCount tag the submission for idempotency tracking
  // (#41/#42); feeRaw rides along so the trade.buy completion handler can
  // record the position's fees without re-reading the chain (#35).
  const ref = attemptId ? { kind: 'trade.buy', refId: attemptId } : undefined;
  const result = decisionBacking
    ? await (async () => {
      const freshQuote = await quoteBuy(market.onChainMarketId!, outcome, collateralIn);
      if (freshQuote < decisionBacking.minSharesOut || deadlinePassed(decisionBacking.deadline, Date.now() / 1000)) {
        throw new TradeBoundError('TRACE_BOUND_STALE', 'Fresh quote no longer satisfies the trace-committed bound', {
          freshQuote: freshQuote.toString(), minSharesOut: decisionBacking.minSharesOut.toString(), deadline: decisionBacking.deadline.toString(),
        });
      }
      return agentBuyTraced({ market_id: market.onChainMarketId!, outcome, collateral_in: collateralIn,
        min_shares_out: decisionBacking.minSharesOut, limit_price_bps: decisionBacking.limitPriceBps,
        deadline: decisionBacking.deadline, trace_id: decisionBacking.traceId }, undefined, ref);
    })()
    : await agentBuy(
    async () => {
      const quoted = await quoteBuy(market.onChainMarketId!, outcome, collateralIn);
      // #225: the order was sized on reserves that may have moved. If a share
      // now costs the conservative probability or more, there is no edge left.
      if (payload.conservativeProb !== undefined) {
        const avgPriceBps = quoted > 0n ? (collateralIn * 10_000n) / quoted : null;
        if (avgPriceBps === null || Number(avgPriceBps) >= payload.conservativeProb * 10_000) {
          throw new TradeBoundError('EDGE_CONSUMED', 'edge consumed by price movement', {
            avgPriceBps: avgPriceBps?.toString() ?? null,
            conservativeProb: payload.conservativeProb,
            collateralIn: collateralIn.toString(),
            quotedShares: quoted.toString(),
          });
        }
      }
      // #245: re-checked on every attempt, so a rebuild or retry never executes past
      // the decision's deadline or above the price at which the edge is gone.
      const bounds = payload.bounds;
      if (bounds) {
        if (deadlinePassed(bounds.deadline, Date.now() / 1000)) {
          throw new TradeBoundError('TRADE_DEADLINE_PASSED', 'Decision deadline passed before submission', {
            deadline: bounds.deadline.toString(),
          });
        }
        if (!buyWithinLimit(collateralIn, quoted, bounds.limitPriceBps)) {
          throw new TradeBoundError('LIMIT_PRICE_UNREACHABLE', 'Quoted average price is above the decision limit', {
            limitPriceBps: bounds.limitPriceBps,
            collateralIn: collateralIn.toString(),
            quotedShares: quoted.toString(),
          });
        }
      }
      const tripsBreaker = await wouldTripBreaker(market.onChainMarketId!, outcome, collateralIn).catch(() => false);
      if (tripsBreaker) {
        throw new TradeBoundError('BREAKER_WOULD_TRIP', 'Order would trip market-core circuit breaker', {
          marketId: market.id,
          collateralIn: collateralIn.toString(),
        });
      }
      const minSharesOut = (quoted * (10_000n - AGENT_SLIPPAGE_BPS)) / 10_000n;
      if (attemptId) {
        quoteAttempt++;
        await recordExecutionQuoteAttempt({
          kind: 'BUY',
          tradeId: attemptId,
          marketId: market.id,
          direction: payload.direction,
          decisionMidBps,
          slippageBoundBps: Number(AGENT_SLIPPAGE_BPS),
          liquidityBucket,
          quote: {
            attempt: quoteAttempt + rebuildCount * 100,
            quotedAt: new Date().toISOString(),
            quoteMidBps,
            quotedOutRaw: quoted.toString(),
            boundRaw: minSharesOut.toString(),
            quotedPriceBps: quoted > 0n ? Number((collateralIn * 10_000n) / quoted) : null,
          },
        });
      }
      return {
        market_id: market.onChainMarketId!,
        outcome,
        collateral_in: collateralIn,
        min_shares_out: minSharesOut,
      };
    },
    undefined,
    {
      market_id: market.onChainMarketId!.toString(),
      collateral_in: collateralIn.toString(),
      feeRaw: feeRaw.toString(),
      ...(payload.traceId ? { traceId: payload.traceId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(rebuildCount ? { rebuildCount } : {}),
    },
    ref,
  );
  if (attemptId && result.txHash) {
    await markExecutionReportOutcome({
      tradeId: attemptId,
      status: 'PENDING',
      landedTxHash: result.txHash,
    });
  }
  return {
    txHash: result.txHash,
    dryRun: result.mode === 'dry-run',
    sharesOut: result.value,
    collateralIn,
    feeRaw,
    outboxId: result.outboxId,
  };
}

async function logAgentAction(
  agentType: 'MARKET_MAKER' | 'TRADER',
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG',
  action: string,
  marketId: string | null,
  data?: Record<string, unknown>,
): Promise<void> {
  try {
    await writeAgentLog({ agentType, level, action, marketId: marketId ?? undefined, data });
  } catch {}
}
