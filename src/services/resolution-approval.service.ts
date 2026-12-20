import type { ResolutionTimeline } from './resolution-timeline.service';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { logger } from '../lib/logger';
import { withAdvisoryLock } from '../lib/advisory-lock';
import { parseUsdc } from '../lib/amounts';
import { canonicalJson, sha256Hex } from '../utils/hash.util';
import { agentSigner } from './stellar/clients';
import { attest, getOnChainMarketWithLedger, getPositionWithLedger, finalizeSigners } from './chain.service';
import { AgentPausedError, assertAgentActive } from './agent-controls.service';
import { createLlmEvaluator, type QuestionDoc } from './dispute-evaluator.service';
import { fetchIpfsBytes } from './ipfs.service';
import { ledgerTime, verifiedSignerSpec } from './dispute-monitor.service';
import { resolutionTimeline } from './resolution-timeline.service';
import { CONTRACTS } from '../config/contracts';
import { ChainPendingError } from './stellar/errors';
import { registerHandler, type ChainTransactionRow, type CompletionContext, type CompletionOutcome } from './stellar/outbox';

export type ApprovalReason = 'disabled' | 'not_a_signer' | 'not_closed' | 'low_confidence' | 'no_outcome'
  | 'high_value' | 'conflict_of_interest' | 'agent_paused' | 'equivocation_risk' | 'window_disputed'
  | 'spec_unverified' | 'chain_unavailable' | 'invalid_evaluation';

export type ApprovalDecision =
  | { action: 'ATTEST'; outcome: 'YES' | 'NO'; confidence: number; evidenceHash: string }
  | { action: 'FINALIZE' }
  | { action: 'ESCALATE'; reason: ApprovalReason }
  | { action: 'WAIT'; until: bigint };

export function decideApproval(input: {
  enabled: boolean;
  isSigner: boolean;
  specVerified?: boolean;
  timeline: ResolutionTimeline;
  closed: boolean;
  closeTime: bigint;
  evaluation: { outcome: 'YES' | 'NO' | null; confidence: number; evidenceHash?: string } | null;
  marketValueRaw: bigint | null;
  highValueRaw: bigint;
  minConfidence: number;
  agentPosition: bigint | null;
  paused: boolean;
  journal: { outcome: 'YES' | 'NO' } | null;
  review: { verdict: string } | null;
}): ApprovalDecision {
  if (!input.enabled) return { action: 'ESCALATE', reason: 'disabled' };
  if (input.specVerified === false) return { action: 'ESCALATE', reason: 'spec_unverified' };
  if (!input.isSigner) return { action: 'ESCALATE', reason: 'not_a_signer' };
  if (input.paused) return { action: 'ESCALATE', reason: 'agent_paused' };
  if (!input.closed) return { action: 'WAIT', until: input.closeTime };
  if (input.timeline.nextAction === 'finalizable') {
    return input.review && input.review.verdict !== 'AGREE'
      ? { action: 'ESCALATE', reason: 'window_disputed' }
      : { action: 'FINALIZE' };
  }
  if (input.timeline.nextAction !== 'await_proposal') return { action: 'WAIT', until: input.timeline.resolutionDeadline };
  if (input.marketValueRaw === null || input.agentPosition === null) return { action: 'ESCALATE', reason: 'chain_unavailable' };
  if (input.agentPosition !== 0n) return { action: 'ESCALATE', reason: 'conflict_of_interest' };
  if (input.marketValueRaw >= input.highValueRaw) return { action: 'ESCALATE', reason: 'high_value' };
  if (!input.evaluation || input.evaluation.outcome === null) return { action: 'ESCALATE', reason: 'no_outcome' };
  const evidenceHash = input.evaluation.evidenceHash;
  if (!Number.isFinite(input.evaluation.confidence) || input.evaluation.confidence < 0 || input.evaluation.confidence > 1 ||
      typeof evidenceHash !== 'string' || !/^[0-9a-f]{64}$/i.test(evidenceHash)) {
    return { action: 'ESCALATE', reason: 'invalid_evaluation' };
  }
  if (input.evaluation.confidence < input.minConfidence) return { action: 'ESCALATE', reason: 'low_confidence' };
  if (input.journal && input.journal.outcome !== input.evaluation.outcome) return { action: 'ESCALATE', reason: 'equivocation_risk' };
  return { action: 'ATTEST', outcome: input.evaluation.outcome, confidence: input.evaluation.confidence, evidenceHash };
}

/** Persist the intent before signing; the unique key prevents cross-replica equivocation. */
export async function journalAndAttest(input: {
  onChainMarketId: bigint; signer: string; outcome: 'YES' | 'NO'; confidence: number;
  evidenceHash: string; evidence?: unknown; ledger: number;
}, deps: { prisma?: any; attest?: typeof attest } = {}): Promise<'SENT' | 'ALREADY_SENT' | 'EQUIVOCATION'> {
  const db = deps.prisma ?? prisma;
  const call = deps.attest ?? attest;
  let vote = await db.resolutionVote.findUnique({ where: { onChainMarketId_signer: { onChainMarketId: input.onChainMarketId, signer: input.signer } } });
  if (vote && vote.outcome !== input.outcome) return 'EQUIVOCATION';
  if (vote && ['SENT', 'CONFIRMED'].includes(vote.status)) return 'ALREADY_SENT';
  if (!vote) {
    try {
      vote = await db.resolutionVote.create({ data: { ...input, status: 'INTENT' } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      vote = await db.resolutionVote.findUnique({ where: { onChainMarketId_signer: { onChainMarketId: input.onChainMarketId, signer: input.signer } } });
      if (!vote || vote.outcome !== input.outcome) return 'EQUIVOCATION';
      if (['SENT', 'CONFIRMED'].includes(vote.status)) return 'ALREADY_SENT';
    }
  }
  const priorWrites = await db.chainTransaction.findMany({
    where: { kind: 'resolver.attest', refId: vote.id },
    select: { id: true, status: true },
  });
  const confirmedWrite = priorWrites.find((row: { status: string }) => row.status === 'SUCCESS');
  if (confirmedWrite) {
    await db.resolutionVote.update({ where: { id: vote.id }, data: { status: 'CONFIRMED', outboxId: confirmedWrite.id } });
    return 'ALREADY_SENT';
  }
  const pendingWrite = priorWrites.find((row: { status: string }) => ['BUILT', 'SIGNED', 'SUBMITTED', 'PENDING'].includes(row.status));
  if (pendingWrite) {
    await db.resolutionVote.update({ where: { id: vote.id }, data: { status: 'SENT', outboxId: pendingWrite.id } });
    return 'ALREADY_SENT';
  }
  await db.resolutionVote.update({ where: { id: vote.id }, data: { status: 'INTENT' } });
  try {
    const result = await call(input.onChainMarketId, input.signer, input.outcome, undefined, { kind: 'resolver.attest', refId: vote.id });
    await db.resolutionVote.update({
      where: { id: vote.id },
      data: { status: result.mode === 'live' ? 'CONFIRMED' : 'INTENT' },
    });
    return 'SENT';
  } catch (err) {
    if (err instanceof ChainPendingError) {
      await db.resolutionVote.update({ where: { id: vote.id }, data: { status: 'SENT', outboxId: err.outboxId ?? null } });
      return 'SENT';
    }
    await db.resolutionVote.update({ where: { id: vote.id }, data: { status: 'FAILED' } });
    throw err;
  }
}

registerHandler('resolver.attest', async (
  row: ChainTransactionRow,
  outcome: CompletionOutcome,
  ctx: CompletionContext,
): Promise<void> => {
  if (!row.refId) return;
  await ctx.tx.resolutionVote.updateMany({
    where: { id: row.refId },
    data: {
      status: outcome.status === 'SUCCESS' ? 'CONFIRMED' : 'FAILED',
      outboxId: row.id,
    },
  });
});

const RESOLUTION_GRACE_SECS = 30n * 86_400n;

export async function runAutoApproval(): Promise<{ processed: number; attested: number; finalized: number; escalated: number }> {
  const counters = { processed: 0, attested: 0, finalized: 0, escalated: 0 };
  if (!config.RESOLUTION_AUTO_APPROVE_ENABLED) {
    const disabledCandidates = await prisma.market.findMany({ where: { onChainMarketId: { not: null }, status: { in: ['ACTIVE', 'RESOLVING'] },
      expiryTimestamp: { lte: new Date() }, resolutionSpec: { path: ['kind'], equals: 'signers' } }, select: { onChainMarketId: true }, take: 100 });
    for (const market of disabledCandidates) {
      if (market.onChainMarketId === null) continue;
      const decision: ApprovalDecision = { action: 'ESCALATE', reason: 'disabled' };
      await prisma.resolutionApprovalDecision.create({ data: { onChainMarketId: market.onChainMarketId, action: decision.action,
        reason: decision.reason, decision: decision as Prisma.InputJsonValue, inputsHash: sha256Hex(market.onChainMarketId.toString()), ledger: 0 } });
      counters.processed++;
      counters.escalated++;
    }
    return counters;
  }
  const ledger = await ledgerTime();
  const nowSecs = BigInt(Math.floor(ledger.ledgerTime.getTime() / 1000));
  const candidates = await prisma.market.findMany({
    where: { onChainMarketId: { not: null }, status: { in: ['ACTIVE', 'RESOLVING'] },
      expiryTimestamp: { lte: new Date(Number(nowSecs) * 1000) },
      resolutionSpec: { path: ['kind'], equals: 'signers' } },
    take: 100,
  });
  const evaluator = createLlmEvaluator();
  for (const market of candidates) {
    const onChainMarketId = market.onChainMarketId;
    if (onChainMarketId === null) continue;
    const lock = await withAdvisoryLock(`resolution-approval:${onChainMarketId}`, async () => {
      counters.processed++;
      const signer = agentSigner().publicKey;
      if (!signer) throw new Error('market-maker agent signer is unavailable');
      const checked = verifiedSignerSpec(market);
      const spec = 'spec' in checked ? checked.spec : null;
      const vote = await prisma.resolutionVote.findUnique({ where: { onChainMarketId_signer: { onChainMarketId, signer } } });
      const review = await prisma.disputeReview.findFirst({ where: { onChainMarketId, resolvedAs: null }, orderBy: { proposedAt: 'desc' } });
      let paused = false;
      try {
        await assertAgentActive('MARKET_MAKER');
      } catch (err) {
        paused = true;
        logger.warn({
          onChainMarketId: onChainMarketId.toString(),
          err,
          agentPaused: err instanceof AgentPausedError,
        }, 'Auto-approval paused because agent control state is unavailable or paused');
      }
      let onChain: Awaited<ReturnType<typeof getOnChainMarketWithLedger>> | null = null;
      let positionRaw: bigint | null = null;
      let decisionLedger = 0;
      try {
        onChain = await getOnChainMarketWithLedger(onChainMarketId);
        decisionLedger = onChain.ledger;
        const pos = await getPositionWithLedger(onChainMarketId, CONTRACTS.treasury);
        if (pos.ledger !== decisionLedger) throw new Error('market and treasury position reads came from different ledgers');
        positionRaw = BigInt(pos.position.yes) + BigInt(pos.position.no);
      } catch (err) {
        logger.warn({ onChainMarketId: onChainMarketId.toString(), err }, 'Auto-approval chain reads failed; escalating instead of voting');
      }
      let evaluation: { outcome: 'YES' | 'NO' | null; confidence: number; evidenceHash?: string; evidence?: unknown } | null = null;
      if (spec && !review && market.metaUri && market.questionHash) {
        try {
          const bytes = await fetchIpfsBytes(market.metaUri.replace(/^ipfs:\/\//, ''));
          if (sha256Hex(bytes).toLowerCase() === market.questionHash.toLowerCase()) {
            const doc = JSON.parse(bytes.toString('utf8')) as QuestionDoc;
            const result = await evaluator.evaluate(doc, market.expiryTimestamp);
            evaluation = { outcome: result.outcome, confidence: result.confidence, evidenceHash: sha256Hex(canonicalJson(result.evidence)), evidence: result.evidence };
          } else {
            logger.warn({ onChainMarketId: onChainMarketId.toString() }, 'Auto-approval question document hash mismatch; escalating');
          }
        } catch (err) {
          logger.warn({ onChainMarketId: onChainMarketId.toString(), err }, 'Auto-approval evidence evaluation failed; escalating');
        }
      }
      const proposedAt = review?.proposedAt ?? undefined;
      const closeTime = BigInt(Math.floor(market.expiryTimestamp.getTime() / 1000));
      const timeline = resolutionTimeline({ now: nowSecs, closeTime,
        resolutionGrace: RESOLUTION_GRACE_SECS, ...(proposedAt !== undefined ? { proposedAt, disputeWindow: BigInt(spec?.disputeWindow ?? 0) } : {}) });
      const marketValueRaw = onChain ? BigInt(onChain.market.reserve_yes) + BigInt(onChain.market.reserve_no) : null;
      const decision = decideApproval({ enabled: config.RESOLUTION_AUTO_APPROVE_ENABLED, isSigner: !!spec?.signers.includes(signer),
        specVerified: !!spec, timeline, closed: nowSecs >= closeTime, closeTime, evaluation, marketValueRaw,
        highValueRaw: parseUsdc(String(config.RESOLUTION_HIGH_VALUE_THRESHOLD_USDC)),
        minConfidence: config.RESOLUTION_AUTO_APPROVE_MIN_CONFIDENCE, agentPosition: positionRaw, paused,
        journal: vote && (vote.outcome === 'YES' || vote.outcome === 'NO') ? { outcome: vote.outcome } : null,
        review: review ? { verdict: review.verdict } : null });
      const persistedDecision = decision.action === 'WAIT' ? { ...decision, until: decision.until.toString() } : decision;
      await prisma.resolutionApprovalDecision.create({ data: { onChainMarketId, action: decision.action,
        reason: decision.action === 'ESCALATE' ? decision.reason : null, decision: persistedDecision as Prisma.InputJsonValue,
        inputsHash: sha256Hex(canonicalJson({ marketId: onChainMarketId.toString(), evaluation, marketValueRaw: marketValueRaw?.toString() ?? null, positionRaw: positionRaw?.toString() ?? null })),
        ledger: decisionLedger } });
      if (decision.action === 'ATTEST') {
        const result = await journalAndAttest({ onChainMarketId, signer, outcome: decision.outcome,
          confidence: decision.confidence, evidenceHash: decision.evidenceHash, evidence: evaluation?.evidence, ledger: decisionLedger });
        if (result === 'SENT') counters.attested++;
        if (result === 'EQUIVOCATION') counters.escalated++;
      } else if (decision.action === 'FINALIZE' && config.RESOLUTION_AUTO_FINALIZE_ENABLED && !paused) {
        await finalizeSigners(onChainMarketId);
        counters.finalized++;
      } else if (decision.action === 'ESCALATE') counters.escalated++;
      return true;
    });
    if (!lock.acquired) continue;
  }
  return counters;
}
