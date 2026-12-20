import { prisma } from '../lib/prisma';
import { config } from '../config';
import { AppError } from '../middlewares/error.middleware';
import { defaultRegistryReader } from './trace-audit.service';

export type FailureClass = 'agent' | 'payload' | 'market' | 'unconfirmed' | 'exhausted';
export function failureClass(lastError: string | null): FailureClass {
  if (lastError === 'AgentNotRegistered' || lastError === 'ChainedAgentMustChain') return 'agent';
  if (['NO_PAYLOAD', 'TRACE_NOT_FOUND', 'EmptyAction', 'EmptyCid'].includes(lastError ?? '')) return 'payload';
  if (lastError === 'MARKET_CANCELLED' || lastError === 'MARKET_NEVER_LANDED') return 'market';
  if (lastError === 'NOT_CONFIRMED') return 'unconfirmed';
  return 'exhausted';
}

export async function listFailedPublications(args: { skip?: number; take?: number; failureClass?: FailureClass } = {}) {
  const take = Math.max(1, Math.min(100, args.take ?? 50));
  const rows = await prisma.tracePublication.findMany({
    where: { status: 'FAILED' }, orderBy: [{ failedAt: 'asc' }, { id: 'asc' }], skip: args.skip ?? 0,
    take: args.failureClass ? 500 : take, include: { trace: { select: { marketId: true, createdAt: true } } },
  });
  return args.failureClass ? rows.filter((r) => failureClass(r.lastError) === args.failureClass).slice(0, take) : rows;
}

export async function failedPublicationDetail(id: string) {
  const row = await prisma.tracePublication.findUnique({ where: { id }, include: { trace: true } });
  if (!row) throw new AppError(404, 'TRACE_PUBLICATION_NOT_FOUND', 'Trace publication not found');
  return row;
}

export async function requeuePublication(id: string, actor: string) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.tracePublication.findUnique({ where: { id }, include: { trace: { include: { market: true } } } });
    if (!row || row.status !== 'FAILED') throw new AppError(409, 'TRACE_PUBLICATION_STATE_CHANGED', 'Publication is no longer FAILED');
    if (row.requeueCount >= config.TRACE_PUBLISH_MAX_REQUEUES) throw new AppError(409, 'TRACE_PUBLICATION_REQUEUE_LIMIT', 'Publication reached its requeue limit');
    const cls = failureClass(row.lastError);
    if (cls === 'agent') {
      if (!row.trace?.publisherAgent || !defaultRegistryReader.getAgent) throw new AppError(503, 'TRACE_PUBLICATION_REGISTRY_UNAVAILABLE', 'Cannot check agent registration');
      let agent;
      try { agent = await defaultRegistryReader.getAgent(row.trace.publisherAgent); }
      catch { throw new AppError(503, 'TRACE_PUBLICATION_REGISTRY_UNAVAILABLE', 'Cannot check agent registration'); }
      if (!agent?.registered || agent.revoked) throw new AppError(409, 'TRACE_PUBLICATION_AGENT_NOT_REGISTERED', 'Publisher agent must be registered and active before requeue');
    }
    if (cls === 'payload' && !row.payload && !(row.trace?.traceHash && row.trace?.ipfsCid)) {
      throw new AppError(409, 'TRACE_PUBLICATION_NOT_REQUEUEABLE', 'Trace payload and pinned bytes are unavailable');
    }
    if (cls === 'market' && row.trace?.market?.status === 'CANCELLED') throw new AppError(409, 'TRACE_PUBLICATION_MARKET_CANCELLED', 'Market is still cancelled');
    const restart = row.trace?.traceHash && row.trace?.ipfsCid ? 'AWAITING_MARKET' : 'AWAITING_PIN';
    const changed = await tx.tracePublication.updateMany({
      where: { id, status: 'FAILED' },
      data: { status: restart, attempts: 0, requeueCount: { increment: 1 }, nextAttemptAt: new Date(), lastError: null, failedAt: null, resolvedBy: actor, resolution: `requeued:${cls}` },
    });
    if (changed.count !== 1) throw new AppError(409, 'TRACE_PUBLICATION_STATE_CHANGED', 'Publication is no longer FAILED');
    await tx.adminAuditLog.create({ data: { actor, action: 'trace_publication.requeue', target: id, metadata: { traceId: row.traceId, lastError: row.lastError } } });
    return { id, status: restart };
  });
}

export async function abandonPublication(id: string, actor: string, reason: string) {
  const text = reason.trim();
  if (text.length < 3 || text.length > 500) throw new AppError(400, 'VALIDATION_ERROR', 'reason must be 3 to 500 characters');
  return prisma.$transaction(async (tx) => {
    const changed = await tx.tracePublication.updateMany({ where: { id, status: 'FAILED' }, data: { status: 'ABANDONED', resolvedBy: actor, resolution: text } });
    if (!changed.count) throw new AppError(409, 'TRACE_PUBLICATION_STATE_CHANGED', 'Publication is no longer FAILED');
    await tx.adminAuditLog.create({ data: { actor, action: 'trace_publication.abandon', target: id, metadata: { reason: text } } });
    return { id, status: 'ABANDONED' as const };
  });
}

export async function requeueFailedPublications(
  args: { failureClass?: FailureClass; lastError?: string; failedAfter?: Date; limit?: number },
  actor: string,
) {
  const limit = Math.max(1, Math.min(100, args.limit ?? 50));
  const rows = await prisma.tracePublication.findMany({
    where: { status: 'FAILED', ...(args.lastError ? { lastError: args.lastError } : {}), ...(args.failedAfter ? { failedAt: { gte: args.failedAfter } } : {}) },
    orderBy: [{ failedAt: 'asc' }, { id: 'asc' }], take: 500,
  });
  const selected = rows.filter((row) => !args.failureClass || failureClass(row.lastError) === args.failureClass).slice(0, limit);
  const requeued: string[] = [];
  const skipped: Array<{ id: string; code: string }> = [];
  for (let i = 0; i < selected.length; i++) {
    try {
      const result = await requeuePublication(selected[i].id, actor);
      await prisma.tracePublication.update({ where: { id: result.id }, data: { nextAttemptAt: new Date(Date.now() + i * 2_000) } });
      requeued.push(result.id);
    } catch (err) {
      skipped.push({ id: selected[i].id, code: err instanceof AppError ? err.code : 'REQUEUE_FAILED' });
    }
  }
  return { requeued, skipped };
}
