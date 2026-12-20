#!/usr/bin/env node
import { prisma } from '../src/lib/prisma';
import { defaultRegistryReader } from '../src/services/trace-audit.service';
import { isOurAgent } from '../src/services/agent-identity.service';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const maxAt = process.argv.indexOf('--max-unlink');
  const maxUnlink = maxAt >= 0 ? Number(process.argv[maxAt + 1]) : 100;
  if (!Number.isInteger(maxUnlink) || maxUnlink < 0) throw new Error('--max-unlink must be a non-negative integer');

  const linked = await prisma.reasoningTrace.findMany({
    where: { onChainTraceId: { not: null } },
    select: { id: true, traceHash: true, market: { select: { onChainMarketId: true } } },
  });
  const repairs: Array<{ traceId: string; chainId: bigint; marketId: bigint; agent: string; hash: string }> = [];
  for (const trace of linked) {
    const chainId = (await prisma.reasoningTrace.findUnique({ where: { id: trace.id }, select: { onChainTraceId: true } }))?.onChainTraceId;
    if (chainId == null || trace.market?.onChainMarketId == null) continue;
    const chain = await defaultRegistryReader.getOnChainTraceOrNull(chainId);
    if (!chain || isOurAgent(String(chain.agent))) continue;
    const hash = Buffer.isBuffer(chain.trace_hash) ? chain.trace_hash.toString('hex') : String(chain.trace_hash);
    if (hash.toLowerCase() !== trace.traceHash?.toLowerCase()) continue;
    repairs.push({ traceId: trace.id, chainId, marketId: trace.market.onChainMarketId, agent: String(chain.agent), hash });
  }
  console.log(`Foreign links found: ${repairs.length}; max unlink: ${maxUnlink}; mode: ${dryRun ? 'DRY-RUN' : 'EXECUTE'}`);
  for (const repair of repairs) console.log(`${repair.traceId} <- ${repair.agent} trace=${repair.chainId}`);
  if (repairs.length > maxUnlink) throw new Error(`Refusing to unlink ${repairs.length}; exceeds --max-unlink ${maxUnlink}`);
  if (dryRun || repairs.length === 0) return;

  for (const repair of repairs) {
    const event = await prisma.chainEvent.findFirst({
      where: { eventName: 'TracePublished', params: { path: ['trace_id'], equals: repair.chainId.toString() } },
      select: { id: true, txHash: true, ledger: true },
    });
    const id = event?.id ?? `foreign-copy:${repair.chainId}`;
    await prisma.$transaction(async (tx) => {
      await tx.foreignTraceCopy.upsert({
        where: { id },
        create: {
          id, traceId: repair.traceId, onChainTraceId: repair.chainId,
          onChainMarketId: repair.marketId, agent: repair.agent,
          traceHash: repair.hash, ledger: event?.ledger ?? 0, txHash: event?.txHash ?? '', wasLinked: true,
        },
        update: { wasLinked: true },
      });
      await tx.reasoningTrace.update({
        where: { id: repair.traceId }, data: { onChainTraceId: null, verified: false, lastAuditStatus: 'FOREIGN_COPY' },
      });
      await tx.tracePublication.updateMany({
        where: { traceId: repair.traceId },
        data: { status: 'AWAITING_MARKET', nextAttemptAt: new Date(), attempts: 0, submittedTraceId: null, submittedTxHash: null },
      });
    });
  }
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; })
  .finally(async () => prisma.$disconnect());
