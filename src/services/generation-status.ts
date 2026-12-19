import type { MarketGenerationRun } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { TERMINAL_STATES, type RunOutputs } from './market-saga.service';

/** A non-terminal run older than this is treated as stuck and does not block new admin runs. */
const IN_PROGRESS_WINDOW_MS = 60 * 60 * 1000;

/**
 * Cluster-wide concurrency guard: any non-terminal generation run blocks a new
 * one, whichever replica or cron tick created it.
 */
export async function generationInProgress(now = new Date()): Promise<{ runId: string; state: string } | null> {
  const run = await prisma.marketGenerationRun.findFirst({
    where: {
      state: { notIn: [...TERMINAL_STATES] },
      createdAt: { gt: new Date(now.getTime() - IN_PROGRESS_WINDOW_MS) },
    },
    select: { id: true, state: true },
    orderBy: { createdAt: 'desc' },
  });
  return run ? { runId: run.id, state: run.state } : null;
}

/**
 * Maps a saga run to the job shape the admin create page polls. `status` stays
 * one of RUNNING | COMPLETED | FAILED; the other fields are additive.
 */
export function runToGenerationJob(run: MarketGenerationRun, now = new Date()) {
  const o = (run.outputs ?? {}) as RunOutputs;
  const terminal = (TERMINAL_STATES as readonly string[]).includes(run.state);
  const status = !terminal ? 'RUNNING' : run.state === 'COMPLETED' ? 'COMPLETED' : 'FAILED';
  const completedAt = terminal ? run.updatedAt : null;
  const lastError = (run.lastError ?? null) as { message?: string } | null;

  let error: string | undefined;
  if (run.state === 'SKIPPED') error = `Skipped: ${o.skipReason ?? 'unknown'}`;
  else if (run.state === 'NEEDS_ATTENTION') error = lastError?.message ?? 'Needs attention';
  else if (run.state === 'CANCELLED') error = 'Cancelled';

  return {
    jobId: run.id,
    status,
    state: run.state,
    outcome: terminal ? run.state : 'RUNNING',
    startedAt: run.createdAt,
    completedAt,
    elapsedMs: (completedAt ?? now).getTime() - run.createdAt.getTime(),
    ...(o.skipReason ? { skipReason: o.skipReason } : {}),
    ...(run.state === 'NEEDS_ATTENTION' ? { retryable: true } : {}),
    ...(error ? { error } : {}),
    ...(run.marketId
      ? {
          marketId: run.marketId,
          onChainMarketId: o.onChainMarketId ?? null,
          question: o.proposal?.market_question,
          category: o.proposal?.category,
          marketUrl: `/api/v1/markets/${run.marketId}`,
        }
      : {}),
  };
}
