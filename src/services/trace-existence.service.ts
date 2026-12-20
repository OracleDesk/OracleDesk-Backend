import { prisma as defaultPrisma } from '../lib/prisma';
import { config } from '../config';
import { logger } from '../lib/logger';
import { openGaps, isTainted } from './indexer/gaps';
import { defaultRegistryReader, type RegistryReader } from './trace-audit.service';

export type ExistenceResult =
  | { kind: 'FOUND'; onChainTraceId: bigint; via: 'outbox' | 'events' | 'scan' }
  | { kind: 'IN_FLIGHT'; outboxId: string }
  | { kind: 'ABSENT'; scanned: number }
  | { kind: 'UNKNOWN'; reason: 'indexer_gap' | 'tail_too_long' | 'rpc_error' };

export interface ExistenceInput { traceId: string; marketId: bigint; traceHash: string; agent: string }
export interface ExistenceDeps { prisma?: any; reader?: RegistryReader; maxScan?: number; gaps?: typeof openGaps }

export async function findExistingPublication(input: ExistenceInput, deps: ExistenceDeps = {}): Promise<ExistenceResult> {
  const db = deps.prisma ?? defaultPrisma;
  const reader = deps.reader ?? defaultRegistryReader;
  const hash = input.traceHash.toLowerCase().replace(/^0x/, '');
  const agent = input.agent.toUpperCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    logger.warn({ traceId: input.traceId }, 'Trace duplicate check received a malformed trace hash');
    return { kind: 'UNKNOWN', reason: 'rpc_error' };
  }
  const confirms = async (id: bigint) => {
    const found = await reader.getOnChainTraceOrNull(id);
    if (!found || String(found.agent).toUpperCase() !== agent || BigInt(String(found.market_id)) !== input.marketId) return false;
    const foundHash = typeof found.trace_hash === 'string'
      ? found.trace_hash.toLowerCase().replace(/^0x/, '')
      : Buffer.from(found.trace_hash).toString('hex').toLowerCase();
    return foundHash === hash;
  };

  try {
    const attempts = await db.chainTransaction.findMany({
      where: { kind: 'trace.publish', refId: input.traceId },
      select: { id: true, status: true, returnValue: true },
    });
    const pending = attempts.find((row: any) => ['BUILT', 'SIGNED', 'SUBMITTED', 'PENDING'].includes(row.status));
    if (pending) return { kind: 'IN_FLIGHT', outboxId: pending.id };
    for (const row of attempts) {
      if (row.status !== 'SUCCESS' || row.returnValue == null) continue;
      const id = BigInt(String(row.returnValue));
      if (await confirms(id)) return { kind: 'FOUND', onChainTraceId: id, via: 'outbox' };
    }

    const hits = await db.$queryRaw`
      SELECT params->>'trace_id' AS trace_id
      FROM "chain_events"
      WHERE "contractName" = 'reasoningRegistry' AND "eventName" = 'TracePublished'
        AND params->>'trace_hash' = ${hash}
        AND params->>'market_id' = ${input.marketId.toString()}
        AND upper(params->>'agent') = ${agent}`;
    for (const row of hits as Array<{ trace_id: string }>) {
      const id = BigInt(row.trace_id);
      if (await confirms(id)) return { kind: 'FOUND', onChainTraceId: id, via: 'events' };
    }

    const indexedRows = await db.$queryRaw`
      SELECT count(*)::text AS count FROM "chain_events"
      WHERE "contractName" = 'reasoningRegistry' AND "eventName" = 'TracePublished'
        AND params->>'market_id' = ${input.marketId.toString()}`;
    const indexed = BigInt((indexedRows as Array<{ count: string }>)[0]?.count ?? '0');
    const gaps = await (deps.gaps ?? openGaps)();
    if (isTainted(gaps)) return { kind: 'UNKNOWN', reason: 'indexer_gap' };
    const total = await reader.marketTraceCount(input.marketId);
    const tail = total > indexed ? total - indexed : 0n;
    const max = BigInt(deps.maxScan ?? config.TRACE_DUP_SCAN_MAX);
    if (tail > max) return { kind: 'UNKNOWN', reason: 'tail_too_long' };
    let scanned = 0;
    for (let i = total - 1n; i >= indexed && i >= 0n; i--, scanned++) {
      const id = await reader.marketTraceAt(input.marketId, i);
      if (await confirms(id)) return { kind: 'FOUND', onChainTraceId: id, via: 'scan' };
    }
    return { kind: 'ABSENT', scanned };
  } catch (err) {
    logger.warn({ traceId: input.traceId, marketId: input.marketId.toString(), err }, 'Trace duplicate check could not establish registry state');
    return { kind: 'UNKNOWN', reason: 'rpc_error' };
  }
}
