/**
 * Trace publication worker (#131).
 *
 * Drives every `trace_publications` row through
 *   AWAITING_PIN → AWAITING_MARKET → READY → SUBMITTED → CONFIRMED  (or FAILED)
 *
 * - AWAITING_PIN:    pin the stored payload; the pinned bytes define traceHash.
 * - AWAITING_MARKET: wait until the market has an on-chain id (voided → FAILED).
 * - READY:           make sure the hash isn't already on-chain (trace row link,
 *                    then the registry's per-market index), then publish once.
 * - SUBMITTED:       confirmation comes from the indexer's TracePublished event
 *                    (indexer.service.ts); after TRACE_CONFIRM_TIMEOUT_MS the
 *                    chain is re-checked before any retry, so a hash is never
 *                    published twice.
 *
 * Chain calls always run outside any database transaction: rows are claimed
 * with FOR UPDATE SKIP LOCKED, leased, committed, then worked on.
 * Dry-run never confirms a row or sets `verified`.
 */
import { TracePublicationStatus } from '@prisma/client';
import { prisma as defaultPrisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { config } from '../config';
import { AppError } from '../middlewares/error.middleware';
import { pinJson } from '../services/ipfs.service';
import { anchorRefs } from '../services/pin-ledger.service';
import { publishTrace, publishDecisionTrace, revealTrace, ExpiredError, ChainPendingError } from '../services/chain.service';
import { ChainError } from '../services/stellar/errors';
import { AgentPausedError } from '../services/agent-controls.service';
import { agentSigner } from '../services/stellar/clients';
import { classifyTraceDoc } from '../schemas/trace-classify';
import { canonicalBytes } from '../utils/hash.util';
import { defaultRegistryReader, type RegistryReader } from '../services/trace-audit.service';
import { config as appConfig } from '../config';
import { loadKeks, sealTrace, type TracePublicPart } from '../services/trace-crypto.service';
import { canonicalBytesStrict } from '../utils/hash.util';
import { classifyMarketLanding } from '../services/market-landing.service';
import { findExistingPublication, type ExistenceInput, type ExistenceResult } from '../services/trace-existence.service';
import { revealableSalt } from '../lib/trace-commitment';

const S = TracePublicationStatus;

/** Contract errors that retrying can't fix. */
const PERMANENT_CONTRACT_ERRORS = new Set(['AgentNotRegistered', 'ChainedAgentMustChain', 'EmptyAction', 'EmptyCid']);
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const MARKET_WAIT_MS = 5 * 60_000;
/** How long a trace waits when its agent is paused (#79). */
const PAUSED_RECHECK_MS = 5 * 60_000;
const DRY_RUN_RECHECK_MS = 6 * 60 * 60_000;
const CLAIM_LEASE_MS = 2 * 60_000;
/** Max state transitions handled for one row in one pass. */
const MAX_STEPS = 6;

export interface TracePublisher {
  agent(): string;
  publish(
    args: {
      market_id: bigint;
      action: string;
      trace_hash: Buffer;
      ipfs_cid: string;
      decision_hash?: Buffer;
    },
    ref?: { kind: string; refId: string },
  ): Promise<{ mode: 'dry-run' | 'live'; value: bigint; txHash: string | null }>;
}

export const defaultPublisher: TracePublisher = {
  agent: () => agentSigner().publicKey as string,
  publish: (args, ref) => args.decision_hash
    ? publishDecisionTrace({ agent: agentSigner().publicKey as string, market_id: args.market_id,
      action: { tag: args.action.startsWith('sell') ? 'Sell' : 'Buy', values: undefined },
      trace_hash: args.trace_hash, ipfs_cid: args.ipfs_cid, decision_hash: args.decision_hash }, undefined, ref)
    : publishTrace({ agent: agentSigner().publicKey as string, ...args,
      action: { tag: args.action.startsWith('sell') ? 'Sell' : 'Buy', values: undefined } as any }, undefined, undefined, ref),
};

export interface PublicationRow {
  id: string;
  traceId: string;
  action: string;
  mode: string;
  decisionAbandoned: boolean;
  createdAt: Date;
  payload: unknown;
  status: TracePublicationStatus;
  attempts: number;
  submittedTraceId: bigint | null;
  marketWaitSince?: Date | null;
}

export interface WorkerDeps {
  prisma?: any;
  publisher?: TracePublisher;
  reader?: RegistryReader;
  pin?: (payload: Record<string, unknown>, name: string) => Promise<{ cid: string; hash: string }>;
  dryRun?: boolean;
  maxAttempts?: number;
  confirmTimeoutMs?: number;
  existence?: (input: ExistenceInput) => Promise<ExistenceResult>;
  claim?: (batch: number, now: Date) => Promise<PublicationRow[]>;
}

interface Ctx {
  prisma: any;
  publisher: TracePublisher;
  reader: RegistryReader;
  pin: NonNullable<WorkerDeps['pin']>;
  dryRun: boolean;
  maxAttempts: number;
  confirmTimeoutMs: number;
  existence: NonNullable<WorkerDeps['existence']>;
  now: Date;
}

function ctxFrom(deps: WorkerDeps, now: Date): Ctx {
  return {
    prisma: deps.prisma ?? defaultPrisma,
    publisher: deps.publisher ?? defaultPublisher,
    reader: deps.reader ?? defaultRegistryReader,
    pin: deps.pin ?? ((payload, name) =>
      pinJson(payload, name, { owner: { kind: 'TRACE', id: name.replace(/^oracledesk-trace-/, '') } })),
    dryRun: deps.dryRun ?? config.CHAIN_EXECUTION_MODE === 'dry-run',
    maxAttempts: deps.maxAttempts ?? config.TRACE_PUBLISH_MAX_ATTEMPTS,
    confirmTimeoutMs: deps.confirmTimeoutMs ?? config.TRACE_CONFIRM_TIMEOUT_MS,
    existence: deps.existence ?? ((input) => findExistingPublication(input, { prisma: deps.prisma, reader: deps.reader })),
    now,
  };
}

const after = (now: Date, ms: number) => new Date(now.getTime() + ms);

export const backoffMs = (attempts: number) =>
  Math.min(2 ** attempts * BASE_BACKOFF_MS, MAX_BACKOFF_MS);

const hexOf = (h: Buffer | Uint8Array | string) =>
  (typeof h === 'string' ? h : Buffer.from(h).toString('hex')).toLowerCase();

/**
 * Claims due rows with FOR UPDATE SKIP LOCKED and leases them (pushes
 * nextAttemptAt out) inside one short transaction, so concurrent workers never
 * pick the same row. Chain work happens after this commits.
 */
export async function claimDuePublications(batch: number, now: Date, prisma: any = defaultPrisma): Promise<PublicationRow[]> {
  return prisma.$transaction(async (tx: any) => {
    const rows: PublicationRow[] = await tx.$queryRaw`
      SELECT "id", "traceId", "action", "payload", "status", "attempts", "submittedTraceId", "mode", "createdAt", "decisionAbandoned"
      FROM "trace_publications"
      WHERE "status" IN ('AWAITING_PIN', 'AWAITING_MARKET', 'READY', 'SUBMITTED')
        AND "nextAttemptAt" <= ${now}
      ORDER BY "nextAttemptAt"
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED`;
    if (rows.length > 0) {
      await tx.tracePublication.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { nextAttemptAt: after(now, CLAIM_LEASE_MS) },
      });
    }
    return rows;
  });
}

/** Processes due rows. Safe to run from several processes at once. */
export async function processTracePublications(
  opts: { batch?: number; now?: Date } & WorkerDeps = {},
): Promise<{ processed: number; byStatus: Record<string, number> }> {
  const now = opts.now ?? new Date();
  const ctx = ctxFrom(opts, now);
  const rows = await (opts.claim ?? ((b, n) => claimDuePublications(b, n, ctx.prisma)))(opts.batch ?? 20, now);
  const byStatus: Record<string, number> = {};
  for (const row of rows) {
    const status = await processPublication(row, ctx);
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  }
  if (rows.length > 0) logger.info({ processed: rows.length, byStatus }, 'Trace publication worker pass complete');
  return { processed: rows.length, byStatus };
}

/** Runs one row's state machine until it parks, finishes, or fails. */
export async function processPublication(row: PublicationRow, ctxOrDeps: Ctx | WorkerDeps): Promise<TracePublicationStatus> {
  const ctx = 'now' in ctxOrDeps && ctxOrDeps.now instanceof Date
    ? (ctxOrDeps as Ctx)
    : ctxFrom(ctxOrDeps as WorkerDeps, new Date());
  let current: PublicationRow = { ...row };
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const next = await advance(current, ctx);
      if (!next) return current.status;
      current = { ...current, ...next.row };
      if (next.park) return current.status;
    }
    return current.status;
  } catch (err) {
    return handleError(current, err, ctx);
  }
}

type Advance = { row: Partial<PublicationRow>; park: boolean } | null;

async function update(ctx: Ctx, id: string, data: Record<string, unknown>) {
  if (data.status && data.status !== S.AWAITING_MARKET) data.marketWaitSince = null;
  await ctx.prisma.tracePublication.update({ where: { id }, data });
}

async function markFailed(ctx: Ctx, id: string, lastError: string, extra: Record<string, unknown> = {}) {
  await update(ctx, id, { status: S.FAILED, lastError, failedAt: ctx.now, ...extra });
}

async function loadTrace(ctx: Ctx, traceId: string) {
  return ctx.prisma.reasoningTrace.findUnique({
    where: { id: traceId },
    select: {
      id: true,
      traceHash: true,
      ipfsCid: true,
      contentMode: true,
      isPublic: true,
      plaintextHash: true,
      onChainTraceId: true,
      market: { select: { onChainMarketId: true, status: true } },
    },
  });
}

async function confirm(ctx: Ctx, row: PublicationRow, onChainTraceId: bigint | null, alreadyLinked: boolean): Promise<Advance> {
  if (!alreadyLinked && onChainTraceId !== null) {
    await ctx.prisma.reasoningTrace.update({
      where: { id: row.traceId },
      data: { onChainTraceId, verified: true },
    });
  }
  await update(ctx, row.id, { status: S.CONFIRMED, confirmedAt: ctx.now, lastError: null });
  if (onChainTraceId !== null) await anchorRefs('TRACE', row.traceId, `trace:${onChainTraceId.toString()}`);
  return { row: { status: S.CONFIRMED }, park: true };
}

async function advance(row: PublicationRow, ctx: Ctx): Promise<Advance> {
  switch (row.status) {
    case S.AWAITING_PIN: {
      if (row.mode === 'reveal') {
        const trade = await ctx.prisma.trade.findFirst({ where: { traceId: row.traceId }, select: { status: true } });
        if (trade?.status === 'PENDING') {
          const age = row.createdAt ? ctx.now.getTime() - row.createdAt.getTime() : 0;
          if (age < config.TRACE_COMMIT_ORPHAN_MS) {
            await update(ctx, row.id, { lastError: 'AWAITING_TRADE_RESULT', nextAttemptAt: after(ctx.now, MARKET_WAIT_MS) });
            return { row: {}, park: true };
          }
          await update(ctx, row.id, { decisionAbandoned: true });
          row.decisionAbandoned = true;
        }
      }
      if (row.payload == null) {
        const trace = await loadTrace(ctx, row.traceId);
        if (trace?.traceHash && trace.ipfsCid) {
          await update(ctx, row.id, { status: S.AWAITING_MARKET });
          return { row: { status: S.AWAITING_MARKET }, park: false };
        }
        await markFailed(ctx, row.id, 'NO_PAYLOAD');
        return { row: { status: S.FAILED }, park: true };
      }
      const alreadyPinned = await ctx.prisma.reasoningTrace.findUnique({
        where: { id: row.traceId }, select: { traceHash: true, ipfsCid: true },
      });
      if (alreadyPinned?.traceHash && alreadyPinned.ipfsCid) {
        await update(ctx, row.id, { status: S.AWAITING_MARKET, lastError: null });
        return { row: { status: S.AWAITING_MARKET }, park: false };
      }
      if (row.action === 'sell_yes' || row.action === 'sell_no') {
        const payload = row.payload as { entry?: { traceId?: string | null; onChainTraceId?: string | null } };
        const entryTraceId = payload.entry?.traceId;
        if (entryTraceId && !payload.entry?.onChainTraceId) {
          const entry = await ctx.prisma.reasoningTrace.findUnique({ where: { id: entryTraceId }, select: { onChainTraceId: true, publication: { select: { status: true, lastError: true } } } });
          if (entry?.publication?.status === S.FAILED && entry.publication.lastError === 'MARKET_NEVER_LANDED') {
            await markFailed(ctx, row.id, 'ENTRY_TRACE_UNPUBLISHABLE');
            return { row: { status: S.FAILED }, park: true };
          }
          if (entry?.onChainTraceId == null) {
            await update(ctx, row.id, { lastError: 'AWAITING_ENTRY_TRACE', nextAttemptAt: after(ctx.now, MARKET_WAIT_MS) });
            return { row: {}, park: true };
          }
          row.payload = { ...payload, entry: { ...payload.entry, onChainTraceId: entry.onChainTraceId.toString() } };
          await update(ctx, row.id, { payload: row.payload });
        }
      }
      try {
        const payload = row.payload as Record<string, any>;
        const trace = await ctx.prisma.reasoningTrace.findUnique({
          where: { id: row.traceId },
          select: { id: true, isPublic: true, contentMode: true },
        });
        let pinPayload = payload;
        let sealed: ReturnType<typeof sealTrace> | null = null;
        const classification = classifyTraceDoc(canonicalBytes(payload));
        if (classification.family !== 'backend' || !classification.valid) {
          throw new AppError(422, 'TRACE_SCHEMA_INVALID', 'Only valid backend trace documents can be pinned', { issues: classification.issues, family: classification.family, version: classification.version });
        }
        // Private traces are premium. Public traces remain plaintext by design.
        if (appConfig.TRACE_CONFIDENTIAL && trace && !trace.isPublic && trace.contentMode !== 'SEALED_V1') {
          const keks = loadKeks(appConfig);
          const kek = keks.get(appConfig.TRACE_KEK_ACTIVE);
          if (!kek) throw new AppError(503, 'TRACE_KEK_UNAVAILABLE', `Active trace KEK '${appConfig.TRACE_KEK_ACTIVE}' is not configured`);
          const sources = Array.isArray(payload.sourcesUsed) ? payload.sourcesUsed : [];
          const publicPart: TracePublicPart = {
            traceId: row.traceId,
            agentType: payload.agentType === 'TRADER' ? 'TRADER' : 'MARKET_MAKER',
            decisionType: String(payload.decisionType ?? row.action),
            market: payload.market ?? { backendId: String(payload.marketId ?? ''), onChainId: null },
            probabilityEstimate: Number(payload.probabilityEstimate ?? 0.5),
            marketProbability: Number(payload.marketProbability ?? 0.5),
            edge: Number(payload.edge ?? 0),
            previewSources: sources.slice(0, 2),
            createdAt: String(payload.createdAt ?? new Date().toISOString()),
          };
          sealed = sealTrace(canonicalBytesStrict(payload), publicPart, kek);
          pinPayload = sealed.envelope as unknown as Record<string, unknown>;
        }
        const pinned = await ctx.pin(pinPayload, `oracledesk-trace-${row.traceId}`);
        await ctx.prisma.reasoningTrace.update({
          where: { id: row.traceId },
          data: sealed ? {
            ipfsCid: pinned.cid,
            traceHash: pinned.hash,
            plaintextHash: sealed.plaintextHash,
            contentMode: 'SEALED_V1',
            traceKey: { upsert: { create: { kid: sealed.kid, wrappedKey: sealed.wrappedKey, plaintextHash: sealed.plaintextHash }, update: { kid: sealed.kid, wrappedKey: sealed.wrappedKey, plaintextHash: sealed.plaintextHash } } },
          } : { ipfsCid: pinned.cid, traceHash: pinned.hash, contentMode: trace?.isPublic ? 'PLAINTEXT' : 'PLAINTEXT_LEGACY' },
        });
      } catch (err) {
        if (err instanceof AppError && err.code === 'IPFS_NOT_CONFIGURED') {
          // Not a failure of this row: keep the payload and check back later.
          await update(ctx, row.id, { lastError: 'IPFS_NOT_CONFIGURED', nextAttemptAt: after(ctx.now, MAX_BACKOFF_MS) });
          return { row: {}, park: true };
        }
        throw err;
      }
      await update(ctx, row.id, { status: S.AWAITING_MARKET, lastError: null });
      return { row: { status: S.AWAITING_MARKET }, park: false };
    }

    case S.AWAITING_MARKET: {
      const trace = await loadTrace(ctx, row.traceId);
      if (!trace) {
        await markFailed(ctx, row.id, 'TRACE_NOT_FOUND');
        return { row: { status: S.FAILED }, park: true };
      }
      if (trace.market?.status === 'CANCELLED') {
        await markFailed(ctx, row.id, 'MARKET_CANCELLED');
        return { row: { status: S.FAILED }, park: true };
      }
      if (trace.market?.onChainMarketId == null) {
        const landing = await classifyMarketLanding(trace.marketId, ctx.now, ctx.prisma);
        const since = row.marketWaitSince ?? landing.since;
        const waited = ctx.now.getTime() - since.getTime();
        if (!ctx.dryRun && landing.state === 'NEVER_SUBMITTED' && waited >= config.TRACE_MARKET_WAIT_MAX_MS) {
          await markFailed(ctx, row.id, 'MARKET_NEVER_LANDED', { marketWaitSince: since });
          return { row: { status: S.FAILED }, park: true };
        }
        const interval = ctx.dryRun ? DRY_RUN_RECHECK_MS : Math.min(config.TRACE_MARKET_WAIT_MAX_INTERVAL_MS, MARKET_WAIT_MS * (2 ** Math.min(8, Math.floor(waited / MARKET_WAIT_MS))));
        await update(ctx, row.id, { marketWaitSince: since, lastError: `AWAITING_MARKET:${landing.state}`, nextAttemptAt: after(ctx.now, interval) });
        return { row: {}, park: true };
      }
      await update(ctx, row.id, { status: S.READY });
      return { row: { status: S.READY }, park: false };
    }

    case S.READY: {
      const trace = await loadTrace(ctx, row.traceId);
      if (!trace?.traceHash || !trace.ipfsCid || trace.market?.onChainMarketId == null) {
        await update(ctx, row.id, { status: S.AWAITING_MARKET });
        return { row: { status: S.AWAITING_MARKET }, park: false };
      }
      if (!ctx.dryRun && row.mode !== 'reveal') {
        // Never publish a hash twice: trust the indexer link first, then chain state.
        if (trace.onChainTraceId != null) return confirm(ctx, row, trace.onChainTraceId, true);
        const exists = await ctx.existence({ traceId: row.traceId, marketId: trace.market.onChainMarketId,
          traceHash: trace.traceHash, agent: ctx.publisher.agent() });
        if (exists.kind === 'FOUND' && row.mode !== 'decision') return confirm(ctx, row, exists.onChainTraceId, false);
        if (exists.kind === 'IN_FLIGHT' || exists.kind === 'UNKNOWN') {
          await update(ctx, row.id, {
            lastError: exists.kind === 'IN_FLIGHT' ? 'DUPLICATE_CHECK_IN_FLIGHT' : `DUPLICATE_CHECK_INCOMPLETE:${exists.reason}`,
            nextAttemptAt: after(ctx.now, MARKET_WAIT_MS),
          });
          return { row: {}, park: true };
        }
      }
      if (row.mode === 'reveal') {
        const commit = await ctx.prisma.traceCommit.findUnique({ where: { traceId: row.traceId } });
        if (trace.onChainTraceId !== null) return confirm(ctx, row, trace.onChainTraceId, true);
        if (commit?.status === 'REVEALED') {
          if (commit.revealTraceId !== null) return confirm(ctx, row, commit.revealTraceId, false);
          await update(ctx, row.id, { lastError: 'REVEAL_CONFIRMED_WITHOUT_TRACE_ID', nextAttemptAt: after(ctx.now, MARKET_WAIT_MS) });
          return { row: {}, park: true };
        }
        const revealAttempts = await ctx.prisma.chainTransaction.findMany({
          where: { kind: 'trace.reveal', refId: row.traceId },
          select: { id: true, status: true, returnValue: true },
          orderBy: { createdAt: 'desc' },
        });
        const pendingReveal = revealAttempts.find((attempt: any) =>
          ['BUILT', 'SIGNED', 'SUBMITTED', 'PENDING'].includes(attempt.status),
        );
        if (pendingReveal) {
          await update(ctx, row.id, {
            lastError: `REVEAL_IN_FLIGHT:${pendingReveal.id}`,
            nextAttemptAt: after(ctx.now, MARKET_WAIT_MS),
          });
          return { row: {}, park: true };
        }
        const confirmedReveal = revealAttempts.find((attempt: any) =>
          attempt.status === 'SUCCESS' && attempt.returnValue != null,
        );
        if (confirmedReveal) return confirm(ctx, row, BigInt(String(confirmedReveal.returnValue)), false);
        const linkedTrade = await ctx.prisma.trade.findFirst({ where: { traceId: row.traceId }, select: { status: true } });
        if (linkedTrade?.status === 'PENDING') {
          await update(ctx, row.id, { lastError: 'AWAITING_TRADE_RESULT', nextAttemptAt: after(ctx.now, MARKET_WAIT_MS) });
          return { row: {}, park: true };
        }
        if (commit?.status === 'FAILED') {
          await update(ctx, row.id, { mode: 'publish', lastError: null });
          return { row: { mode: 'publish' }, park: false };
        }
        if (!commit?.commitId || !commit.salt || !commit.traceHash) {
          await update(ctx, row.id, { lastError: 'TRACE_COMMIT_NOT_READY', nextAttemptAt: after(ctx.now, MARKET_WAIT_MS) });
          return { row: {}, park: true };
        }
        if (trace.traceHash.toLowerCase() !== commit.traceHash.toLowerCase()) {
          await update(ctx, row.id, { status: S.FAILED, lastError: 'REVEAL_HASH_MISMATCH' });
          return { row: { status: S.FAILED }, park: true };
        }
        const revealed = await revealTrace({ agent: ctx.publisher.agent(), commit_id: commit.commitId,
          trace_hash: Buffer.from(commit.traceHash, 'hex'), salt: revealableSalt(Buffer.from(commit.salt), commit.saltKid), ipfs_cid: trace.ipfsCid },
          undefined, { kind: 'trace.reveal', refId: row.traceId });
        if (revealed.mode === 'dry-run') {
          await update(ctx, row.id, { nextAttemptAt: after(ctx.now, DRY_RUN_RECHECK_MS) });
          return { row: {}, park: true };
        }
        await update(ctx, row.id, { status: S.SUBMITTED, submittedTxHash: revealed.txHash, submittedTraceId: revealed.value,
          nextAttemptAt: after(ctx.now, ctx.confirmTimeoutMs), lastError: null });
        return { row: { status: S.SUBMITTED, submittedTraceId: revealed.value }, park: true };
      }
      const result = await ctx.publisher.publish(
        {
          market_id: trace.market.onChainMarketId,
          action: row.action,
          trace_hash: Buffer.from(trace.traceHash, 'hex'),
          ipfs_cid: trace.ipfsCid,
          ...(row.mode === 'decision' && typeof (row.payload as any)?.decisionHash === 'string'
            ? { decision_hash: Buffer.from((row.payload as any).decisionHash, 'hex') } : {}),
        },
        // #35: the trace.publish completion handler links onChainTraceId even
        // when this worker dies before its own confirm step runs.
        { kind: 'trace.publish', refId: row.traceId },
      );
      if (result.mode === 'dry-run') {
        logger.info({ traceId: row.traceId, simulatedTraceId: String(result.value) }, 'dry-run: trace publish simulated, row stays READY');
        await update(ctx, row.id, { nextAttemptAt: after(ctx.now, DRY_RUN_RECHECK_MS) });
        return { row: {}, park: true };
      }
      await update(ctx, row.id, {
        status: S.SUBMITTED,
        submittedTxHash: result.txHash,
        submittedTraceId: result.value,
        nextAttemptAt: after(ctx.now, ctx.confirmTimeoutMs),
        lastError: null,
      });
      return { row: { status: S.SUBMITTED, submittedTraceId: result.value }, park: true };
    }

    case S.SUBMITTED: {
      // The indexer didn't confirm within TRACE_CONFIRM_TIMEOUT_MS. Check chain
      // state before trying again so a landed transaction isn't repeated.
      const trace = await loadTrace(ctx, row.traceId);
      if (!ctx.dryRun && trace?.onChainTraceId != null) return confirm(ctx, row, trace.onChainTraceId, true);
      if (!ctx.dryRun && trace?.traceHash && row.submittedTraceId != null) {
        const onChain = await ctx.reader.getOnChainTraceOrNull(row.submittedTraceId);
        if (onChain && hexOf(onChain.trace_hash) === trace.traceHash.toLowerCase()) {
          return confirm(ctx, row, row.submittedTraceId, false);
        }
      }
      const attempts = row.attempts + 1;
      if (attempts >= ctx.maxAttempts) {
        await markFailed(ctx, row.id, 'NOT_CONFIRMED', { attempts });
        return { row: { status: S.FAILED, attempts }, park: true };
      }
      await update(ctx, row.id, { status: S.READY, attempts, nextAttemptAt: after(ctx.now, backoffMs(attempts)) });
      return { row: { status: S.READY, attempts }, park: true };
    }

    default:
      return null;
  }
}

async function handleError(row: PublicationRow, err: unknown, ctx: Ctx): Promise<TracePublicationStatus> {
  // A paused agent publishes later; waiting is not a failed attempt.
  if (err instanceof AgentPausedError) {
    await update(ctx, row.id, { nextAttemptAt: after(ctx.now, PAUSED_RECHECK_MS) });
    logger.info({ traceId: row.traceId }, 'Trace publication deferred: agent paused');
    return row.status;
  }
  // Submitted but unconfirmed within the inline wait (#35): the outbox worker
  // and the trace.publish handler confirm it; this row re-checks chain state
  // from SUBMITTED exactly as it does after an indexer-confirmation timeout.
  if (err instanceof ChainPendingError) {
    await update(ctx, row.id, {
      status: S.SUBMITTED,
      submittedTxHash: err.txHash ?? null,
      nextAttemptAt: after(ctx.now, ctx.confirmTimeoutMs),
      lastError: null,
    });
    logger.info({ traceId: row.traceId, txHash: err.txHash }, 'Trace publication submitted; awaiting outbox confirmation');
    return S.SUBMITTED;
  }
  if (err instanceof ExpiredError) {
    const attempts = row.attempts + 1;
    await update(ctx, row.id, {
      status: S.READY,
      attempts,
      submittedTxHash: err.txHash ?? null,
      lastError: 'CHAIN_TX_EXPIRED',
      nextAttemptAt: after(ctx.now, backoffMs(attempts)),
    });
    logger.info({ traceId: row.traceId, attempts, prevTxHash: err.txHash }, 'Trace publication expired; will rebuild and resubmit');
    return S.READY;
  }
  const contractError = err instanceof ChainError ? err.contractError : null;
  const message = contractError ?? (err instanceof Error ? err.message : String(err));
  if (contractError && PERMANENT_CONTRACT_ERRORS.has(contractError)) {
    await markFailed(ctx, row.id, contractError);
    logger.error({ traceId: row.traceId, contractError }, 'Trace publication failed permanently');
    return S.FAILED;
  }
  const attempts = row.attempts + 1;
  if (attempts >= ctx.maxAttempts) {
    await markFailed(ctx, row.id, message, { attempts });
    logger.error({ traceId: row.traceId, attempts, err }, 'Trace publication gave up after max attempts');
    return S.FAILED;
  }
  await update(ctx, row.id, { attempts, lastError: message, nextAttemptAt: after(ctx.now, backoffMs(attempts)) });
  logger.warn({ traceId: row.traceId, attempts, err }, 'Trace publication attempt failed; will retry');
  return row.status;
}
